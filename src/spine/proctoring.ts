/* Proctoring ingestion (ADR-0031). The environment is evidence, and it is
   gated like capture itself.

   Four jobs, all server-side:
     1. normalizeProctorEvent: a closed vocabulary. A proctoring agent
        (VideoSDK, Zero Assist class) reports session lifecycle, identity
        verdicts and environment alerts. Anything outside the vocabulary is
        ignored and audited, never stored as evidence.
     2. ingestProctorEvent: the LiveKit ingest discipline, one step
        stricter. The candidate's session must be active, verified and
        consented, and the consent scope must name proctoring. A consent
        granted for "recording and sharing" never covers environment
        monitoring.
     3. Identity verdicts write proctoring_report artifacts. Only the
        verdict is stored: status, confidence, method, adapter. Biometric
        templates, images or frames are refused at normalization. The
        verdict, not the face, is the evidence.
     4. Environment alerts open proctoring_alert flags whose quote is the
        sanitized event detail (L1): the recruiter reviews the exact text,
        and an injection attempt inside an alert is stripped and logged,
        never executed. An identity mismatch opens an identity_mismatch
        flag. Nothing proctoring-side actions a flag automatically (A9).

   Fail closed everywhere: unknown event, unresolvable candidate, no
   active consented verified session, no proctoring scope, and nothing
   is written at all. */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Artifact, ProctorEventKind, ProctorIdentityStatus, ProctorSeverity } from './types.ts';
import { scrubInline } from './quarantine.ts';

export class ProctorError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const EVENT_KINDS: ReadonlySet<string> = new Set([
  'session_started', 'session_ended', 'heartbeat', 'identity_check', 'environment_alert',
]);
const IDENTITY_STATUSES: ReadonlySet<string> = new Set(['verified', 'mismatch', 'unverified']);
const SEVERITIES: ReadonlySet<string> = new Set(['low', 'medium', 'high']);

/* Field caps: an alert detail is a quote, not a log dump. */
const MAX_DETAIL_CHARS = 500;
const MAX_METHOD_CHARS = 60;
/* Refused on sight: field names that would carry raw biometric payload.
   The verdict is the evidence; the template never enters storage. */
const BIOMETRIC_FIELDS = ['template', 'face', 'image', 'frame', 'embedding', 'frames', 'images', 'photo', 'photos', ' selfie'];

export interface ProctorEvent {
  provider: string;
  kind: ProctorEventKind;
  candidateId: string | null;
  sessionId: string | null;
  ts: string | null;
  /* identity_check only. */
  identity?: { status: ProctorIdentityStatus; confidence: number | null; method: string };
  /* environment_alert only. */
  alert?: { severity: ProctorSeverity; detail: string; injectionAttempts: number };
}

function str(v: unknown, cap: number): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  return v.slice(0, cap);
}

/* Normalizes one inbound webhook body. Returns null for anything outside
   the vocabulary, with the reason so the caller can audit the refusal. */
export function normalizeProctorEvent(raw: unknown): { event: ProctorEvent | null; reason: string } {
  const b = (raw ?? {}) as Record<string, any>;
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<string, any>;
  const provider = str(data.provider ?? b.provider, 40) ?? 'unknown';
  const kindRaw = str(data.event ?? b.event ?? b.type, 40) ?? '';
  if (!EVENT_KINDS.has(kindRaw)) return { event: null, reason: `unknown_event:${kindRaw || 'none'}` };

  for (const field of BIOMETRIC_FIELDS) {
    if (data[field] !== undefined || b[field] !== undefined) {
      return { event: null, reason: 'biometric_payload_refused' };
    }
  }

  const pick = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  const event: ProctorEvent = {
    provider: provider.replace(/[^a-z0-9_.-]/gi, ''),
    kind: kindRaw as ProctorEventKind,
    candidateId: pick(data.candidateId ?? b.candidateId),
    sessionId: pick(data.sessionId ?? b.sessionId),
    ts: pick(data.ts ?? b.ts),
  };

  if (event.kind === 'identity_check') {
    const status = str(data.status ?? b.status, 20);
    if (!status || !IDENTITY_STATUSES.has(status)) return { event: null, reason: 'identity_status_invalid' };
    const confidenceRaw = data.confidence ?? b.confidence;
    const confidence = typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw)
      ? Math.round(Math.min(1, Math.max(0, confidenceRaw)) * 100) / 100 : null;
    const method = str(data.method ?? b.method, MAX_METHOD_CHARS) ?? 'unspecified';
    event.identity = { status: status as ProctorIdentityStatus, confidence, method };
  }

  if (event.kind === 'environment_alert') {
    const severityRaw = str(data.severity ?? b.severity, 10);
    if (!severityRaw || !SEVERITIES.has(severityRaw)) return { event: null, reason: 'alert_severity_invalid' };
    /* Inline scrub (L1): the detail is one line of external text, and the
       alert it carries is the evidence; the injected instruction is removed
       in place, not the whole line. */
    const scrubbed = scrubInline(String(data.detail ?? b.detail ?? '').slice(0, MAX_DETAIL_CHARS * 2));
    event.alert = {
      severity: severityRaw as ProctorSeverity,
      detail: scrubbed.clean.slice(0, MAX_DETAIL_CHARS),
      injectionAttempts: scrubbed.attempts,
    };
  }

  return { event, reason: '' };
}

