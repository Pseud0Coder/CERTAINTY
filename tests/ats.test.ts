/* ATS outbound webhooks (ADR-0033) verification harness: integration
   validation and secret custody, signed delivery, contract-gated payloads,
   bounded retries, SSRF refusal and tenant isolation. Deterministic and
   offline: `fetch` is a fake that records calls. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Store } from '../src/spine/db.ts';
import type { Ctx } from '../src/spine/db.ts';
import { seedDemo } from '../src/spine/seed.ts';
import { Engine } from '../src/spine/flows/engine.ts';
import {
  AtsError, createAtsIntegration, atsIntegrationView, setAtsIntegrationActive,
  deleteAtsIntegration, deliverAtsEvent, retryAtsDelivery, deliverToActiveIntegrations,
  isPublicHttpUrl, stageAdvancedPayload, sessionCompletedPayload, testPayload,
  atsContractForCandidate,
} from '../src/spine/ats.ts';
import { writeChunkArtifacts } from '../src/spine/chunking.ts';
import { ingestProctorEvent } from '../src/spine/proctoring.ts';
import { assertNoInternalFields } from '../src/spine/projections.ts';

/* A fetch fake: records every call, replies as configured. */
type Recorded = { url: string; init: RequestInit; body: string };
function fakeFetch(status = 200): { impl: (url: string, init?: RequestInit) => Promise<Response>; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const impl = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const body = typeof init.body === 'string' ? init.body : '';
    calls.push({ url, init, body });
    return new Response('{"ok":true}', { status });
  };
  return { impl, calls };
}

function setup() {
  const store = new Store(':memory:');
  const ids = seedDemo(store);
  const engine = new Engine(store);
  const ctx: Ctx = { tenantId: ids.tenantId };
  return { store, ids, engine, ctx };
}

const URL_OK = 'https://hooks.ats-vendor.example/ingest';
const SECRET = 'ats-signing-secret-0123456789abcdef';

function integrationFor(store: Store, ctx: Ctx, url = URL_OK) {
  return createAtsIntegration(store, ctx, { provider: 'greenhouse', name: 'Greenhouse prod', url, secret: SECRET }, 'Admin');
}

const NO_CONTRACT = { clientFacing: true, currentCompensation: null, cvTenureStart: null, cvTenureEnd: null } as const;

/* ---------- SSRF guard ---------- */

test('the URL guard refuses loopback, private, metadata and single-label hosts', () => {
  assert.equal(isPublicHttpUrl('https://hooks.vendor.example/w'), true);
  assert.equal(isPublicHttpUrl('http://34.1.2.3/w'), true);
  assert.equal(isPublicHttpUrl('https://127.0.0.1/w'), false);
  assert.equal(isPublicHttpUrl('https://localhost/w'), false);
  assert.equal(isPublicHttpUrl('https://app.localhost/w'), false);
  assert.equal(isPublicHttpUrl('https://10.0.0.5/w'), false);
  assert.equal(isPublicHttpUrl('https://172.16.0.5/w'), false);
  assert.equal(isPublicHttpUrl('https://192.168.1.5/w'), false);
  assert.equal(isPublicHttpUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isPublicHttpUrl('https://100.64.0.1/w'), false);
  assert.equal(isPublicHttpUrl('https://[::1]/w'), false);
  assert.equal(isPublicHttpUrl('https://[fd12::1]/w'), false);
  assert.equal(isPublicHttpUrl('https://intranet/w'), false);
  assert.equal(isPublicHttpUrl('ftp://hooks.vendor.example/w'), false);
  assert.equal(isPublicHttpUrl('not a url'), false);
});

/* ---------- integration lifecycle ---------- */

test('integration creation validates provider, name, url and secret', () => {
  const { store, ctx } = setup();
  assert.throws(() => createAtsIntegration(store, ctx, { provider: 'workday', name: 'x', url: URL_OK, secret: SECRET }, 'Admin'),
    (e: unknown) => e instanceof AtsError && e.code === 'provider_invalid');
  assert.throws(() => createAtsIntegration(store, ctx, { provider: 'generic', name: '', url: URL_OK, secret: SECRET }, 'Admin'),
    (e: unknown) => e instanceof AtsError && e.code === 'name_invalid');
  assert.throws(() => createAtsIntegration(store, ctx, { provider: 'generic', name: 'x', url: 'https://localhost/w', secret: SECRET }, 'Admin'),
    (e: unknown) => e instanceof AtsError && e.code === 'url_invalid');
  assert.throws(() => createAtsIntegration(store, ctx, { provider: 'generic', name: 'x', url: URL_OK, secret: 'short' }, 'Admin'),
    (e: unknown) => e instanceof AtsError && e.code === 'secret_invalid');
  const integration = integrationFor(store, ctx);
  /* The secret is write-only: the projection never carries it. */
  const view = atsIntegrationView(integration) as unknown as Record<string, unknown>;
  assert.equal('secret' in view, false);
  assert.equal(view.active, true);
  assert.equal(store.atsIntegrations(ctx).length, 1);
});

