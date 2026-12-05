/* ATS outbound webhooks (ADR-0033). Certainty writes into the customer's
   applicant tracking system instead of asking for another dashboard.

   Five rules carry the design:
   1. Integrations are tenant-scoped rows; the signing secret is
      write-only. It exists in the row and in the signature of a
      delivery, never in a projection, a log or an API response.
   2. Outbound is the inbound discipline mirrored: every delivery is
      signed HMAC-SHA256 over `${timestamp}.${body}` as `t=...,v1=hex`,
      sent with an 8 second timeout, no redirects, and every attempt is
      recorded in the delivery log (the payload is the projection that
      was signed, so a delivered row is its own receipt).
   3. The payload is a projection (L2). It runs the client-facing
      output contract before it is signed: the compensation scrubber and
      date consistency that gate documents gate the webhook body. A
      payload that fails the contract is skipped and recorded, never
      sent partially scrubbed.
   4. The URL is guarded against SSRF before any connection: literal
      loopback, private, shared, link-local and cloud-metadata addresses,
      and single-label hostnames, are refused.
   5. Delivery failure never fails the action that triggered it. The
      failure is a delivery row; retries are manual and bounded at
      three attempts. */

import { createHmac, randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { AtsDelivery, AtsEvent, AtsIntegration, AtsProvider, Candidate } from './types.ts';
import { runContract, type ContractContext } from './contracts.ts';
import type { FetchLike } from './connectors.ts';
import { candidatePublic } from './projections.ts';
import { chunksForSession } from './chunking.ts';
import { proctorSummary } from './proctoring.ts';

export class AtsError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

export const ATS_PROVIDERS: AtsProvider[] = ['generic', 'greenhouse', 'lever'];
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 8000;
const MAX_URL_CHARS = 500;
const MAX_SECRET_CHARS = 200;
const MIN_SECRET_CHARS = 16;
const MAX_RESPONSE_BYTES = 64_000;

/* ---------------------------------------------------------------------- */
/* SSRF guard                                                              */

const IPV4_BLOCKED: Array<(o: number[]) => boolean> = [
  (o) => o[0] === 0 || o[0] === 10 || o[0] === 127,
  (o) => (o[0] === 172 && o[1]! >= 16 && o[1]! <= 31)
    || (o[0] === 192 && o[1] === 168)
    || (o[0] === 169 && o[1] === 254)
    || (o[0] === 100 && o[1]! >= 64 && o[1]! <= 127),
];

export function isPublicHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (!host.includes('.') && !host.includes(':')) return false; /* single-label names are internal */
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const octets = host.split('.').map(Number);
    if (octets.some(o => o > 255)) return false;
    return !IPV4_BLOCKED.some(rule => rule(octets));
  }
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return false;
    const hex = host.replace(/:/g, '');
    const prefix = hex.slice(0, 4).toLowerCase();
    if (/^(f[cd]|fe[89ab])/.test(prefix)) return false; /* private and link-local v6 */
  }
  return true;
}

/* ---------------------------------------------------------------------- */
/* Integration lifecycle                                                    */

export interface AtsIntegrationView {
  id: string; provider: AtsProvider; name: string; url: string; active: boolean; createdAt: string;
}

/* The projection of an integration. The secret is never in it. */
export function atsIntegrationView(i: AtsIntegration): AtsIntegrationView {
  return { id: i.id, provider: i.provider, name: i.name, url: i.url, active: i.active, createdAt: i.createdAt };
}

export function createAtsIntegration(store: Store, ctx: Ctx, input: {
  provider: string; name: string; url: string; secret: string;
}, actor: string): AtsIntegration {
  if (!ATS_PROVIDERS.includes(input.provider as AtsProvider)) throw new AtsError('provider_invalid');
  const name = input.name.trim();
  if (!name || name.length > 80) throw new AtsError('name_invalid');
  const url = input.url.trim();
  if (url.length > MAX_URL_CHARS || !isPublicHttpUrl(url)) throw new AtsError('url_invalid');
  if (input.secret.length < MIN_SECRET_CHARS || input.secret.length > MAX_SECRET_CHARS) {
    throw new AtsError('secret_invalid');
  }
  const integration: AtsIntegration = {
    id: randomUUID(), tenantId: ctx.tenantId, provider: input.provider as AtsProvider,
    name, url, secret: input.secret, active: true, createdBy: actor, createdAt: new Date().toISOString(),
  };
  store.insertAtsIntegration(integration);
  store.audit(ctx.tenantId, actor, 'admin', 'ats_integration_created', integration.id);
  return integration;
}