/* The consent chain, one step stricter than voice (ADR-0031): an active,
   consented, verified session whose consent scope names proctoring. */
const PROCTOR_SCOPE = /proctor/i;

interface ProctorChain { candidateId: string; sessionId: string; consentId: string }

function proctorChain(store: Store, ctx: Ctx, candidateId: string): ProctorChain {
  const session = store.sessions(ctx, candidateId)
    .filter(s => s.mode === 'verified' && s.status === 'active')
    .at(-1) ?? null;
  if (!session) throw new ProctorError('consent_required');
  const consent = session.consentId ? store.consent(ctx, session.consentId) : null;
  if (!consent || consent.candidateId !== candidateId || !consent.grantedAt || consent.withdrawnAt) {
    throw new ProctorError('consent_required');
  }
  if (!PROCTOR_SCOPE.test(consent.scope)) throw new ProctorError('proctoring_not_consented');
  return { candidateId, sessionId: session.id, consentId: consent.id };
}

export interface ProctorIngestResult {
  kind: ProctorEventKind;
  artifactId: string | null;
  flagId: string | null;
}

/* Ingest one verified event. The tenant is resolved from the stored
   candidate, never from the payload (L9). */
export function ingestProctorEvent(store: Store, body: unknown): ProctorIngestResult {
  const { event, reason } = normalizeProctorEvent(body);
  const b = (body ?? {}) as Record<string, any>;
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<string, any>;
  const claimed = (event?.candidateId) ?? (typeof data.candidateId === 'string' ? data.candidateId : null)
    ?? (typeof b.candidateId === 'string' ? b.candidateId : null);
  if (!claimed) throw new ProctorError('missing_candidate_id');

  const tenantId = store.tenantForCandidate(claimed);
  if (!tenantId) throw new ProctorError('candidate_not_found');
  const ctx: Ctx = { tenantId };
  if (!store.entitlements(tenantId).some(e => e.module === 'proctoring' && e.enabled)) throw new ProctorError('module_not_entitled');

  if (!event) {
    store.audit(tenantId, 'agent:proctor', 'system', 'proctor_event_refused', reason);
    throw new ProctorError('event_refused');
  }

  const chain = proctorChain(store, ctx, claimed);
  const now = new Date().toISOString();
  const fields: Record<string, unknown> = {
    provider: event.provider, kind: event.kind,
    sessionId: chain.sessionId, consentId: chain.consentId, source: 'proctor_agent',
    eventTs: event.ts ?? now, ingestedAt: now,
  };
  let flagId: string | null = null;
  let artifactId: string | null = null;

  if (event.kind === 'identity_check') {
    const id = event.identity!;
    fields.identity = { status: id.status, confidence: id.confidence, method: id.method };
    const artifact: Artifact = {
      id: randomUUID(), tenantId, candidateId: claimed, kind: 'proctoring_report',
      title: `Identity ${id.status} (${event.provider})`, quarantine: 'clean',
      fields, sanitizedText: null, content: null, injectionAttempts: 0,
      createdBy: 'agent:proctor', createdAt: now,
    };
    store.insertArtifact(artifact);
    artifactId = artifact.id;
    if (id.status === 'mismatch') {
      const flag = {
        id: randomUUID(), tenantId, candidateId: claimed, type: 'identity_mismatch' as const,
        status: 'open' as const,
        title: 'Identity mismatch reported by the proctoring agent',
        body: `The proctoring agent (${event.provider}) reported a face-match mismatch at confidence ${id.confidence ?? 'unknown'}. Verified by method ${id.method}. The session evidence is retained for human review.`,
        quote: `identity_check: ${id.status} via ${event.provider}`,
        sourceRunId: null, createdAt: now,
      };
      store.insertFlag(flag);
      flagId = flag.id;
    }
  } else if (event.kind === 'environment_alert') {
    const alert = event.alert!;
    fields.alert = { severity: alert.severity, detail: alert.detail, injectionAttempts: alert.injectionAttempts };
    const flag = {
      id: randomUUID(), tenantId, candidateId: claimed, type: 'proctoring_alert' as const,
      status: 'open' as const,
      title: `Proctoring alert (${alert.severity})`,
      body: `The proctoring agent (${event.provider}) raised a ${alert.severity} severity environment alert during a verified session${alert.injectionAttempts > 0 ? ', carrying injection-like content that was stripped at ingestion' : ''}. Review the quoted detail before acting.`,
      quote: alert.detail.slice(0, 200),
      sourceRunId: null, createdAt: now,
    };
    store.insertFlag(flag);
    flagId = flag.id;
    /* A high severity alert is also evidence: it writes a report artifact
       beside the flag, so the audit trail carries it even if the flag is
       resolved. */
    if (alert.severity === 'high') {
      const artifact: Artifact = {
        id: randomUUID(), tenantId, candidateId: claimed, kind: 'proctoring_report',
        title: `Environment alert (${alert.severity}, ${event.provider})`, quarantine: 'clean',
        fields, sanitizedText: null, content: null, injectionAttempts: 0,
        createdBy: 'agent:proctor', createdAt: now,
      };
      store.insertArtifact(artifact);
      artifactId = artifact.id;
    }
  }
  /* session_started, session_ended, heartbeat: audit only. No artifact, no
     flag: lifecycle chatter is not evidence. */

  store.audit(tenantId, 'agent:proctor', 'system', 'proctor_event_ingested',
    `${event.kind}:${chain.sessionId}`);
  return { kind: event.kind, artifactId, flagId };
}