test('integrations are tenant-scoped', () => {
  const { store, ctx, ids } = setup();
  integrationFor(store, ctx);
  assert.equal(store.atsIntegrations({ tenantId: ids.tenant2Id }).length, 0);
  assert.equal(store.atsIntegration({ tenantId: ids.tenant2Id }, store.atsIntegrations(ctx)[0]!.id), null);
});

test('disable blocks delivery, delete removes the row', async () => {
  const { store, ctx } = setup();
  const integration = integrationFor(store, ctx);
  setAtsIntegrationActive(store, ctx, integration.id, false, 'Admin');
  const fetch = fakeFetch();
  await assert.rejects(deliverAtsEvent(store, ctx, fetch.impl, {
    integrationId: integration.id, event: 'test', payload: testPayload(), contract: NO_CONTRACT,
  }), (e: unknown) => e instanceof AtsError && e.code === 'integration_disabled');
  assert.equal(fetch.calls.length, 0);
  deleteAtsIntegration(store, ctx, integration.id, 'Admin');
  assert.equal(store.atsIntegrations(ctx).length, 0);
  await assert.rejects(deliverAtsEvent(store, ctx, fetch.impl, {
    integrationId: integration.id, event: 'test', payload: testPayload(), contract: NO_CONTRACT,
  }), (e: unknown) => e instanceof AtsError && e.code === 'integration_not_found');
});

/* ---------- delivery ---------- */

test('a delivery is signed over the exact body and recorded', async () => {
  const { store, ctx } = setup();
  const integration = integrationFor(store, ctx);
  const fetch = fakeFetch(200);
  const delivery = await deliverAtsEvent(store, ctx, fetch.impl, {
    integrationId: integration.id, event: 'test', payload: testPayload(), contract: NO_CONTRACT,
  });
  assert.equal(delivery.status, 'delivered');
  assert.equal(delivery.attempts, 1);
  assert.equal(fetch.calls.length, 1);
  const call = fetch.calls[0]!;
  /* The signature is verifiable against the exact body bytes sent. */
  const header = (call.init.headers as Record<string, string>)['x-certainty-signature']!;
  assert.match(header, /^t=\d{1,12},v1=[0-9a-f]{64}$/);
  const t = Number(/^t=(\d+)/.exec(header)![1]);
  const v1 = /v1=([0-9a-f]{64})/.exec(header)![1]!;
  const expected = createHmac('sha256', SECRET).update(`${t}.${call.body}`).digest('hex');
  assert.equal(expected, v1);
  /* The body is the documented envelope. */
  const parsed = JSON.parse(call.body) as { event: string; data: Record<string, unknown> };
  assert.equal(parsed.event, 'test');
  assert.equal(parsed.data.note, 'certainty test event');
  assert.ok(store.atsDeliveries(ctx).length >= 1);
  assert.ok(store.auditList(ctx, 30).some(e => e.action === 'ats_delivery_attempted'));
});

test('a non-2xx reply fails the delivery and retries are bounded', async () => {
  const { store, ctx } = setup();
  const integration = integrationFor(store, ctx);
  const fetch = fakeFetch(500);
  const first = await deliverAtsEvent(store, ctx, fetch.impl, {
    integrationId: integration.id, event: 'test', payload: testPayload(), contract: NO_CONTRACT,
  });
  assert.equal(first.status, 'pending');
  assert.equal(first.attempts, 1);
  const second = await retryAtsDelivery(store, ctx, fetch.impl, first.id, NO_CONTRACT);
  assert.equal(second.attempts, 2);
  assert.equal(second.status, 'pending');
  const third = await retryAtsDelivery(store, ctx, fetch.impl, first.id, NO_CONTRACT);
  assert.equal(third.attempts, 3);
  assert.equal(third.status, 'failed');
  await assert.rejects(retryAtsDelivery(store, ctx, fetch.impl, first.id, NO_CONTRACT),
    (e: unknown) => e instanceof AtsError && e.code === 'attempts_exhausted');
  assert.equal(fetch.calls.length, 3);
});

test('a successful retry flips the row to delivered', async () => {
  const { store, ctx } = setup();
  const integration = integrationFor(store, ctx);
  const failing = fakeFetch(500);
  const delivery = await deliverAtsEvent(store, ctx, failing.impl, {
    integrationId: integration.id, event: 'test', payload: testPayload(), contract: NO_CONTRACT,
  });
  const recovered = fakeFetch(200);
  const retried = await retryAtsDelivery(store, ctx, recovered.impl, delivery.id, NO_CONTRACT);
  assert.equal(retried.status, 'delivered');
  assert.equal(retried.attempts, 2);
  assert.equal(store.atsDelivery(ctx, delivery.id)!.status, 'delivered');
});