export function setAtsIntegrationActive(store: Store, ctx: Ctx, id: string, active: boolean, actor: string): AtsIntegration {
  const integration = store.atsIntegration(ctx, id);
  if (!integration) throw new AtsError('integration_not_found');
  integration.active = active;
  store.updateAtsIntegration(ctx, integration);
  store.audit(ctx.tenantId, actor, 'admin', active ? 'ats_integration_enabled' : 'ats_integration_disabled', id);
  return integration;
}

export function deleteAtsIntegration(store: Store, ctx: Ctx, id: string, actor: string): void {
  const integration = store.atsIntegration(ctx, id);
  if (!integration) throw new AtsError('integration_not_found');
  store.deleteAtsIntegration(ctx, id);
  store.audit(ctx.tenantId, actor, 'admin', 'ats_integration_deleted', id);
}

/* ---------------------------------------------------------------------- */
/* Signing and delivery                                                     */

export function signAtsBody(secret: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

function contractFor(candidate: Candidate | null): ContractContext {
  return {
    clientFacing: true,
    currentCompensation: candidate?.currentCompensation ?? null,
    cvTenureStart: candidate?.cvTenureStart ?? null,
    cvTenureEnd: candidate?.cvTenureEnd ?? null,
  };
}

/* One delivery attempt against one integration. Returns the delivery row
   it wrote: delivered, failed, or skipped (contract refusal). `fetchImpl`
   is injectable so tests never touch the network. */
export async function deliverAtsEvent(store: Store, ctx: Ctx, fetchImpl: FetchLike, opts: {
  integrationId: string; event: AtsEvent; payload: Record<string, unknown>;
  contract: ContractContext; actor?: string;
}): Promise<AtsDelivery> {
  const integration = store.atsIntegration(ctx, opts.integrationId);
  if (!integration) throw new AtsError('integration_not_found');
  if (!integration.active) throw new AtsError('integration_disabled');

  const now = new Date().toISOString();
  const delivery: AtsDelivery = {
    id: randomUUID(), tenantId: ctx.tenantId, integrationId: integration.id,
    event: opts.event, payload: opts.payload,
    status: 'pending', attempts: 0, responseStatus: null, error: null,
    lastAttemptAt: null, createdAt: now,
  };

  /* The projection contract (L2) runs before anything is signed or sent.
     A failure is a skipped delivery row, never a partial send. */
  const contract = runContract(opts.payload, opts.contract);
  if (!contract.ok) {
    delivery.status = 'skipped';
    delivery.error = `contract_failed:${contract.errors.slice(0, 3).join('; ')}`;
    delivery.lastAttemptAt = now;
    store.insertAtsDelivery(delivery);
    store.audit(ctx.tenantId, opts.actor ?? 'system', 'system', 'ats_delivery_skipped', `${delivery.id}:${delivery.error}`);
    return delivery;
  }

  return attemptDelivery(store, ctx, fetchImpl, delivery, integration, undefined, true);
}

/* A bounded retry of an existing delivery row. */
export async function retryAtsDelivery(store: Store, ctx: Ctx, fetchImpl: FetchLike, deliveryId: string,
  contract: ContractContext, actor?: string): Promise<AtsDelivery> {
  const delivery = store.atsDelivery(ctx, deliveryId);
  if (!delivery) throw new AtsError('delivery_not_found');
  if (delivery.status === 'delivered' || delivery.status === 'skipped') return delivery;
  if (delivery.attempts >= MAX_ATTEMPTS) throw new AtsError('attempts_exhausted');
  const integration = store.atsIntegration(ctx, delivery.integrationId);
  if (!integration || !integration.active) throw new AtsError('integration_disabled');
  const check = runContract(delivery.payload, contract);
  if (!check.ok) {
    store.updateAtsDelivery(ctx, delivery.id, {
      status: 'skipped', error: `contract_failed:${check.errors.slice(0, 3).join('; ')}`,
      lastAttemptAt: new Date().toISOString(),
    });
    return store.atsDelivery(ctx, delivery.id)!;
  }
  return attemptDelivery(store, ctx, fetchImpl, delivery, integration, actor, false);
}

async function attemptDelivery(store: Store, ctx: Ctx, fetchImpl: FetchLike, delivery: AtsDelivery,
  integration: AtsIntegration, actor?: string, isNew = true): Promise<AtsDelivery> {
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ event: delivery.event, data: delivery.payload, sentAt: new Date().toISOString() });
  const signature = signAtsBody(integration.secret, ts, body);
  delivery.attempts += 1;
  const now = new Date().toISOString();
  delivery.lastAttemptAt = now;
  try {
    const res = await fetchImpl(integration.url, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'certainty-ats',
        'x-certainty-signature': signature,
        'x-certainty-event': delivery.event,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      delivery.status = 'delivered';
      delivery.responseStatus = res.status;
      delivery.error = null;
    } else {
      delivery.status = delivery.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
      delivery.responseStatus = res.status;
      delivery.error = `http_${res.status}`;
    }
    void res.body?.cancel?.();
  } catch (e) {
    delivery.status = delivery.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    delivery.responseStatus = null;
    delivery.error = e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'transport';
  }
  if (isNew) store.insertAtsDelivery(delivery);
  else store.updateAtsDelivery(ctx, delivery.id, {
    status: delivery.status, attempts: delivery.attempts, responseStatus: delivery.responseStatus,
    error: delivery.error, lastAttemptAt: delivery.lastAttemptAt,
  });
  store.audit(ctx.tenantId, actor ?? 'system', 'system', 'ats_delivery_attempted',
    `${delivery.id}:${delivery.status}:${delivery.attempts}`);
  return delivery;
}