/* ---------------------------------------------------------------------- */
/* The recruiter-facing read: what the proctoring layer knows about a      */
/* candidate right now. Reads artifacts and flags only; it never guesses.  */

export interface ProctorSummary {
  identity: { status: ProctorIdentityStatus; confidence: number | null; method: string; provider: string; at: string } | null;
  openAlerts: { low: number; medium: number; high: number };
  openIdentityMismatches: number;
  eventsIngested: number;
  lastEventAt: string | null;
}

export function proctorSummary(store: Store, ctx: Ctx, candidateId: string): ProctorSummary {
  const reports = store.artifacts(ctx, candidateId, 'proctoring_report');
  const identityReport = reports.filter(a => (a.fields as Record<string, unknown>).kind === 'identity_check').at(-1) ?? null;
  const flags = store.flags(ctx, candidateId).filter(
    f => (f.type === 'proctoring_alert' || f.type === 'identity_mismatch') && f.status === 'open',
  );
  const openAlerts = { low: 0, medium: 0, high: 0 };
  for (const f of flags.filter(x => x.type === 'proctoring_alert')) {
    const m = /\((low|medium|high)\)/.exec(f.title);
    if (m && m[1] !== 'high') openAlerts[m[1] as 'low' | 'medium']++;
    else if (m) openAlerts.high++;
  }
  const last = reports.at(-1) ?? null;
  return {
    identity: identityReport
      ? {
        status: ((identityReport.fields as Record<string, any>).identity?.status ?? 'unverified') as ProctorIdentityStatus,
        confidence: (identityReport.fields as Record<string, any>).identity?.confidence ?? null,
        method: (identityReport.fields as Record<string, any>).identity?.method ?? 'unspecified',
        provider: String((identityReport.fields as Record<string, unknown>).provider ?? 'unknown'),
        at: identityReport.createdAt,
      }
      : null,
    openAlerts,
    openIdentityMismatches: flags.filter(f => f.type === 'identity_mismatch').length,
    eventsIngested: reports.length,
    lastEventAt: last ? last.createdAt : null,
  };
}