test('a payload that fails the client-facing contract is skipped, never sent', async () => {
  const { store, ctx, ids } = setup();
  const integration = integrationFor(store, ctx);
  const fetch = fakeFetch(200);
  store.updateCandidate(ctx, ids.candidateId, { currentCompensation: 'GBP 95000' });
  const delivery = await deliverAtsEvent(store, ctx, fetch.impl, {
    integrationId: integration.id, event: 'test',
    payload: { candidate: { note: 'asks for GBP 95000 today' }, at: new Date().toISOString() },
    contract: atsContractForCandidate(store, ctx, ids.candidateId),
  });
  assert.equal(delivery.status, 'skipped');
  assert.match(delivery.error!, /contract_failed/);
  assert.equal(fetch.calls.length, 0);
  assert.ok(store.auditList(ctx, 30).some(e => e.action === 'ats_delivery_skipped'));
});

/* ---------- trigger payloads are projections ---------- */

test('the stage payload carries the public view and no internal fields', () => {
  const { store, ctx, ids } = setup();
  store.updateCandidate(ctx, ids.candidateId, { currentCompensation: 'GBP 95000' });
  const payload = stageAdvancedPayload(store, ctx, ids.candidateId, 'Interview');
  assertNoInternalFields(payload);
  assert.equal(payload.stage, 'Interview');
  const candidate = payload.candidate as Record<string, unknown>;
  assert.equal('currentCompensation' in candidate, false);
  assert.equal('compExpectations' in candidate, false);
});

test('the session payload carries block and proctor summaries', async () => {
  const s = setup();
  const started = await s.engine.startRun(s.ctx, {
    flowId: 'interview_screener', candidateId: s.ids.candidateId,
    actorRole: 'candidate', actor: 'Nadia Rowe', mode: 'verified',
  });
  const run = await s.engine.grantConsent(s.ctx, started.id, 'Nadia Rowe', 'recording, sharing and proctoring');
  const sessionId = run.stepStates['_session']!;
  /* The proctor event ingests while the session is still active; the
     completion and chunking come after it. */
  ingestProctorEvent(s.store, { data: { provider: 'videosdk', candidateId: s.ids.candidateId, event: 'identity_check', status: 'verified', confidence: 0.93, method: 'doc match' } });
  const turns = [
    { t: '00:10', who: 'interviewer', text: 'Tell me about the migration.' },
    { t: '00:30', who: 'Nadia', text: 'I owned it. Zero downtime.' },
  ];
  s.store.updateSession(s.ctx, sessionId, { transcript: turns, status: 'complete' });
  writeChunkArtifacts(s.store, s.ctx, sessionId, 'Recruiter');
  const payload = sessionCompletedPayload(s.store, s.ctx, sessionId);
  assertNoInternalFields(payload);
  assert.equal((payload.chunks as Record<string, unknown>).count, 1);
  const proctoring = payload.proctoring as Record<string, unknown>;
  const identity = proctoring.identity as Record<string, unknown> | null;
  assert.equal(identity?.status, 'verified');
});

test('the fan-out never throws and one integration failing does not sink the other', async () => {
  const { store, ctx } = setup();
  createAtsIntegration(store, ctx, { provider: 'generic', name: 'ok', url: 'https://a.vendor.example/w', secret: SECRET }, 'Admin');
  createAtsIntegration(store, ctx, { provider: 'generic', name: 'down', url: 'https://b.vendor.example/w', secret: SECRET }, 'Admin');
  const outcomes = new Map<string, number>([['https://a.vendor.example/w', 200], ['https://b.vendor.example/w', 500]]);
  const calls: string[] = [];
  const impl = async (url: string, init: RequestInit = {}): Promise<Response> => {
    calls.push(url);
    void init;
    return new Response('{}', { status: outcomes.get(url) ?? 500 });
  };
  const rows = await deliverToActiveIntegrations(store, ctx, impl, 'test', testPayload(), NO_CONTRACT);
  assert.equal(rows.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(rows.find(r => r.status === 'delivered')?.status, 'delivered');
  assert.equal(rows.find(r => r.status !== 'delivered')?.attempts, 1);
});

test('an inactive integration is skipped by the fan-out', async () => {
  const { store, ctx } = setup();
  const integration = integrationFor(store, ctx);
  setAtsIntegrationActive(store, ctx, integration.id, false, 'Admin');
  const fetch = fakeFetch();
  const rows = await deliverToActiveIntegrations(store, ctx, fetch.impl, 'test', testPayload(), NO_CONTRACT);
  assert.equal(rows.length, 0);
  assert.equal(fetch.calls.length, 0);
});