/* ---------------------------------------------------------------------- */
/* Trigger payloads: projections, built from the spine                      */

export function stageAdvancedPayload(store: Store, ctx: Ctx, candidateId: string, stage: string): Record<string, unknown> {
  const candidate = store.candidate(ctx, candidateId);
  if (!candidate) throw new AtsError('candidate_not_found');
  return {
    candidate: candidatePublic(candidate),
    stage,
    at: new Date().toISOString(),
  };
}

export function sessionCompletedPayload(store: Store, ctx: Ctx, sessionId: string): Record<string, unknown> {
  const session = store.session(ctx, sessionId);
  if (!session) throw new AtsError('session_not_found');
  const candidate = store.candidate(ctx, session.candidateId);
  if (!candidate) throw new AtsError('candidate_not_found');
  const chunks = chunksForSession(store, ctx, sessionId);
  const proctor = proctorSummary(store, ctx, session.candidateId);
  return {
    candidate: candidatePublic(candidate),
    session: {
      id: session.id, mode: session.mode, status: session.status, date: session.date,
      star: session.star, ownership: session.ownership, trailing: session.trailing,
    },
    chunks: {
      count: chunks.length,
      /* First lines only: the payload is a notification, the evidence
         stays in Certainty behind its own consent gates. */
      first: chunks.slice(0, 3).map(c => ({ index: c.index, from: c.from, to: c.to })),
    },
    proctoring: {
      identity: proctor.identity ? { status: proctor.identity.status, confidence: proctor.identity.confidence } : null,
      openAlerts: proctor.openAlerts,
    },
    at: new Date().toISOString(),
  };
}

export function testPayload(): Record<string, unknown> {
  return { note: 'certainty test event', at: new Date().toISOString() };
}

/* Fire-and-forget fan-out to every active integration of the tenant.
   Every delivery is best effort: one integration's failure never fails
   the action that triggered it, and the loop never throws. */
export async function deliverToActiveIntegrations(store: Store, ctx: Ctx, fetchImpl: FetchLike, event: AtsEvent,
  payload: Record<string, unknown>, contract: ContractContext, actor?: string): Promise<AtsDelivery[]> {
  const out: AtsDelivery[] = [];
  /* A tenant that switched the ATS module off sends nothing, even with integrations on file. */
  if (!store.entitlements(ctx.tenantId).some(e => e.module === 'ats' && e.enabled)) return out;
  for (const integration of store.atsIntegrations(ctx).filter(i => i.active)) {
    try {
      out.push(await deliverAtsEvent(store, ctx, fetchImpl, {
        integrationId: integration.id, event, payload, contract, actor,
      }));
    } catch {
      /* integration row vanished mid-loop: skip it silently */
    }
  }
  return out;
}

/* The contract context for a candidate, for callers that already have the
   store. Compensation scrubbing needs the internal comp figure (L2). */
export function atsContractForCandidate(store: Store, ctx: Ctx, candidateId: string): ContractContext {
  return contractFor(store.candidate(ctx, candidateId));
}
