/* HTTP API. Role-projected responses only (L2). Tenant id always comes from
   the session, never from client input (L9). Mutations are audited (L6). */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store, Ctx } from '../spine/db.ts';
import type { Engine } from '../spine/flows/engine.ts';
import { FlowError } from '../spine/flows/engine.ts';
import type { AtsDelivery, User, Role } from '../spine/types.ts';
import {
  assertNoInternalFields, candidateSelfView, recruiterCandidateView, candidatePublic,
} from '../spine/projections.ts';
import { advance, advanceApplication, park, StageError } from '../spine/stages.ts';
import { quarantine } from '../spine/quarantine.ts';
import { assertModule, MODULES, invoice } from '../spine/billing.ts';
import { ALLOWED_MEDIA, MAX_BLOB_BYTES, tenantOfRef, type BlobStore } from '../spine/blob.ts';
import { MediaError } from '../spine/media.ts';
import {
  livekitConfigFromEnv, voiceChain, mintVoiceToken, verifyVoiceWebhook,
  ingestVoicePayload, VoiceError,
} from './livekit.ts';
import { applyRetention, gdprErase, gdprExport } from '../spine/retention.ts';
import { provisionCandidate } from '../spine/profile.ts';
import { journeyState } from '../spine/journey.ts';
import { login, logout, loginRateLimited, recordFailure, clearFailures, issueSession } from './auth.ts';
import { entraFromEnv, resolveSsoUser } from '../spine/sso.ts';
import { randomUUID } from 'node:crypto';
import { extractDocument, decodeUpload, DocumentError, MAX_DOCUMENT_BYTES } from '../spine/documents.ts';
import {
  PROVIDERS, ConnectorError, normalizeUsername, verificationCode, fetchSnapshot, bioHasCode, profileUrl,
  type Provider, type FetchLike,
} from '../spine/connectors.ts';
import { connectorStates, profileInsight } from '../spine/insight.ts';
import { hashPassword, verifyPassword } from '../spine/seed.ts';
import {
  HiringError, pendingApprovals, createRequisition, updateRequisition, submitRequisition,
  decideRequisition, closeRequisition, applyToRequisition, rescoreRequisition,
  overrideApplication, requisitionPipeline, stagesFor, hiringReports, bulkApply, type Actor,
} from '../spine/hiring.ts';
import {
  OfferError, candidateOfferView, createOffer, decideOffer, respondOffer,
  sendOffer, submitOffer, updateOffer,
} from '../spine/offers.ts';
import {
  CommunicationError, escalateMessage, queueMessage, recordInbound, sendQueued,
  type MessageProvider,
} from '../spine/communications.ts';
import {
  SchedulingError, cancelMeeting, completeMeeting, confirmMeeting, createMeeting,
  icsForMeeting, proposeSlots, pushToCalendar, rescheduleMeeting,
  type CalendarProvider,
} from '../spine/scheduling.ts';
import {
  AssessmentError, candidateAttemptView, createAssessment, inviteAttempt,
  rescoreAssessment, startAttempt, submitAttempt,
} from '../spine/assessments.ts';
import { completeVoiceSession, liveAssist, completionNotes } from '../spine/interview-assist.ts';
import { attachDocument, applyWithCv, IntakeError } from '../spine/intake.ts';
/* Trust layer (ADR-0031/0032/0033): proctoring ingestion, semantic
   chunking and ATS outbound webhooks. */
import { ingestProctorEvent, proctorSummary, ProctorError } from '../spine/proctoring.ts';
import { proctorConfigFromEnv, verifyProctorWebhook } from './proctoring.ts';
import { writeChunkArtifacts, chunksForSession, ChunkingError } from '../spine/chunking.ts';
import {
  AtsError, createAtsIntegration, atsIntegrationView, setAtsIntegrationActive, deleteAtsIntegration,
  stageAdvancedPayload, sessionCompletedPayload, testPayload, deliverToActiveIntegrations,
  atsContractForCandidate, deliverAtsEvent, retryAtsDelivery,
} from '../spine/ats.ts';
import type { LlmProvider } from '../spine/providers/llm.ts';
/* Question library (ADR-0034 to ADR-0037): question bank, pools, answers,
   analysis signals, matching, ranking and reels. */
import { submitPool, approvePool, retirePool, poolView, candidateQuestionBank, QuestionError } from '../spine/questions.ts';
import { recordAnswer, setAnswerVisibility, revokeAnswer, answersForCandidate, bankWithAnswerState, AnswerError } from '../spine/answers.ts';
import { ingestSignals, signalHeatmap, recruiterSignalsForAnswer, SignalError } from '../spine/signals.ts';
import {
  rankCandidates, matchPoolForCandidate, compileProfile, compiledProfileView, compiledProfilePayload,
  requestPoolAnswers, ReelError,
} from '../spine/reels.ts';
import { screen, ScreeningError, MAX_CV_CHARS, MAX_JD_CHARS, cleanText, extractRubric, candidateName, type Rubric } from '../spine/screening.ts';
import { analyseGithub } from '../spine/github-evidence.ts';
import { JobRegistry, JobBusyError, BatchQueue, QueueFullError } from '../spine/jobs.ts';

export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}

/* `fetch` is injectable so connector tests never touch the network. `llm` is
   optional: absent, every model path fails closed to its scripted fallback. */
export interface ApiDeps { store: Store; engine: Engine; fetch?: FetchLike; llm?: LlmProvider; blobs?: BlobStore }

interface ReqCtx {
  deps: ApiDeps; user: User; csrf: string; ctx: Ctx;
  params: Record<string, string>; body: any;
  query: (k: string) => string | null;
  send: (status: number, data: unknown) => void;
  /* Binary responses (recordings). Handlers set their own headers. */
  sendRaw: (status: number, headers: Record<string, string | number>, body: Buffer) => void;
  header: (name: string) => string | undefined;
}

type Handler = (r: ReqCtx) => Promise<void> | void;

const routes: Array<{ method: string; re: RegExp; roles: Role[] | null; handler: Handler; maxBody: number }> = [];
const DEFAULT_MAX_BODY = 2_000_000;
/* Base64 inflates by a third; document routes get room for one file. */
const UPLOAD_MAX_BODY = Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4 + 64_000;
/* One answer recording, base64 in JSON. */
const MEDIA_MAX_BODY = Math.ceil(25 * 1024 * 1024 / 3) * 4 + 64_000;
function route(method: string, pattern: string, roles: Role[] | null, handler: Handler, opts: { maxBody?: number } = {}): void {
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$');
  routes.push({ method, re, roles, handler, maxBody: opts.maxBody ?? DEFAULT_MAX_BODY });
}

/* ---------- helpers ---------- */
function candidateIdFor(r: ReqCtx, asked?: string): string {
  if (r.user.role === 'candidate') {
    const c = r.deps.store.candidateByUser(r.ctx, r.user.id);
    if (!c) throw new ApiError(404, 'no_candidate_record');
    return c.id;
  }
  return asked ?? '';
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionToken(req: IncomingMessage): string | null {
  return parseCookies(req)['certainty_s'] ?? null;
}

function checkCsrf(req: IncomingMessage, csrf: string): void {
  const cookie = parseCookies(req)['certainty_csrf'];
  const header = req.headers['x-csrf'];
  if (!cookie || cookie !== csrf || header !== csrf) throw new ApiError(403, 'csrf');
}

/* ---------- auth ---------- */
export async function handleAuth(req: IncomingMessage, res: ServerResponse, deps: ApiDeps,
  url: URL, send: (s: number, d: unknown) => void): Promise<boolean> {
  const body = await readBody(req);
  if (url.pathname === '/api/auth/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (loginRateLimited(ip)) { send(429, { error: 'too_many_attempts' }); return true; }
    const result = login(deps.store, String(body?.email ?? ''), String(body?.password ?? ''));
    if (!result) {
      recordFailure(ip);
      send(401, { error: 'invalid_credentials' });
      return true;
    }
    clearFailures(ip);
    deps.store.audit(result.user.tenantId, result.user.displayName, result.user.role, 'login', result.user.id);
    res.setHeader('Set-Cookie', [
      `certainty_s=${result.token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200`,
      `certainty_csrf=${result.csrf}; Path=/; SameSite=Lax; Max-Age=43200`,
    ]);
    send(200, { user: { id: result.user.id, email: result.user.email, role: result.user.role, displayName: result.user.displayName, tenantId: result.user.tenantId } });
    return true;
  }
  if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
    const token = sessionToken(req);
    if (token) logout(token);
    res.setHeader('Set-Cookie', 'certainty_s=; HttpOnly; Path=/; Max-Age=0');
    send(200, { ok: true });
    return true;
  }
  return false;
}

/* ---------- public (unauthenticated) ---------- */
/* No session, so no tenant to scope by: the artifact id in the path is
   itself the capability token (see Store.publicProfilePage). Kept
   entirely separate from the authenticated route table below it. */
export function handlePublicProfile(deps: ApiDeps, url: URL, send: (s: number, d: unknown) => void,
  auth: { user: User } | null = null): boolean {
  if (url.pathname === '/api/public/config') {
    /* Demo affordances (the demo account list on the login page) are on
       unless a deployment turns them off with CERTAINTY_DEMO=off. */
    send(200, { demo: process.env.CERTAINTY_DEMO !== 'off' });
    return true;
  }
  const m = /^\/api\/public\/profile\/([^/]+)$/.exec(url.pathname);
  if (!m) return false;
  const page = deps.store.publicProfilePage(m[1]!);
  if (!page) { send(404, { error: 'not_found' }); return true; }
  /* A link works only while the candidate's approval stands and has not
     expired; revoked and expired links answer like missing ones. */
  const ctx = { tenantId: page.tenantId };
  /* The candidate (and their agency) can preview a page before approving
     it; to anyone else an unapproved page does not exist. */
  const insider = !!auth && auth.user.tenantId === page.tenantId && (
    auth.user.role !== 'candidate' || deps.store.candidateByUser(ctx, auth.user.id)?.id === page.candidateId);
  const live = shareIsLive(page.fields);
  if (!live && !insider) { send(410, { error: 'link_inactive' }); return true; }
  const cv = deps.store.artifacts(ctx, page.candidateId, 'cv').at(-1);
  const insight = profileInsight(deps.store, ctx, page.candidateId);
  const fields = { ...page.fields };
  delete (fields as Record<string, unknown>).share;
  send(200, { profile: fields, insight, cv: cv ? cv.fields : null, tenantName: deps.store.tenantName(ctx), preview: !live });
  return true;
}

interface ShareState { enabled: boolean; approvedAt: string | null; expiresAt: string | null }
const SHARE_DAYS = 30;
function shareOf(fields: Record<string, unknown>): ShareState {
  const s = fields.share as Partial<ShareState> | undefined;
  return { enabled: !!s?.enabled, approvedAt: s?.approvedAt ?? null, expiresAt: s?.expiresAt ?? null };
}
function shareIsLive(fields: Record<string, unknown>): boolean {
  const s = shareOf(fields);
  return s.enabled && !!s.expiresAt && Date.parse(s.expiresAt) > Date.now();
}
const PASSWORD_GATE_ALLOWED = new Set(['/api/me', '/api/auth/password']);

/* Raw body for signature verification. The webhook never goes through the
   generic JSON path: the signature covers the exact bytes. */
function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) { reject(new ApiError(413, 'too_large')); req.destroy(); return; }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handleVoiceWebhook(req: IncomingMessage, deps: ApiDeps,
  send: (status: number, data: unknown) => void): Promise<void> {
  const cfg = livekitConfigFromEnv();
  if (!cfg) { send(503, { error: 'livekit_not_configured' }); return; }
  let raw: string;
  try {
    raw = await readRawBody(req);
  } catch {
    send(413, { error: 'too_large' });
    return;
  }
  const authHeader = req.headers['authorization'] as string | undefined;
  const event = await verifyVoiceWebhook(cfg, raw, authHeader);
  if (!event) { send(401, { error: 'invalid_signature' }); return; }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    send(400, { error: 'bad_json' });
    return;
  }
  try {
    const result = ingestVoicePayload(deps.store, body);
    send(200, { success: true, ingested: result.ingested });
  } catch (e) {
    if (e instanceof VoiceError) {
      const status = e.code === 'missing_candidate_id' ? 400
        : e.code === 'candidate_not_found' ? 404 : 409;
      send(status, { error: e.code });
      return;
    }
    console.error('voice webhook error', e);
    send(500, { error: 'internal' });
  }
}

function readBody(req: IncomingMessage, limit = DEFAULT_MAX_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { reject(new ApiError(413, 'too_large')); req.destroy(); } });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new ApiError(400, 'bad_json')); }
    });
    req.on('error', reject);
  });
}

/* ---------- routes: shared ---------- */
route('GET', '/api/me', null, r => {
  const store = r.deps.store;
  let candidateId: string | null = null;
  if (r.user.role === 'candidate') {
    candidateId = store.candidateByUser(r.ctx, r.user.id)?.id ?? null;
  }
  const entitlements = store.entitlements(r.ctx.tenantId).filter(e => e.enabled).map(e => e.module);
  r.send(200, {
    user: { id: r.user.id, email: r.user.email, role: r.user.role, displayName: r.user.displayName, tenantId: r.user.tenantId,
      mustChangePassword: !!r.user.mustChangePassword },
    tenantName: store.tenantName(r.ctx), candidateId, entitlements, stages: stagesFor(store, r.ctx),
    settings: store.tenantSettings(r.ctx),
  });
});

route('GET', '/api/events', null, () => { /* handled by SSE hub before routing */ });

/* Any signed-in user can change their password; a recruiter-generated one
   must be changed before anything else works (PASSWORD_GATE_ALLOWED). */
route('POST', '/api/auth/password', null, r => {
  const current = String(r.body?.current ?? '');
  const next = String(r.body?.next ?? '');
  if (!verifyPassword(current, r.user.passwordHash)) throw new ApiError(403, 'wrong_password');
  if (next.length < 10) throw new ApiError(400, 'password_too_short');
  if (next === current) throw new ApiError(400, 'password_unchanged');
  r.deps.store.setPassword(r.user.id, hashPassword(next), false);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'password_changed', r.user.id);
  r.send(200, { ok: true });
});

/* ---------- recruiter: pipeline and candidates ---------- */
route('POST', '/api/recruiter/candidates', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'pipeline');
  try {
    const result = provisionCandidate(r.deps.store, r.ctx, {
      email: String(r.body?.email ?? ''),
      name: String(r.body?.name ?? ''),
      targetRole: String(r.body?.targetRole ?? ''),
      targetCompany: r.body?.targetCompany ? String(r.body.targetCompany) : null,
    }, r.user.displayName);
    /* The client's job description belongs to the recruiter, so it is
       attached here and the candidate is never asked for it. */
    const jd = String(r.body?.jd ?? '').trim();
    if (jd) {
      quarantine(r.deps.store, r.ctx, { candidateId: result.candidate.id, kind: 'jd', title: 'Client job description', raw: jd, createdBy: r.user.id });
    }
    /* The generated password is returned exactly once, for the recruiter to
       hand over. It is temporary: the candidate replaces it at first login. */
    r.send(200, { candidateId: result.candidate.id, credentials: result.credentials });
  } catch (e) {
    const code = e instanceof Error ? e.message : 'provision_failed';
    r.send(code === 'email_exists' ? 409 : 400, { error: code });
  }
});

route('GET', '/api/recruiter/candidates/:id/journey', ['recruiter', 'hr', 'admin'], r => {
  const view = journeyState(r.deps.store, r.ctx, r.params.id!);
  r.send(200, { journey: view });
});

route('GET', '/api/recruiter/pipeline', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'pipeline');
  const store = r.deps.store;
  const candidates = store.candidates(r.ctx).map(c => {
    const flags = store.flags(r.ctx, c.id);
    return {
      ...candidatePublic(c),
      openFlags: flags.filter(f => f.status === 'open').length,
      verifyFlags: flags.filter(f => f.type === 'source_conflict' && f.status === 'open').length,
    };
  });
  const suggestions = store.flowRuns(r.ctx)
    .filter(run => run.stepStates['out:suggest'])
    .map(run => ({ candidateId: run.candidateId, stage: (JSON.parse(run.stepStates['out:suggest']!) as { suggestion: string }).suggestion }));
  r.send(200, { candidates, stages: stagesFor(store, r.ctx), suggestions });
});

route('GET', '/api/recruiter/candidates/:id', ['recruiter', 'hr', 'admin'], r => {
  const view = recruiterCandidateView(r.ctx, r.deps.store, r.params.id!);
  if (!view) throw new ApiError(404, 'not_found');
  const suggestionRun = r.deps.store.flowRuns(r.ctx, r.params.id!)
    .find(run => run.stepStates['out:suggest']);
  r.send(200, {
    ...view,
    suggestion: suggestionRun ? (JSON.parse(suggestionRun.stepStates['out:suggest']!) as { suggestion: string }).suggestion : null,
  });
});

route('POST', '/api/recruiter/candidates/:id/advance', ['recruiter', 'hr', 'admin'], async r => {
  const stage = advance(r.ctx, r.deps.store, r.params.id!, r.user.displayName, r.user.role);
  /* Trust layer (ADR-0033): stage moves notify active ATS integrations,
     best effort. A delivery failure never fails the advance. */
  try {
    await deliverToActiveIntegrations(r.deps.store, r.ctx, r.deps.fetch ?? fetch, 'stage_advanced',
      stageAdvancedPayload(r.deps.store, r.ctx, r.params.id!, stage),
      atsContractForCandidate(r.deps.store, r.ctx, r.params.id!), r.user.displayName);
  } catch { /* best effort */ }
  r.send(200, { stage });
});

route('POST', '/api/recruiter/candidates/:id/park', ['recruiter', 'hr', 'admin'], r => {
  const parked = park(r.ctx, r.deps.store, r.params.id!, true, r.user.displayName, r.user.role);
  r.send(200, { parked });
});
route('POST', '/api/recruiter/candidates/:id/restore', ['recruiter', 'hr', 'admin'], r => {
  const parked = park(r.ctx, r.deps.store, r.params.id!, false, r.user.displayName, r.user.role);
  r.send(200, { parked });
});

/* SuggestedGaps: AI-proposed improvements wait for recruiter approval.
   Only an approval writes a candidate task (ADR-0007). */
const SUGGESTION_PHRASING: Record<string, (title: string, body: string) => { title: string; body: string; type: 'task' | 'warn' }> = {
  claim_missing_from_cv: (title, body) => ({
    type: 'task', title: 'Add the missing line to your CV',
    body: `${body} Your recruiter agrees, it is earned.`,
  }),
  jd_gap: (title, body) => ({
    type: 'task', title: `Build a story for: ${title}`,
    body: `This appears in your target role requirements. Build a story you can evidence.`,
  }),
  source_conflict: (_title, body) => ({
    type: 'warn', title: 'Align your dates',
    body,
  }),
  metric_confirmed: (title) => ({
    type: 'task', title: `Make sure this is on your CV: ${title}`,
    body: 'This is confirmed and should be visible on your CV.',
  }),
};

route('POST', '/api/recruiter/candidates/:id/flags/:flagId/action', ['recruiter', 'hr', 'admin'], r => {
  const store = r.deps.store;
  const flag = store.flag(r.ctx, r.params.flagId!);
  if (!flag || flag.candidateId !== r.params.id) throw new ApiError(404, 'not_found');
  const action = String(r.body?.action ?? '');
  if (action === 'feed' || action === 'approve') {
    const phrasing = SUGGESTION_PHRASING[flag.type]?.(flag.title, flag.body)
      ?? { type: 'task' as const, title: flag.title, body: flag.body };
    store.setFlagStatus(r.ctx, flag.id, 'actioned');
    store.insertTask({
      id: randomUUID(), tenantId: r.ctx.tenantId, candidateId: flag.candidateId,
      type: phrasing.type, done: false, source: 'recruiter',
      title: phrasing.title, body: phrasing.body,
      flagId: flag.id, createdAt: new Date().toISOString(),
    });
    store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'suggestion_approved', flag.id);
    r.send(200, { status: 'actioned', approved: true });
    return;
  }
  if (action === 'notes' || action === 'resolve' || action === 'discard') {
    store.setFlagStatus(r.ctx, flag.id, action === 'notes' ? 'actioned' : 'resolved');
    store.audit(r.ctx.tenantId, r.user.displayName, r.user.role,
      action === 'discard' ? 'suggestion_discarded' : `flag_${action}`, flag.id);
    r.send(200, { status: action === 'notes' ? 'actioned' : 'resolved' });
    return;
  }
  throw new ApiError(400, 'unknown_action');
});

route('POST', '/api/recruiter/candidates/:id/artifacts', ['recruiter', 'hr', 'admin'], r => {
  const kind = String(r.body?.kind ?? '');
  const title = String(r.body?.title ?? 'Document');
  const text = String(r.body?.text ?? '');
  if (!['resume', 'linkedin_snapshot', 'jd', 'transcript'].includes(kind)) throw new ApiError(400, 'bad_kind');
  if (!text.trim()) throw new ApiError(400, 'empty_document');
  const result = quarantine(r.deps.store, r.ctx, {
    candidateId: r.params.id!, kind: kind as 'resume', title, raw: text, createdBy: r.user.id,
  });
  r.send(200, {
    artifact: { id: result.artifact.id, kind: result.artifact.kind, quarantine: result.artifact.quarantine, injectionAttempts: result.artifact.injectionAttempts },
    events: result.events,
  });
});

route('POST', '/api/recruiter/candidates/:id/builder/start', ['recruiter', 'hr', 'admin'], async r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'builder');
  const run = await r.deps.engine.startRun(r.ctx, {
    flowId: 'submission_builder', candidateId: r.params.id!,
    actorRole: r.user.role, actor: r.user.displayName,
  });
  r.send(200, { run });
});

route('GET', '/api/recruiter/candidates/:id/builder', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'builder');
  const store = r.deps.store;
  const run = store.flowRuns(r.ctx, r.params.id!).find(x => x.flowId === 'submission_builder');
  if (!run) { r.send(200, { run: null, qa: null, deliverables: [] }); return; }
  const out = run.stepStates['out:compose'] ? JSON.parse(run.stepStates['out:compose']!) as {
    client: { doc: string; email: string }; internal: { notes: string }; qa: Array<{ check: string; pass: boolean }>;
  } : null;
  const runStatus = run.status === 'awaiting_human' && run.stepStates['compose_blocked']
    ? { blocked: true, ...(JSON.parse(run.stepStates['compose_blocked']!) as { count: number; need: number }) }
    : { blocked: false };
  r.send(200, {
    run: { id: run.id, status: run.status, currentStep: run.currentStep, error: run.error, gate: runStatus },
    qa: out?.qa ?? null,
    deliverables: out ? [
      { kind: 'submission_doc', content: out.client.doc, internal: false },
      { kind: 'client_email', content: out.client.email, internal: false },
      { kind: 'recruiter_notes', content: out.internal.notes, internal: true },
    ] : [],
  });
});

/* ---------- flows ---------- */
route('POST', '/api/flows/:flowId/start/:candidateId', ['recruiter', 'hr', 'admin'], async r => {
  const run = await r.deps.engine.startRun(r.ctx, {
    flowId: r.params.flowId!, candidateId: r.params.candidateId!,
    actorRole: r.user.role, actor: r.user.displayName,
  });
  r.send(200, { run });
});

/* The candidate's running session for a flow, with what has been said so far,
   so leaving the page or reloading resumes it instead of locking the flow. */
route('GET', '/api/candidate/flows/:flowId/active', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const run = r.deps.store.flowRuns(r.ctx, candidateId)
    .find(x => x.flowId === r.params.flowId && (x.status === 'running' || x.status === 'awaiting_human'));
  if (!run) { r.send(200, { run: null }); return; }
  const session = r.deps.store.sessions(r.ctx, candidateId).find(x => x.flowRunId === run.id) ?? null;
  r.send(200, {
    run, mode: session?.mode ?? null,
    transcript: (session?.transcript ?? []).map(t => ({ who: t.who, text: t.text })),
  });
});

route('POST', '/api/candidate/flows/:flowId/start', ['candidate'], async r => {
  const candidateId = candidateIdFor(r);
  /* The screener flow is gated by the practice module; studios gate by name. */
  const FLOW_MODULE: Record<string, string> = {
    interview_screener: 'practice', resume_studio: 'resume_studio', linkedin_studio: 'linkedin_studio',
  };
  const module = FLOW_MODULE[r.params.flowId!] ?? r.params.flowId!;
  assertModule(r.deps.store, r.ctx.tenantId, module);

  /* Journey gates (ADR-0009): the sequence is enforced server-side. */
  const journey = journeyState(r.deps.store, r.ctx, candidateId);
  if (r.params.flowId === 'resume_studio') {
    if (journey.onboarding !== 'complete' || journey.research !== 'complete') throw new ApiError(409, 'journey_locked');
    if (!r.body?.roleKey) throw new ApiError(400, 'role_required');
  }
  if (r.params.flowId === 'linkedin_studio' && journey.linkedin === 'locked') throw new ApiError(409, 'linkedin_locked');
  if (r.params.flowId === 'interview_screener') {
    const practice = r.body?.mode === 'practice';
    if (practice && journey.practice === 'locked') throw new ApiError(409, 'practice_locked');
    if (!practice && journey.interview === 'locked') throw new ApiError(409, 'interview_locked');
  }

  /* LinkedIn sections are written one request at a time, so a run that is
     still open is simply continued rather than refused. */
  if (r.params.flowId === 'linkedin_studio') {
    const open = r.deps.store.flowRuns(r.ctx, candidateId).find(x => x.flowId === 'linkedin_studio' && (x.status === 'running' || x.status === 'awaiting_human'));
    if (open) { r.send(200, { run: open, resumed: true }); return; }
  }
  const run = await r.deps.engine.startRun(r.ctx, {
    flowId: r.params.flowId!, candidateId, actorRole: 'candidate', actor: r.user.displayName,
    mode: r.body?.mode === 'practice' ? 'practice' : undefined,
    roleKey: r.body?.roleKey ? String(r.body.roleKey) : undefined,
  });
  r.send(200, { run });
});

route('GET', '/api/flows/runs/:id', null, r => {
  const run = r.deps.store.flowRun(r.ctx, r.params.id!);
  if (!run) throw new ApiError(404, 'not_found');
  if (r.user.role === 'candidate' && run.candidateId !== candidateIdFor(r)) throw new ApiError(403, 'forbidden');
  r.send(200, { run });
});

route('POST', '/api/flows/runs/:id/turn', ['candidate', 'recruiter', 'admin'], async r => {
  const run = r.deps.store.flowRun(r.ctx, r.params.id!);
  if (!run) throw new ApiError(404, 'not_found');
  if (r.user.role === 'candidate' && run.candidateId !== candidateIdFor(r)) throw new ApiError(403, 'forbidden');
  const { run: updated, reply } = await r.deps.engine.turn(r.ctx, run.id, String(r.body?.text ?? ''), r.user.displayName);
  r.send(200, { run: updated, reply });
});

route('POST', '/api/flows/runs/:id/resume', ['recruiter', 'hr', 'admin'], async r => {
  const { run } = { run: await r.deps.engine.resume(r.ctx, r.params.id!, r.user.displayName, r.user.role, String(r.body?.action ?? 'approve')) };
  r.send(200, { run });
});

route('POST', '/api/flows/runs/:id/consent', ['candidate'], async r => {
  const run = await r.deps.engine.grantConsent(r.ctx, r.params.id!, r.user.displayName, String(r.body?.scope ?? 'recording and sharing'));
  r.send(200, { run });
});

route('POST', '/api/flows/runs/:id/retry', ['recruiter', 'hr', 'admin'], async r => {
  const run = await r.deps.engine.retryFailed(r.ctx, r.params.id!, r.user.displayName, r.user.role);
  r.send(200, { run });
});

/* ---------- candidate ---------- */
route('GET', '/api/candidate/journey', ['candidate'], r => {
  const view = journeyState(r.deps.store, r.ctx, candidateIdFor(r));
  r.send(200, { journey: view });
});

/* ---------- documents: one upload, reused everywhere (ADR-0022) ---------- */
type DocKind = 'resume' | 'jd';
const DOC_TITLE: Record<DocKind, string> = { resume: 'CV', jd: 'Job description' };

/* Shared by the candidate and recruiter routes. The file is read to text
   (LiteParse for PDF, direct XML for Word), the text goes through
   quarantine like any document, and the artifact records where it came
   from. A pasted JD (`text`) takes the same path minus the file read. */
async function ingestDocument(r: ReqCtx, candidateId: string): Promise<void> {
  const store = r.deps.store;
  const kind = String(r.body?.kind ?? '') as DocKind;
  if (kind !== 'resume' && kind !== 'jd') throw new ApiError(400, 'bad_kind');
  if (!store.candidate(r.ctx, candidateId)) throw new ApiError(404, 'not_found');
  const filename = String(r.body?.filename ?? '').replace(/[^\w .()-]/g, '').slice(0, 120);
  let text: string;
  let source: Record<string, unknown>;
  if (kind === 'jd' && typeof r.body?.text === 'string' && r.body.text.trim()) {
    text = r.body.text;
    source = { pasted: true };
  } else {
    try {
      const doc = await extractDocument(decodeUpload(r.body?.dataBase64));
      text = doc.text;
      source = { filename: filename || DOC_TITLE[kind], format: doc.format, parser: doc.parser, pages: doc.pages, bytes: doc.bytes, sha256: doc.sha256 };
    } catch (e) {
      if (e instanceof DocumentError) throw new ApiError(e.code === 'document_too_large' ? 413 : 400, e.code);
      throw e;
    }
  }
  const { artifact, fields, events } = await attachDocument(store, r.ctx, {
    candidateId, kind, text, filename, source,
    uploader: { id: r.user.id, name: r.user.displayName, role: r.user.role }, llm: r.deps.llm,
  });
  const result = { artifact, events };
  const f = fields as { roles?: Array<{ title: string; company: string; start: string; end: string; bullets: string[] }>; mustHave?: string[]; skills?: Array<{ items: string[] }>; education?: string[]; positioning?: string };
  r.send(200, {
    artifact: { id: result.artifact.id, kind, quarantine: result.artifact.quarantine, injectionAttempts: result.artifact.injectionAttempts },
    /* What we read, for the confirmation screen. */
    read: kind === 'resume'
      ? {
        positioning: f.positioning ?? '',
        roles: (f.roles ?? []).map(x => ({ title: x.title, company: x.company, start: x.start, end: x.end, bullets: x.bullets.length })),
        skills: (f.skills ?? []).reduce((n, g) => n + g.items.length, 0),
        education: (f.education ?? []).length,
      }
      : { mustHave: f.mustHave ?? [] },
    events: result.events,
  });
}

route('POST', '/api/candidate/documents', ['candidate'], r => ingestDocument(r, candidateIdFor(r)), { maxBody: UPLOAD_MAX_BODY });
route('POST', '/api/recruiter/candidates/:id/documents', ['recruiter', 'hr', 'admin'], r => ingestDocument(r, r.params.id!), { maxBody: UPLOAD_MAX_BODY });

route('POST', '/api/candidate/onboarding', ['candidate'], async r => {
  const candidateId = candidateIdFor(r);
  const store = r.deps.store;
  const c = store.candidate(r.ctx, candidateId)!;
  const has = (kind: string) => store.artifacts(r.ctx, candidateId, kind).some(a => a.quarantine !== 'rejected');
  /* The target is the recruiter's when they set it; the candidate fills it
     only when it is empty. */
  const company = c.targetCompany?.trim() || String(r.body?.targetCompany ?? '').trim();
  const role = String(r.body?.targetRole ?? '').trim();
  const linkedinUrl = String(r.body?.linkedinUrl ?? '').trim();
  const linkedinText = String(r.body?.linkedinText ?? '').trim();
  if (!company) throw new ApiError(400, 'company_required');
  /* Documents arrive through /api/candidate/documents, once. Onboarding
     only confirms they are on file, whoever uploaded them. */
  if (!has('resume')) throw new ApiError(400, 'resume_required');
  if (!has('jd')) throw new ApiError(400, 'jd_required');
  if (!linkedinUrl && !linkedinText) throw new ApiError(400, 'linkedin_required');
  if (linkedinUrl && !/^https?:\/\//.test(linkedinUrl)) throw new ApiError(400, 'linkedin_url_invalid');

  if (!c.targetCompany) store.updateCandidate(r.ctx, candidateId, { targetCompany: company });
  if (role && (!c.targetRole || c.targetRole === 'Target role')) store.updateCandidate(r.ctx, candidateId, { targetRole: role });
  if (linkedinText) {
    quarantine(store, r.ctx, { candidateId, kind: 'linkedin_snapshot', title: 'LinkedIn profile', raw: linkedinText, createdBy: r.user.id });
  }
  if (linkedinUrl && !store.artifacts(r.ctx, candidateId).some(a => a.kind === 'linkedin_link')) {
    store.insertArtifact({
      id: randomUUID(), tenantId: r.ctx.tenantId, candidateId, kind: 'linkedin_link',
      title: 'LinkedIn profile link', quarantine: 'clean', fields: { url: linkedinUrl },
      sanitizedText: null, content: null, injectionAttempts: 0,
      createdBy: r.user.id, createdAt: new Date().toISOString(),
    });
  }
  store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'onboarding_submitted', candidateId);

  /* Research Agent fires automatically once the sources are in (linked flow). */
  const run = await r.deps.engine.startRun(r.ctx, {
    flowId: 'research', candidateId, actorRole: 'candidate', actor: r.user.displayName,
  });
  r.send(200, { run, journey: journeyState(store, r.ctx, candidateId) });
});

/* ---------- profile page: candidate approval, expiry, revocation ---------- */
function latestProfilePage(r: ReqCtx, candidateId: string) {
  return r.deps.store.artifacts(r.ctx, candidateId, 'profile_page').filter(a => a.quarantine !== 'rejected').at(-1) ?? null;
}

route('GET', '/api/candidate/profile', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const page = latestProfilePage(r, candidateId);
  r.send(200, {
    page: page ? { id: page.id, share: shareOf(page.fields), live: shareIsLive(page.fields) } : null,
    insight: profileInsight(r.deps.store, r.ctx, candidateId),
  });
});

/* Nothing is shared with a company until the candidate approves it. An
   approval lasts SHARE_DAYS; turning sharing off kills the link at once. */
route('POST', '/api/candidate/profile/share', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const page = latestProfilePage(r, candidateId);
  if (!page) throw new ApiError(409, 'profile_not_ready');
  const enabled = r.body?.enabled === true;
  const now = new Date();
  const share: ShareState = enabled
    ? { enabled: true, approvedAt: now.toISOString(), expiresAt: new Date(now.getTime() + SHARE_DAYS * 86400_000).toISOString() }
    : { ...shareOf(page.fields), enabled: false };
  r.deps.store.updateArtifactFields(r.ctx, page.id, { ...page.fields, share });
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', enabled ? 'profile_share_approved' : 'profile_share_stopped', page.id);
  r.send(200, { share, live: shareIsLive({ share }) });
});

route('POST', '/api/recruiter/candidates/:id/profile/revoke', ['recruiter', 'hr', 'admin'], r => {
  const page = latestProfilePage(r, r.params.id!);
  if (!page) throw new ApiError(404, 'not_found');
  const share = { ...shareOf(page.fields), enabled: false };
  r.deps.store.updateArtifactFields(r.ctx, page.id, { ...page.fields, share });
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'profile_share_revoked', page.id);
  r.send(200, { share });
});

route('GET', '/api/recruiter/candidates/:id/insight', ['recruiter', 'hr', 'admin'], r => {
  const page = latestProfilePage(r, r.params.id!);
  r.send(200, {
    page: page ? { id: page.id, share: shareOf(page.fields), live: shareIsLive(page.fields) } : null,
    insight: profileInsight(r.deps.store, r.ctx, r.params.id!),
  });
});

/* ---------- portfolio connectors (ADR-0022) ---------- */
function connectorView(r: ReqCtx, candidateId: string) {
  const store = r.deps.store;
  const links = store.artifacts(r.ctx, candidateId, 'connector_link');
  const states = connectorStates(store, r.ctx, candidateId);
  return PROVIDERS.map(provider => {
    const link = links.find(l => (l.fields as { provider?: string }).provider === provider);
    const state = states.find(s => s.provider === provider);
    const f = (link?.fields ?? {}) as { username?: string; code?: string; verified?: boolean; verifiedAt?: string | null };
    return {
      provider,
      linked: !!link,
      username: f.username ?? null,
      url: f.username ? profileUrl(provider, f.username) : null,
      verified: !!f.verified,
      verifiedAt: f.verifiedAt ?? null,
      /* The code is shown to the candidate only, to place in their bio. */
      code: r.user.role === 'candidate' && !f.verified ? (f.code ?? null) : null,
      syncedAt: state?.syncedAt || null,
      snapshot: state?.snapshot ?? null,
    };
  });
}

async function syncConnector(r: ReqCtx, candidateId: string, provider: Provider): Promise<void> {
  const store = r.deps.store;
  const link = store.artifacts(r.ctx, candidateId, 'connector_link').find(l => (l.fields as { provider?: string }).provider === provider);
  if (!link) throw new ApiError(404, 'not_linked');
  const f = link.fields as { username: string; code: string; verified?: boolean };
  let snapshot;
  try {
    snapshot = await fetchSnapshot(provider, f.username, r.deps.fetch ?? fetch, process.env.GITHUB_TOKEN || undefined);
  } catch (e) {
    if (e instanceof ConnectorError) throw new ApiError(e.code === 'account_not_found' ? 404 : 502, e.code);
    throw e;
  }
  /* Ownership: the one-time code in the public bio. Once proven it stays
     proven for this link; a new link starts over. */
  const proven = !!f.verified || bioHasCode(snapshot, f.code);
  if (proven && !f.verified) {
    store.updateArtifactFields(r.ctx, link.id, { ...link.fields, verified: true, verifiedAt: new Date().toISOString() });
    store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'connector_verified', `${provider}:${f.username}`);
  }
  for (const old of store.artifacts(r.ctx, candidateId, 'connector_snapshot').filter(a => (a.fields as { provider?: string }).provider === provider)) {
    store.deleteArtifact(r.ctx, old.id);
  }
  store.insertArtifact({
    id: randomUUID(), tenantId: r.ctx.tenantId, candidateId, kind: 'connector_snapshot',
    title: `${provider} snapshot`, quarantine: snapshot.injectionAttempts > 0 ? 'sanitized' : 'clean',
    fields: { provider, username: f.username, fetchedAt: new Date().toISOString(), data: snapshot },
    sanitizedText: null, content: null, injectionAttempts: snapshot.injectionAttempts,
    createdBy: `connector:${provider}`, createdAt: new Date().toISOString(),
  });
  store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'connector_synced', `${provider}:${f.username}`);
}

function providerParam(r: ReqCtx): Provider {
  const p = r.params.provider as Provider;
  if (!PROVIDERS.includes(p)) throw new ApiError(404, 'unknown_provider');
  return p;
}

route('GET', '/api/candidate/connectors', ['candidate'], r => {
  r.send(200, { connectors: connectorView(r, candidateIdFor(r)) });
});

/* Linking is a consented act: a ConsentRecord with scope connect:<provider>
   is created, and disconnecting withdraws it and deletes the data. */
route('POST', '/api/candidate/connectors/:provider', ['candidate'], async r => {
  const store = r.deps.store;
  const candidateId = candidateIdFor(r);
  const provider = providerParam(r);
  let username: string;
  try { username = normalizeUsername(provider, String(r.body?.username ?? '')); }
  catch { throw new ApiError(400, 'invalid_username'); }
  if (store.artifacts(r.ctx, candidateId, 'connector_link').some(l => (l.fields as { provider?: string }).provider === provider)) {
    throw new ApiError(409, 'already_linked');
  }
  const now = new Date().toISOString();
  const consentId = randomUUID();
  store.insertConsent({
    id: consentId, tenantId: r.ctx.tenantId, candidateId, sessionId: null, scope: `connect:${provider}`,
    grantedAt: now, withdrawnAt: null, retentionPolicy: 'until disconnected', createdAt: now,
  });
  store.insertArtifact({
    id: randomUUID(), tenantId: r.ctx.tenantId, candidateId, kind: 'connector_link',
    title: `${provider} account`, quarantine: 'clean',
    fields: { provider, username, code: verificationCode(), verified: false, verifiedAt: null, consentId, linkedAt: now },
    sanitizedText: null, content: null, injectionAttempts: 0, createdBy: r.user.id, createdAt: now,
  });
  store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'connector_linked', `${provider}:${username}`);
  /* A first sync right away; a failure leaves the link in place to retry. */
  let syncError: string | null = null;
  try { await syncConnector(r, candidateId, provider); }
  catch (e) { syncError = e instanceof ApiError ? e.code : 'sync_failed'; }
  r.send(200, { connectors: connectorView(r, candidateId), syncError });
});

route('POST', '/api/candidate/connectors/:provider/sync', ['candidate'], async r => {
  const candidateId = candidateIdFor(r);
  await syncConnector(r, candidateId, providerParam(r));
  r.send(200, { connectors: connectorView(r, candidateId) });
});

route('POST', '/api/candidate/connectors/:provider/disconnect', ['candidate'], r => {
  const store = r.deps.store;
  const candidateId = candidateIdFor(r);
  const provider = providerParam(r);
  const mine = (kind: string) => store.artifacts(r.ctx, candidateId, kind).filter(a => (a.fields as { provider?: string }).provider === provider);
  const link = mine('connector_link')[0];
  if (!link) throw new ApiError(404, 'not_linked');
  const consentId = (link.fields as { consentId?: string }).consentId;
  if (consentId) store.withdrawConsent(r.ctx, consentId);
  for (const a of [...mine('connector_link'), ...mine('connector_snapshot')]) store.deleteArtifact(r.ctx, a.id);
  store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'connector_disconnected', provider);
  r.send(200, { connectors: connectorView(r, candidateId) });
});

route('GET', '/api/recruiter/candidates/:id/connectors', ['recruiter', 'hr', 'admin'], r => {
  if (!r.deps.store.candidate(r.ctx, r.params.id!)) throw new ApiError(404, 'not_found');
  r.send(200, { connectors: connectorView(r, r.params.id!) });
});

/* ---------- screening (ADR-0027): a CV against a JD, any signed-in role ---------- */

const SCREEN_ROLES: Role[] = ['recruiter', 'hr', 'admin', 'candidate'];
/* Read at request time so a deployment can change them without a rebuild. A
   per-user cap stops one account running away; the instance cap stops a public
   demo from spending the model key (ADR-0028). */
const screenUserLimit = () => Math.max(1, Number(process.env.CERTAINTY_SCREEN_DAILY_LIMIT ?? 150) || 150);
const screenInstanceLimit = () => Math.max(1, Number(process.env.CERTAINTY_SCREEN_INSTANCE_DAILY_LIMIT ?? 600) || 600);

/* A document part is either pasted text or an uploaded PDF or Word file. */
async function screeningDoc(part: any, label: 'cv' | 'jd'): Promise<{ text: string; filename: string | null }> {
  if (part && typeof part.text === 'string' && part.text.trim()) return { text: part.text, filename: null };
  if (part && typeof part.dataBase64 === 'string' && part.dataBase64) {
    try {
      const doc = await extractDocument(decodeUpload(part.dataBase64));
      return { text: doc.text, filename: String(part.filename ?? '').replace(/[^\w .()-]/g, '').slice(0, 120) || null };
    } catch (e) {
      if (e instanceof DocumentError) throw new ApiError(e.code === 'document_too_large' ? 413 : 400, `${label}_${e.code}`);
      throw e;
    }
  }
  throw new ApiError(400, `${label}_required`);
}

function screeningView(rec: { id: string; result: unknown; meta: unknown; createdAt: string }, role: Role) {
  return { id: rec.id, createdAt: rec.createdAt, result: rec.result, meta: rec.meta, audience: role === 'candidate' ? 'candidate' : 'recruiter' };
}

/* Stage labels the page shows while a screening runs (ADR-0028). */
const SCREEN_STEPS = ['Reading documents', 'Fetching GitHub', 'Reading the job description', 'Grading the CV', 'Writing next steps'];
const screeningJobs = new JobRegistry({ concurrency: Number(process.env.CERTAINTY_SCREEN_CONCURRENCY ?? 3) || 3 });

route('POST', '/api/screenings', SCREEN_ROLES, async r => {
  const store = r.deps.store;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  /* Running jobs count too, so parallel requests cannot slip past the cap. */
  if (store.countScreeningsSince(r.ctx, r.user.id, since) + screeningJobs.runningFor(r.user.id) >= screenUserLimit()) throw new ApiError(429, 'daily_limit_reached');
  if (store.countAllScreeningsSince(since) + screeningJobs.running() >= screenInstanceLimit()) throw new ApiError(429, 'instance_limit_reached');
  const cv = await screeningDoc(r.body?.cv, 'cv');
  const jd = await screeningDoc(r.body?.jd, 'jd');
  const cvClean = cleanText(cv.text, MAX_CV_CHARS);
  const jdClean = cleanText(jd.text, MAX_JD_CHARS);
  if (cvClean.text.length < 80) throw new ApiError(400, 'cv_too_short');
  if (jdClean.text.length < 60) throw new ApiError(400, 'jd_too_short');
  const ghRaw = String(r.body?.githubUsername ?? '').trim();
  const labelRaw = String(r.body?.label ?? '').trim().slice(0, 80);
  const { user, ctx, deps } = r;
  /* The GitHub stage is listed only when an account was given. */
  const steps = ghRaw ? SCREEN_STEPS : SCREEN_STEPS.filter(x => x !== 'Fetching GitHub');

  let job;
  try {
    job = screeningJobs.start({ tenantId: ctx.tenantId, userId: user.id, kind: 'screening', steps }, async advance => {
      /* Optional GitHub account. It is public data and counts as a claim (not
         verified): a failure to fetch never blocks the screening. */
      let github: { snapshot: Awaited<ReturnType<typeof fetchSnapshot>> & { provider: 'github' }; verified: false } | null = null;
      let githubError: string | null = null;
      if (ghRaw) {
        advance('Fetching GitHub');
        try {
          const username = normalizeUsername('github', ghRaw);
          const snap = await fetchSnapshot('github', username, deps.fetch ?? fetch, process.env.GITHUB_TOKEN || undefined);
          if (snap.provider === 'github') github = { snapshot: snap, verified: false };
        } catch (e) {
          githubError = e instanceof ConnectorError ? e.code : 'github_failed';
        }
      }
      let result;
      try {
        result = await screen({
          cvText: cvClean.text, jdText: jdClean.text, github, llm: deps.llm,
          onStep: step => advance(step === 'rubric' ? 'Reading the job description' : step === 'grading' ? 'Grading the CV' : 'Writing next steps'),
          analyseGithub: async rubric => github
            ? analyseGithub(github.snapshot, false,
              rubric.axes.filter(a => a.id !== 'experience' && a.id !== 'impact').map(a => ({ id: a.id, title: a.title, requirement: a.requirement })),
              deps.llm)
            : null,
        });
      } catch (e) {
        if (e instanceof ScreeningError) { const err = new Error(e.code) as Error & { code: string }; err.code = e.code; throw err; }
        throw e;
      }
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const meta = {
        label: labelRaw || result.jobTitle || 'Screening',
        cvFile: cv.filename, jdFile: jd.filename, cvChars: cvClean.text.length, jdChars: jdClean.text.length,
        injectionAttempts: cvClean.injectionAttempts + jdClean.injectionAttempts,
        githubUsername: github?.snapshot.username ?? null, githubError,
        runBy: user.role,
      };
      deps.store.insertScreening(ctx, user.id, { id, jobTitle: result.jobTitle, overall: result.overall, recommendation: result.recommendation, result, cvText: cvClean.text, jdText: jdClean.text, meta, createdAt });
      deps.store.audit(ctx.tenantId, user.displayName, user.role, 'screening_run', `${id}:${result.recommendation}:${result.producer}`);
      return id;
    });
  } catch (e) {
    if (e instanceof JobBusyError) throw new ApiError(429, 'busy');
    throw e;
  }
  r.send(202, { jobId: job.id, steps });
}, { maxBody: UPLOAD_MAX_BODY * 2 + 200_000 });

route('GET', '/api/screenings/jobs/:id', SCREEN_ROLES, r => {
  const view = screeningJobs.view(r.ctx.tenantId, r.user.id, r.params.id!);
  if (!view) throw new ApiError(404, 'job_not_found');
  r.send(200, { job: view });
});

route('GET', '/api/screenings', SCREEN_ROLES, r => {
  r.send(200, { items: r.deps.store.listScreenings(r.ctx, r.user.id) });
});

route('GET', '/api/screenings/:id', SCREEN_ROLES, r => {
  const rec = r.deps.store.screening(r.ctx, r.user.id, r.params.id!);
  if (!rec) throw new ApiError(404, 'not_found');
  r.send(200, { screening: screeningView(rec, r.user.role) });
});

route('DELETE', '/api/screenings/:id', SCREEN_ROLES, r => {
  if (!r.deps.store.deleteScreening(r.ctx, r.user.id, r.params.id!)) throw new ApiError(404, 'not_found');
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'screening_deleted', r.params.id!);
  r.send(200, { ok: true });
});

/* ---------- batches (ADR-0030): one JD, many CVs, shared by the tenant's staff ---------- */

const BATCH_ROLES: Role[] = ['recruiter', 'hr', 'admin'];
const batchQueue = new BatchQueue({ concurrency: Number(process.env.CERTAINTY_BATCH_CONCURRENCY ?? 2) || 2 });

/* Rank by score; percentile is the share of the OTHER CVs in the batch that
   score lower (ties count half), so it means nothing for a batch of one. */
function leaderboard(items: ReturnType<Store['batchItems']>) {
  const n = items.length;
  return items.map((it, i) => {
    const below = items.filter(o => o.overall < it.overall).length;
    const equal = items.filter(o => o.overall === it.overall).length;
    const res = it.result as {
      criteria: Array<{ priority: string; grade: number; title: string }>; capReason: string | null; producer: string;
      otherRequirements: Array<{ priority: string; status: string; requirement: string }>;
      facts: { years: number | null; statedYears: number | null; skillsFound: string[]; skillsRequired: string[] };
    };
    return {
      id: it.id, rank: i + 1, name: it.candidateName ?? 'Candidate', file: (it.meta?.cvFile as string | null) ?? null,
      overall: it.overall, recommendation: it.recommendation, decision: it.decision, decidedBy: it.decidedBy,
      percentile: n > 1 ? Math.round((100 * (below + 0.5 * (equal - 1))) / (n - 1)) : null,
      capped: !!res.capReason,
      /* The must-haves this CV has no evidence for, for "where the pool falls short". */
      gaps: [
        ...res.criteria.filter(c => c.priority === 'must' && c.grade === 1).map(c => c.title),
        ...res.otherRequirements.filter(o => o.priority === 'must' && o.status === 'missing').map(o => o.requirement.length > 70 ? `${o.requirement.slice(0, 67)}...` : o.requirement),
      ].slice(0, 6),
      mustMissing: res.criteria.filter(c => c.priority === 'must' && c.grade === 1).length
        + res.otherRequirements.filter(o => o.priority === 'must' && o.status === 'missing').length,
      years: res.facts.years ?? res.facts.statedYears, yearsStated: res.facts.years === null && res.facts.statedYears !== null,
      skills: { found: res.facts.skillsFound.length, required: res.facts.skillsRequired.length },
      producer: res.producer,
    };
  });
}

function tallies(items: Array<{ decision: string | null }>) {
  const t = { shortlist: 0, maybe: 0, pass: 0, undecided: 0 };
  for (const it of items) {
    if (it.decision === 'shortlist') t.shortlist++; else if (it.decision === 'maybe') t.maybe++; else if (it.decision === 'pass') t.pass++; else t.undecided++;
  }
  return t;
}

route('POST', '/api/batches', BATCH_ROLES, async r => {
  const jd = await screeningDoc(r.body?.jd, 'jd');
  const jdClean = cleanText(jd.text, MAX_JD_CHARS);
  if (jdClean.text.length < 60) throw new ApiError(400, 'jd_too_short');
  /* The JD is read once: every CV in the batch is judged on the same axes. */
  const rubric = await extractRubric(jdClean.text, r.deps.llm);
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const label = String(r.body?.label ?? '').trim().slice(0, 80) || rubric.jobTitle || 'Batch';
  r.deps.store.insertBatch(r.ctx, r.user.id, { id, label, jdText: jdClean.text, rubric, createdAt });
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'batch_created', `${id}:${label}`);
  r.send(200, { batch: { id, label, createdAt }, axes: rubric.axes.map(a => ({ title: a.title, priority: a.priority, category: a.category })), producer: rubric.producer });
}, { maxBody: UPLOAD_MAX_BODY + 100_000 });

route('POST', '/api/batches/:id/cvs', BATCH_ROLES, async r => {
  const store = r.deps.store;
  const batch = store.batch(r.ctx, r.params.id!);
  if (!batch) throw new ApiError(404, 'not_found');
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  if (store.countScreeningsSince(r.ctx, r.user.id, since) + screeningJobs.runningFor(r.user.id) + batchQueue.inFlightFor(r.user.id) >= screenUserLimit()) throw new ApiError(429, 'daily_limit_reached');
  if (store.countAllScreeningsSince(since) + screeningJobs.running() + batchQueue.inFlight() >= screenInstanceLimit()) throw new ApiError(429, 'instance_limit_reached');
  const cv = await screeningDoc(r.body?.cv, 'cv');
  const cvClean = cleanText(cv.text, MAX_CV_CHARS);
  if (cvClean.text.length < 80) throw new ApiError(400, 'cv_too_short');
  const name = candidateName(cvClean.text, cv.filename);
  const { user, ctx, deps } = r;
  let item;
  try {
    item = batchQueue.enqueue({ tenantId: ctx.tenantId, userId: user.id, batchId: batch.id, name }, async () => {
      let result;
      try {
        result = await screen({ cvText: cvClean.text, jdText: batch.jdText, rubric: batch.rubric as Rubric, llm: deps.llm });
      } catch (e) {
        if (e instanceof ScreeningError) { const err = new Error(e.code) as Error & { code: string }; err.code = e.code; throw err; }
        throw e;
      }
      const id = randomUUID();
      const meta = { label: name, cvFile: cv.filename, jdFile: null, cvChars: cvClean.text.length, jdChars: batch.jdText.length, injectionAttempts: cvClean.injectionAttempts, githubUsername: null, githubError: null, runBy: user.role, batchId: batch.id };
      deps.store.insertScreening(ctx, user.id, { id, jobTitle: result.jobTitle, overall: result.overall, recommendation: result.recommendation, result, cvText: cvClean.text, jdText: batch.jdText, meta, createdAt: new Date().toISOString(), batchId: batch.id, candidateName: name });
      deps.store.audit(ctx.tenantId, user.displayName, user.role, 'screening_run', `${id}:${result.recommendation}:${result.producer}:batch`);
      return id;
    });
  } catch (e) {
    if (e instanceof QueueFullError) throw new ApiError(429, 'busy');
    throw e;
  }
  r.send(202, { item: { id: item.id, name, status: item.status } });
}, { maxBody: UPLOAD_MAX_BODY });

route('GET', '/api/batches', BATCH_ROLES, r => {
  r.send(200, { items: r.deps.store.listBatches(r.ctx) });
});

route('GET', '/api/batches/:id', BATCH_ROLES, r => {
  const store = r.deps.store;
  const batch = store.batch(r.ctx, r.params.id!);
  if (!batch) throw new ApiError(404, 'not_found');
  const items = store.batchItems(r.ctx, batch.id);
  const rubric = batch.rubric as Rubric;
  r.send(200, {
    batch: { id: batch.id, label: batch.label, createdAt: batch.createdAt, mine: batch.userId === r.user.id, jobTitle: rubric.jobTitle },
    axes: rubric.axes.map(a => ({ title: a.title, priority: a.priority, category: a.category })),
    leaderboard: leaderboard(items), tallies: tallies(items),
    queue: batchQueue.view(r.ctx.tenantId, batch.id),
  });
});

route('GET', '/api/batches/:id/items/:sid', BATCH_ROLES, r => {
  const rec = r.deps.store.batchScreening(r.ctx, r.params.id!, r.params.sid!);
  if (!rec) throw new ApiError(404, 'not_found');
  r.send(200, { screening: { ...screeningView(rec, r.user.role), decision: rec.decision } });
});

/* Triage (ADR-0030): shortlist, maybe or pass, by a person. The model never
   sets a decision; null clears one. Every change is audited with who made it. */
const DECISIONS = new Set(['shortlist', 'maybe', 'pass']);
route('POST', '/api/batches/:id/items/:sid/decision', BATCH_ROLES, r => {
  const store = r.deps.store;
  const batchId = r.params.id!;
  const raw = r.body?.decision;
  if (raw !== null && !(typeof raw === 'string' && DECISIONS.has(raw))) throw new ApiError(400, 'invalid_decision');
  if (!store.batchScreening(r.ctx, batchId, r.params.sid!)) throw new ApiError(404, 'not_found');
  store.setDecision(r.ctx, batchId, r.params.sid!, raw, r.user.displayName);
  store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'triage_decision', `${r.params.sid}:${raw ?? 'cleared'}`);
  r.send(200, { decision: raw, tallies: tallies(store.batchItems(r.ctx, batchId)) });
});

route('DELETE', '/api/batches/:id', BATCH_ROLES, r => {
  const batch = r.deps.store.batch(r.ctx, r.params.id!);
  if (!batch) throw new ApiError(404, 'not_found');
  r.deps.store.deleteBatch(r.ctx, batch.id);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, r.user.role, 'batch_deleted', batch.id);
  r.send(200, { ok: true });
});

route('GET', '/api/candidate/me', ['candidate'], r => {
  const view = candidateSelfView(r.ctx, r.deps.store, candidateIdFor(r));
  if (!view) throw new ApiError(404, 'no_candidate_record');
  assertNoInternalFields(view);
  r.send(200, view);
});

route('POST', '/api/candidate/tasks/:id/done', ['candidate'], r => {
  const store = r.deps.store;
  const candidateId = candidateIdFor(r);
  const task = store.db.prepare('SELECT * FROM tasks WHERE tenant_id = ? AND id = ?').get(r.ctx.tenantId, r.params.id!) as any;
  if (!task || task.candidate_id !== candidateId) throw new ApiError(404, 'not_found');
  store.setTaskDone(r.ctx, task.id, true);
  store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'task_done', task.id);
  r.send(200, { ok: true });
});

route('POST', '/api/candidate/sessions', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'practice');
  const mode = r.body?.mode === 'verified' ? 'verified' : 'practice';
  if (mode === 'verified') throw new ApiError(403, 'verified_requires_consent_flow');
  const candidateId = candidateIdFor(r);
  const session = {
    id: randomUUID(), tenantId: r.ctx.tenantId, candidateId, flowRunId: null,
    mode: 'practice' as const, status: 'active' as const, date: new Date().toISOString().slice(0, 10),
    duration: '', star: null, targets: { S: 15, T: 10, A: 50, R: 25 },
    ownership: null, trailing: null, transcript: [], debrief: null,
    consentId: null, createdAt: new Date().toISOString(),
  };
  r.deps.store.insertSession(session);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'practice_session_started', session.id);
  r.send(200, { sessionId: session.id });
});

route('GET', '/api/candidate/consents', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const rows = r.deps.store.db.prepare(
    'SELECT id, scope, granted_at, withdrawn_at, retention_policy FROM consents WHERE tenant_id = ? AND candidate_id = ? ORDER BY created_at')
    .all(r.ctx.tenantId, candidateId) as unknown as Array<{ id: string; scope: string; granted_at: string | null; withdrawn_at: string | null; retention_policy: string }>;
  r.send(200, {
    consents: rows.map(c => ({
      id: c.id, scope: c.scope, grantedAt: c.granted_at, withdrawnAt: c.withdrawn_at,
      retention: c.retention_policy, active: !!c.granted_at && !c.withdrawn_at,
    })),
  });
});

route('POST', '/api/consents/:id/withdraw', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const consent = r.deps.store.consent(r.ctx, r.params.id!);
  if (!consent || consent.candidateId !== candidateId) throw new ApiError(404, 'not_found');
  r.deps.engine.withdrawConsent(r.ctx, consent.id, r.user.displayName);
  r.send(200, { ok: true });
});

/* ---------- admin ---------- */
route('GET', '/api/admin/audit', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'admin');
  r.send(200, { events: r.deps.store.auditList(r.ctx, 500) });
});
route('GET', '/api/admin/entitlements', ['admin'], r => {
  r.send(200, { modules: MODULES, entitlements: r.deps.store.entitlements(r.ctx.tenantId) });
});
route('POST', '/api/admin/entitlements', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'admin');
  const { module, enabled } = r.body ?? {};
  if (!MODULES.includes(module)) throw new ApiError(400, 'unknown_module');
  r.deps.store.setEntitlement(r.ctx.tenantId, module, !!enabled);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, 'admin', 'entitlement_changed', `${module}:${!!enabled}`);
  r.send(200, { ok: true });
});
route('GET', '/api/admin/usage', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'billing');
  r.send(200, invoice(r.deps.store, r.ctx.tenantId));
});
route('GET', '/api/admin/users', ['admin'], r => {
  r.send(200, { users: r.deps.store.listUsers(r.ctx) });
});
/* Tenant hiring model and timezone (ADR-0024). Admin only: it decides the
   stage set the whole tenant runs on. */
route('GET', '/api/admin/settings', ['admin'], r => {
  r.send(200, { settings: r.deps.store.tenantSettings(r.ctx) });
});
route('POST', '/api/admin/settings', ['admin'], r => {
  const patch: { hiringModel?: 'agency' | 'in_house'; timezone?: string } = {};
  if (r.body?.hiringModel !== undefined) {
    if (!['agency', 'in_house'].includes(String(r.body.hiringModel))) throw new ApiError(400, 'bad_hiring_model');
    patch.hiringModel = r.body.hiringModel;
  }
  if (r.body?.timezone !== undefined) patch.timezone = String(r.body.timezone);
  r.deps.store.setTenantSettings(r.ctx, patch);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, 'admin', 'settings_changed', JSON.stringify(patch));
  r.send(200, { settings: r.deps.store.tenantSettings(r.ctx) });
});
route('GET', '/api/admin/flows', ['admin'], r => {
  r.send(200, { flows: r.deps.store.flowDefs(r.ctx).map(f => ({ id: f.id, version: f.version, title: f.title, enabled: f.enabled, steps: f.steps.map(s => ({ id: s.id, kind: s.kind, agent: s.agent, description: s.description })) })) });
});
route('POST', '/api/admin/retention/run', ['admin'], r => {
  const affected = applyRetention(r.deps.store);
  const blobsRemoved = r.deps.blobs ? r.deps.blobs.sweep(r.deps.store.allMediaRefs(), 0) : 0;
  r.send(200, { affected, blobsRemoved });
});

/* ---------- admin: ATS integrations and the delivery log (ADR-0033) ---------- */
function atsDeliveryView(d: AtsDelivery): Record<string, unknown> {
  return {
    id: d.id, integrationId: d.integrationId, event: d.event, status: d.status,
    attempts: d.attempts, responseStatus: d.responseStatus, error: d.error,
    createdAt: d.createdAt, lastAttemptAt: d.lastAttemptAt,
  };
}
route('GET', '/api/admin/ats', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  r.send(200, { integrations: r.deps.store.atsIntegrations(r.ctx).map(atsIntegrationView) });
});
route('POST', '/api/admin/ats', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  try {
    const integration = createAtsIntegration(r.deps.store, r.ctx, {
      provider: String(r.body?.provider ?? 'generic'),
      name: String(r.body?.name ?? ''),
      url: String(r.body?.url ?? ''),
      secret: String(r.body?.secret ?? ''),
    }, r.user.displayName);
    r.send(200, { integration: atsIntegrationView(integration) });
  } catch (e) {
    if (e instanceof AtsError) throw new ApiError(400, e.code);
    throw e;
  }
});
route('POST', '/api/admin/ats/:id/active', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  try {
    const integration = setAtsIntegrationActive(r.deps.store, r.ctx, r.params.id!,
      r.body?.active !== false, r.user.displayName);
    r.send(200, { integration: atsIntegrationView(integration) });
  } catch (e) {
    if (e instanceof AtsError) throw new ApiError(404, e.code);
    throw e;
  }
});
route('DELETE', '/api/admin/ats/:id', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  try {
    deleteAtsIntegration(r.deps.store, r.ctx, r.params.id!, r.user.displayName);
    r.send(200, { ok: true });
  } catch (e) {
    if (e instanceof AtsError) throw new ApiError(404, e.code);
    throw e;
  }
});
/* A signed test event against the integration, so an admin can prove the
   wiring before trusting it with a real stage event. */
route('POST', '/api/admin/ats/:id/test', ['admin'], async r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  try {
    const delivery = await deliverAtsEvent(r.deps.store, r.ctx, r.deps.fetch ?? fetch, {
      integrationId: r.params.id!, event: 'test', payload: testPayload(),
      contract: { clientFacing: true, currentCompensation: null, cvTenureStart: null, cvTenureEnd: null },
      actor: r.user.displayName,
    });
    r.send(200, { delivery: atsDeliveryView(delivery) });
  } catch (e) {
    if (e instanceof AtsError) throw new ApiError(e.code === 'integration_disabled' ? 409 : 404, e.code);
    throw e;
  }
});
route('POST', '/api/admin/ats/deliveries/:id/retry', ['admin'], async r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  const delivery = r.deps.store.atsDelivery(r.ctx, r.params.id!);
  if (!delivery) throw new ApiError(404, 'not_found');
  const candidateId = (delivery.payload as { candidate?: { id?: string } } | null)?.candidate?.id ?? null;
  const contract = candidateId
    ? atsContractForCandidate(r.deps.store, r.ctx, candidateId)
    : { clientFacing: true, currentCompensation: null, cvTenureStart: null, cvTenureEnd: null };
  try {
    r.send(200, { delivery: atsDeliveryView(await retryAtsDelivery(r.deps.store, r.ctx, r.deps.fetch ?? fetch,
      delivery.id, contract, r.user.displayName)) });
  } catch (e) {
    if (e instanceof AtsError) throw new ApiError(e.code === 'attempts_exhausted' ? 409 : 404, e.code);
    throw e;
  }
});
route('GET', '/api/admin/ats/deliveries', ['admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'ats');
  r.send(200, { deliveries: r.deps.store.atsDeliveries(r.ctx).map(atsDeliveryView) });
});

/* ---------- LiveKit Webhook ----------
   Signature-verified and consent-gated; handled in the dispatcher before
   the generic JSON body path because verification needs the raw body. */

/* ---------- LiveKit Voice token (L4: consent chain required) ---------- */
route('POST', '/api/candidate/livekit/token', ['candidate'], async r => {
  const cfg = livekitConfigFromEnv();
  if (!cfg) throw new ApiError(503, 'livekit_not_configured');
  const candidateId = candidateIdFor(r);
  const runId = String(r.body?.runId ?? '');
  /* No run id means no consent chain: refused without minting. */
  if (!runId) throw new ApiError(409, 'consent_required');
  let chain;
  try {
    chain = voiceChain(r.deps.store, r.ctx, candidateId, runId);
  } catch (e) {
    if (e instanceof VoiceError) {
      throw new ApiError(e.code === 'voice_run_not_found' ? 404 : 409, e.code);
    }
    throw e;
  }
  const token = await mintVoiceToken(cfg, chain, r.user.displayName);
  r.deps.store.audit(r.ctx.tenantId, r.user.displayName, 'candidate', 'voice_token_minted',
    `${chain.session.id}:${chain.consentId}`);
  r.send(200, { token, url: cfg.url, sessionId: chain.session.id });
});

/* ---------- GDPR ---------- */
route('GET', '/api/gdpr/export', ['candidate', 'admin'], r => {
  const candidateId = candidateIdFor(r, r.query('candidateId') ?? undefined);
  const data = gdprExport(r.deps.store, r.ctx, candidateId);
  if (r.user.role === 'candidate') assertNoInternalFields(data.sessions ?? []);
  r.send(200, data);
});
route('POST', '/api/gdpr/erase', ['candidate', 'admin'], r => {
  const candidateId = candidateIdFor(r, r.body?.candidateId ?? undefined);
  gdprErase(r.deps.store, r.ctx, candidateId, r.user.displayName);
  r.deps.blobs?.sweep(r.deps.store.allMediaRefs(), 0);
  r.send(200, { ok: true });
});

/* ---------- requisitions and applications (ADR-0024) ---------- */
const actorOf = (r: ReqCtx): Actor => ({ id: r.user.id, name: r.user.displayName, role: r.user.role });
const STAFF: Role[] = ['recruiter', 'hr', 'admin'];
const APPROVERS: Role[] = ['hr', 'admin'];

route('GET', '/api/requisitions', STAFF, r => {
  r.send(200, {
    requisitions: r.deps.store.requisitions(r.ctx),
    stages: stagesFor(r.deps.store, r.ctx),
    settings: r.deps.store.tenantSettings(r.ctx),
  });
});

route('POST', '/api/requisitions', STAFF, r => {
  r.send(200, { requisition: createRequisition(r.deps.store, r.ctx, actorOf(r), r.body ?? {}) });
});

route('GET', '/api/requisitions/:id', STAFF, r => {
  const { requisition, rows } = requisitionPipeline(r.deps.store, r.ctx, r.params.id!);
  r.send(200, {
    requisition, rows,
    stages: stagesFor(r.deps.store, r.ctx),
  });
});

route('POST', '/api/requisitions/:id/update', STAFF, r => {
  r.send(200, { requisition: updateRequisition(r.deps.store, r.ctx, actorOf(r), r.params.id!, r.body ?? {}) });
});

route('POST', '/api/requisitions/:id/submit', STAFF, r => {
  r.send(200, { requisition: submitRequisition(r.deps.store, r.ctx, actorOf(r), r.params.id!) });
});

route('POST', '/api/requisitions/:id/decision', APPROVERS, r => {
  const decision = String(r.body?.decision ?? '');
  if (!['approved', 'rejected', 'changes_requested'].includes(decision)) throw new ApiError(400, 'bad_decision');
  r.send(200, {
    requisition: decideRequisition(r.deps.store, r.ctx, actorOf(r), r.params.id!, decision as 'approved', String(r.body?.comment ?? '')),
  });
});

route('POST', '/api/requisitions/:id/close', STAFF, r => {
  r.send(200, { requisition: closeRequisition(r.deps.store, r.ctx, actorOf(r), r.params.id!) });
});

route('POST', '/api/requisitions/:id/rescore', STAFF, r => {
  r.send(200, rescoreRequisition(r.deps.store, r.ctx, r.params.id!));
});

/* Management reporting: HR and admin only (ADR-0024). */
route('GET', '/api/hr/approvals', ['hr', 'admin'], r => {
  r.send(200, pendingApprovals(r.deps.store, r.ctx));
});

route('GET', '/api/hr/reports', ['hr', 'admin'], r => {
  r.send(200, hiringReports(r.deps.store, r.ctx));
});

/* ---------- offers (ADR-0024) ---------- */
route('POST', '/api/applications/:id/offers', STAFF, r => {
  r.send(200, { offer: createOffer(r.deps.store, r.ctx, actorOf(r), r.params.id!, r.body?.terms ?? {}) });
});
route('GET', '/api/offers/:id', STAFF, r => {
  const offer = r.deps.store.offer(r.ctx, r.params.id!);
  if (!offer) throw new ApiError(404, 'not_found');
  r.send(200, { offer });
});
route('POST', '/api/offers/:id/update', STAFF, r => {
  r.send(200, { offer: updateOffer(r.deps.store, r.ctx, actorOf(r), r.params.id!, r.body?.terms ?? {}) });
});
route('POST', '/api/offers/:id/submit', STAFF, r => {
  r.send(200, { offer: submitOffer(r.deps.store, r.ctx, actorOf(r), r.params.id!) });
});
route('POST', '/api/offers/:id/decision', APPROVERS, r => {
  const decision = String(r.body?.decision ?? '');
  if (!['approved', 'rejected', 'changes_requested'].includes(decision)) throw new ApiError(400, 'bad_decision');
  r.send(200, { offer: decideOffer(r.deps.store, r.ctx, actorOf(r), r.params.id!, decision as 'approved', String(r.body?.comment ?? '')) });
});
route('POST', '/api/offers/:id/send', STAFF, r => {
  r.send(200, { offer: sendOffer(r.deps.store, r.ctx, actorOf(r), r.params.id!) });
});

/* The candidate sees only their own offers, and only their own view. */
route('GET', '/api/candidate/offers', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  r.send(200, { offers: r.deps.store.offers(r.ctx, { candidateId }).map(candidateOfferView) });
});
route('POST', '/api/candidate/offers/:id/respond', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  const offer = r.deps.store.offer(r.ctx, r.params.id!);
  if (!offer || offer.candidateId !== candidateId) throw new ApiError(404, 'not_found');
  if (typeof r.body?.accept !== 'boolean') throw new ApiError(400, 'accept_required');
  r.send(200, { offer: candidateOfferView(respondOffer(r.deps.store, r.ctx, r.params.id!, r.body.accept, String(r.body?.note ?? ''))) });
});

/* ---------- communications (ADR-0024) ---------- */

/* Transport sits behind an interface and fails closed: with no
   CERTAINTY_MESSAGE_URL configured this returns null and messages stay
   queued rather than being silently dropped. */
function messageProvider(deps: ApiDeps): MessageProvider | null {
  const url = process.env.CERTAINTY_MESSAGE_URL;
  if (!url) return null;
  const fetchImpl = deps.fetch;
  return {
    name: 'webhook',
    async send(m, to) {
      const res = await (fetchImpl ?? fetch)(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to, subject: m.subject, body: m.body, channel: m.channel, locale: m.locale }),
      });
      if (!res.ok) throw new Error('provider_error');
      const data = await res.json().catch(() => ({}));
      return { providerId: String((data as { id?: string }).id ?? m.id) };
    },
  };
}

route('GET', '/api/messages', STAFF, r => {
  r.send(200, {
    messages: r.deps.store.messages(r.ctx, {
      candidateId: r.query('candidateId') ?? undefined,
      status: r.query('status') ?? undefined,
      channel: r.query('channel') ?? undefined,
    }),
  });
});
route('POST', '/api/messages', STAFF, r => {
  const candidateId = String(r.body?.candidateId ?? '');
  if (!candidateId) throw new ApiError(400, 'candidate_required');
  r.send(200, { message: queueMessage(r.deps.store, r.ctx, {
    candidateId, applicationId: r.body?.applicationId ?? null,
    channel: r.body?.channel, locale: r.body?.locale,
    template: r.body?.template ?? 'status_update', vars: r.body?.vars,
    subject: r.body?.subject, body: r.body?.body,
  }) });
});
route('POST', '/api/messages/send', STAFF, async r => {
  r.send(200, await sendQueued(r.deps.store, r.ctx, messageProvider(r.deps)));
});
route('POST', '/api/messages/:id/escalate', STAFF, r => {
  r.send(200, { message: escalateMessage(r.deps.store, r.ctx, actorOf(r), r.params.id!, String(r.body?.reason ?? '')) });
});
route('POST', '/api/messages/inbound', STAFF, r => {
  r.send(200, { message: recordInbound(r.deps.store, r.ctx, {
    candidateId: String(r.body?.candidateId ?? ''), applicationId: r.body?.applicationId ?? null,
    channel: r.body?.channel, locale: r.body?.locale, body: String(r.body?.body ?? ''),
  }) });
});
route('GET', '/api/candidate/messages', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  r.send(200, { messages: r.deps.store.messages(r.ctx, { candidateId }).map(m => ({
    id: m.id, channel: m.channel, locale: m.locale, subject: m.subject, body: m.body, status: m.status, createdAt: m.createdAt,
  })) });
});

/* ---------- scheduling (ADR-0024) ---------- */

/* Microsoft 365 in production. Fails closed: no CERTAINTY_CALENDAR_URL means
   the meeting still exists and the ICS is still generated. */
function calendarProvider(deps: ApiDeps): CalendarProvider | null {
  const url = process.env.CERTAINTY_CALENDAR_URL;
  if (!url) return null;
  const fetchImpl = deps.fetch;
  return {
    name: 'm365',
    async createEvent(meeting, details) {
      const res = await (fetchImpl ?? fetch)(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ startsAt: meeting.startsAt, endsAt: meeting.endsAt, timezone: meeting.timezone, ...details }),
      });
      if (!res.ok) throw new Error('calendar_error');
      const data = await res.json().catch(() => ({}));
      return { eventId: String((data as { id?: string }).id ?? meeting.id) };
    },
  };
}

route('POST', '/api/scheduling/slots', STAFF, r => {
  const duration = Number(r.body?.durationMinutes ?? 45);
  const windows = (r.body?.windows ?? []) as Array<{ date: string; start: string; end: string }>;
  const existing = r.deps.store.meetings(r.ctx).filter(m => !['cancelled'].includes(m.status)).map(m => m.startsAt);
  r.send(200, { slots: proposeSlots(windows, duration, { existing, limit: Number(r.body?.limit ?? 12) }) });
});
route('POST', '/api/meetings', STAFF, r => {
  r.send(200, { meeting: createMeeting(r.deps.store, r.ctx, actorOf(r), {
    candidateId: String(r.body?.candidateId ?? ''), applicationId: r.body?.applicationId ?? null,
    requisitionId: r.body?.requisitionId ?? null, kind: r.body?.kind,
    startsAt: String(r.body?.startsAt ?? ''), endsAt: String(r.body?.endsAt ?? ''),
    timezone: r.body?.timezone, location: r.body?.location,
  }) });
});
route('GET', '/api/meetings', STAFF, r => {
  r.send(200, { meetings: r.deps.store.meetings(r.ctx, { candidateId: r.query('candidateId') ?? undefined, status: r.query('status') ?? undefined }) });
});
route('GET', '/api/meetings/:id', STAFF, r => {
  const meeting = r.deps.store.meeting(r.ctx, r.params.id!);
  if (!meeting) throw new ApiError(404, 'not_found');
  const req = meeting.requisitionId ? r.deps.store.requisition(r.ctx, meeting.requisitionId) : null;
  r.send(200, { meeting, ics: icsForMeeting({ meeting, title: req?.title ?? 'Interview', description: req?.description ?? '' }) });
});
route('POST', '/api/meetings/:id/confirm', STAFF, r => { r.send(200, { meeting: confirmMeeting(r.deps.store, r.ctx, actorOf(r), r.params.id!) }); });
route('POST', '/api/meetings/:id/reschedule', STAFF, r => {
  r.send(200, { meeting: rescheduleMeeting(r.deps.store, r.ctx, actorOf(r), r.params.id!, String(r.body?.startsAt ?? ''), String(r.body?.endsAt ?? ''), String(r.body?.note ?? '')) });
});
route('POST', '/api/meetings/:id/cancel', STAFF, r => { r.send(200, { meeting: cancelMeeting(r.deps.store, r.ctx, actorOf(r), r.params.id!, String(r.body?.note ?? '')) }); });
route('POST', '/api/meetings/:id/complete', STAFF, r => { r.send(200, { meeting: completeMeeting(r.deps.store, r.ctx, actorOf(r), r.params.id!) }); });
route('POST', '/api/meetings/:id/calendar', STAFF, async r => {
  const meeting = r.deps.store.meeting(r.ctx, r.params.id!);
  if (!meeting) throw new ApiError(404, 'not_found');
  const req = meeting.requisitionId ? r.deps.store.requisition(r.ctx, meeting.requisitionId) : null;
  const result = await pushToCalendar(r.deps.store, r.ctx, calendarProvider(r.deps), meeting.id, { title: req?.title ?? 'Interview', description: req?.description ?? '' });
  r.send(200, result);
});
route('GET', '/api/candidate/meetings', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  /* The candidate sees when and where, not the agency's internal history. */
  r.send(200, { meetings: r.deps.store.meetings(r.ctx, { candidateId }).map(m => ({
    id: m.id, kind: m.kind, startsAt: m.startsAt, endsAt: m.endsAt, timezone: m.timezone, location: m.location, status: m.status,
    title: m.requisitionId ? (r.deps.store.requisition(r.ctx, m.requisitionId)?.title ?? 'Interview') : 'Interview',
  })) });
});

/* ---------- assessments (ADR-0024) ---------- */
route('POST', '/api/assessments', STAFF, r => {
  r.send(200, { assessment: createAssessment(r.deps.store, r.ctx, actorOf(r), r.body ?? {}) });
});
route('GET', '/api/assessments', STAFF, r => {
  r.send(200, { assessments: r.deps.store.assessments(r.ctx) });
});
route('GET', '/api/assessments/:id', STAFF, r => {
  const assessment = r.deps.store.assessment(r.ctx, r.params.id!);
  if (!assessment) throw new ApiError(404, 'not_found');
  r.send(200, { assessment, attempts: r.deps.store.attempts(r.ctx, { assessmentId: assessment.id }) });
});
route('POST', '/api/assessments/:id/invite', STAFF, r => {
  const candidateId = String(r.body?.candidateId ?? '');
  if (!candidateId) throw new ApiError(400, 'candidate_required');
  r.send(200, { attempt: inviteAttempt(r.deps.store, r.ctx, actorOf(r), r.params.id!, candidateId, r.body?.applicationId ?? null) });
});
route('POST', '/api/assessments/:id/rescore', STAFF, r => {
  r.send(200, rescoreAssessment(r.deps.store, r.ctx, r.params.id!));
});

route('GET', '/api/candidate/attempts', ['candidate'], r => {
  const candidateId = candidateIdFor(r);
  r.send(200, { attempts: r.deps.store.attempts(r.ctx, { candidateId }).map(a => {
    const asm = r.deps.store.assessment(r.ctx, a.assessmentId);
    return { ...candidateAttemptView(a), title: asm?.title ?? 'Assessment', durationMinutes: asm?.durationMinutes ?? null, questionCount: asm?.questions.length ?? 0 };
  }) });
});
route('POST', '/api/attempts/:id/start', ['candidate'], r => {
  const attempt = r.deps.store.attempt(r.ctx, r.params.id!);
  if (!attempt || attempt.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  const started = startAttempt(r.deps.store, r.ctx, attempt.id);
  const assessment = r.deps.store.assessment(r.ctx, attempt.assessmentId)!;
  /* The candidate sees the questions without the correct answers. */
  r.send(200, { attempt: candidateAttemptView(started), questions: assessment.questions.map(q => ({ id: q.id, prompt: q.prompt, type: q.type, options: q.options, points: q.points, competency: q.competency })) });
});
route('POST', '/api/attempts/:id/submit', ['candidate'], r => {
  const attempt = r.deps.store.attempt(r.ctx, r.params.id!);
  if (!attempt || attempt.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  const scored = submitAttempt(r.deps.store, r.ctx, attempt.id, (r.body?.answers ?? {}) as Record<string, string>, r.body?.durationMinutes ?? null);
  r.send(200, { attempt: candidateAttemptView(scored) });
});

/* ---------- live interview assist and voice completion (ADR-0024) ---------- */
function competenciesFor(r: ReqCtx, sessionCandidateId: string): string[] {
  const app = r.deps.store.applications(r.ctx, { candidateId: sessionCandidateId }).find(a => a.primary);
  const req = app ? r.deps.store.requisition(r.ctx, app.requisitionId) : null;
  return req ? req.criteria.mustHaves.map(m => m.label) : [];
}

/* Live assist for the human interviewer: follow-ups, compliance risks and a
   running scorecard from the transcript so far. Never writes anything. */
route('POST', '/api/sessions/:id/assist', STAFF, r => {
  const session = r.deps.store.session(r.ctx, r.params.id!);
  if (!session) throw new ApiError(404, 'not_found');
  const competencies = (r.body?.competencies as string[] | undefined) ?? competenciesFor(r, session.candidateId);
  r.send(200, liveAssist(session.transcript, competencies));
});
route('POST', '/api/sessions/:id/complete', STAFF, async r => {
  const session = r.deps.store.session(r.ctx, r.params.id!);
  if (!session) throw new ApiError(404, 'not_found');
  const competencies = (r.body?.competencies as string[] | undefined) ?? competenciesFor(r, session.candidateId);
  const result = completeVoiceSession(r.deps.store, r.ctx, session.id, competencies);
  /* Trust layer (ADR-0032): a completed verified consented session is
     split into Q&A blocks; practice and unconsented sessions are simply
     not chunked. (ADR-0033) the session event notifies ATS, best effort. */
  let chunks: number | null = null;
  try {
    chunks = writeChunkArtifacts(r.deps.store, r.ctx, session.id, r.user.displayName).blocks;
  } catch { /* not chunkable: practice, active consent withdrawn, or mid-flow */ }
  if (session.mode === 'verified') {
    try {
      await deliverToActiveIntegrations(r.deps.store, r.ctx, r.deps.fetch ?? fetch, 'session_completed',
        sessionCompletedPayload(r.deps.store, r.ctx, session.id),
        atsContractForCandidate(r.deps.store, r.ctx, session.candidateId), r.user.displayName);
    } catch { /* best effort */ }
  }
  r.send(200, { ...result, chunks });
});
/* A candidate can read the completion notes for their own session. */
route('GET', '/api/candidate/sessions/:id/notes', ['candidate'], r => {
  const session = r.deps.store.session(r.ctx, r.params.id!);
  if (!session || session.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  r.send(200, completionNotes(session.transcript, []));
});

/* ---------- trust layer: proctoring reads and chunk blocks (ADR-0031/0032) ---------- */
route('GET', '/api/recruiter/candidates/:id/proctoring', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'proctoring');
  if (!r.deps.store.candidate(r.ctx, r.params.id!)) throw new ApiError(404, 'not_found');
  r.send(200, proctorSummary(r.deps.store, r.ctx, r.params.id!));
});
route('GET', '/api/recruiter/candidates/:id/sessions/:sessionId/chunks', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'proctoring');
  try {
    r.send(200, { chunks: chunksForSession(r.deps.store, r.ctx, r.params.sessionId!) });
  } catch (e) {
    if (e instanceof ChunkingError) throw new ApiError(404, 'not_found');
    throw e;
  }
});
route('POST', '/api/recruiter/candidates/:id/sessions/:sessionId/chunks', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'proctoring');
  try {
    r.send(200, writeChunkArtifacts(r.deps.store, r.ctx, r.params.sessionId!, r.user.displayName));
  } catch (e) {
    if (e instanceof ChunkingError) {
      throw new ApiError(e.code === 'session_not_found' ? 404 : 409, e.code);
    }
    throw e;
  }
});

/* ---------- question library (ADR-0034 to ADR-0037) ----------
   The candidate surface: browse the platform bank, record an answer per
   question in their own time, own the library, see the full heatmap. The
   recruiter surface: upload pools, approve the canonicalization, match,
   rank, compile, request fresh answers. */

route('GET', '/api/candidate/questions', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const bank = bankWithAnswerState(r.deps.store, r.ctx, candidateIdFor(r));
  const needle = r.query('q');
  const industry = r.query('industry');
  const domain = r.query('domain');
  const filtered = bank.filter(q =>
    (!industry || q.industry === industry) && (!domain || q.domain === domain)
    && (!needle || q.canonical.toLowerCase().includes(needle.toLowerCase())));
  r.send(200, { questions: filtered, bank: candidateQuestionBank(r.deps.store, r.ctx, { industry: industry ?? undefined, domain: domain ?? undefined, q: needle ?? undefined }) });
});

/* A recording is uploaded first (bytes, then a reference and hash), then the
   answer names that reference. The reference must name this tenant and the
   stored bytes must match the hash, so an answer can only ever point at a
   recording this candidate's agency actually holds. */
route('POST', '/api/candidate/answers/media', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  if (!r.deps.blobs) throw new ApiError(503, 'media_storage_unavailable');
  const ext = ALLOWED_MEDIA[String(r.body?.mime ?? '').split(';')[0]!.trim().toLowerCase()];
  if (!ext) throw new ApiError(400, 'media_type_unsupported');
  const b64 = String(r.body?.dataBase64 ?? '');
  if (!b64) throw new ApiError(400, 'empty_media');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength === 0) throw new ApiError(400, 'empty_media');
  if (bytes.byteLength > MAX_BLOB_BYTES) throw new ApiError(413, 'media_too_large');
  const info = r.deps.blobs.put(r.ctx.tenantId, bytes, ext);
  r.send(200, { sha256: info.sha256, bytes: info.bytes, storageRef: info.ref });
}, { maxBody: MEDIA_MAX_BODY });

route('POST', '/api/candidate/answers', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  let media = null as null | { sha256: string; bytes: number; durationS: number; storageRef: string };
  if (r.body?.media && typeof r.body.media === 'object') {
    media = {
      sha256: String(r.body.media.sha256 ?? ''),
      bytes: Number(r.body.media.bytes ?? 0),
      durationS: Number(r.body.durationS ?? 0),
      storageRef: String(r.body.media.storageRef ?? ''),
    };
    if (!r.deps.blobs) throw new ApiError(503, 'media_storage_unavailable');
    const ref = media.storageRef;
    if (tenantOfRef(ref) !== r.ctx.tenantId || !ref.includes(media.sha256) || !r.deps.blobs.stat(ref)) {
      throw new ApiError(400, 'media_not_uploaded');
    }
  }
  const result = recordAnswer(r.deps.store, r.ctx, candidateIdFor(r), {
    questionId: String(r.body?.questionId ?? ''),
    transcript: String(r.body?.transcript ?? ''),
    durationS: Number(r.body?.durationS ?? 0),
    media,
  }, r.user.displayName);
  r.send(200, {
    answerId: result.answer.id, consentId: result.consentId,
    injectionAttempts: result.injectionAttempts, visibility: result.answer.visibility,
  });
});

/* Playback. The candidate plays their own recording; staff play a recording
   only while it is published for a role and only inside their own tenant.
   Range requests are honoured so the browser can seek. */
route('GET', '/api/answers/:id/media', ['candidate', 'recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const answer = r.deps.store.answer(r.ctx, r.params.id!);
  if (!answer) throw new ApiError(404, 'not_found');
  if (r.user.role === 'candidate') {
    if (answer.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  } else if (answer.visibility !== 'role_published') throw new ApiError(404, 'not_found');
  const media = answer.mediaId ? r.deps.store.media(r.ctx, answer.mediaId) : null;
  if (!media || !r.deps.blobs || tenantOfRef(media.storageRef) !== r.ctx.tenantId) throw new ApiError(404, 'no_recording');
  const buf = r.deps.blobs.read(media.storageRef);
  if (!buf) throw new ApiError(404, 'no_recording');
  const type = media.storageRef.endsWith('.mp4') ? 'video/mp4' : media.storageRef.endsWith('.m4a') ? 'audio/mp4' : media.storageRef.endsWith('.ogg') ? 'audio/ogg' : 'video/webm';
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(r.header('range') ?? '');
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), buf.byteLength - 1) : buf.byteLength - 1;
    if (start > end || start >= buf.byteLength) { r.sendRaw(416, { ...base, 'Content-Range': `bytes */${buf.byteLength}` }, Buffer.alloc(0)); return; }
    r.sendRaw(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${buf.byteLength}`, 'Content-Length': end - start + 1 }, buf.subarray(start, end + 1));
    return;
  }
  r.sendRaw(200, { ...base, 'Content-Length': buf.byteLength }, buf);
});

route('GET', '/api/candidate/answers', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const store = r.deps.store;
  /* `playable` says a recording can really be fetched (seeded answers carry a
     reference but no file), so the page never shows a broken player. */
  const answers = answersForCandidate(store, r.ctx, candidateIdFor(r)).map(a => {
    const full = store.answer(r.ctx, a.id);
    const media = full?.mediaId ? store.media(r.ctx, full.mediaId) : null;
    return { ...a, playable: !!(media && r.deps.blobs?.stat(media.storageRef)) };
  });
  r.send(200, { answers });
});

route('POST', '/api/candidate/answers/:id/visibility', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const answer = r.deps.store.answer(r.ctx, r.params.id!);
  if (!answer || answer.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  r.send(200, { answer: setAnswerVisibility(r.deps.store, r.ctx, r.params.id!,
    r.body?.visibility === 'role_published' ? 'role_published' : 'private', r.user.displayName) });
});

route('DELETE', '/api/candidate/answers/:id', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const answer = r.deps.store.answer(r.ctx, r.params.id!);
  if (!answer || answer.candidateId !== candidateIdFor(r)) throw new ApiError(404, 'not_found');
  const mediaRef = answer.mediaId ? r.deps.store.media(r.ctx, answer.mediaId)?.storageRef : null;
  revokeAnswer(r.deps.store, r.ctx, r.params.id!, r.user.displayName);
  if (mediaRef && r.deps.blobs) r.deps.blobs.remove(mediaRef);
  r.send(200, { revoked: true });
});

/* The candidate's own heatmap: every signal kind, because it is their data
   and their coaching surface (ADR-0036's audience partition). */
route('GET', '/api/candidate/heatmap', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { heatmap: signalHeatmap(r.deps.store, r.ctx, candidateIdFor(r), 'self'), label: 'machine signal' });
});

/* The candidate's job browse: open requisitions with their attached active
   pools, the entry point into recording answers per question. */
route('GET', '/api/candidate/jobs', ['candidate'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const pools = r.deps.store.pools(r.ctx).filter(p => p.status === 'active');
  const jobs = r.deps.store.requisitions(r.ctx).filter(q => q.status === 'open').map(q => {
    const attached = pools.filter(p => p.requisitionId === q.id)
      .map(p => ({ id: p.id, name: p.name, questions: p.items.filter(i => i.questionId).length }));
    return {
      id: q.id, title: q.title, department: q.department, location: q.location,
      remoteOk: q.criteria.remoteOk, pools: attached,
    };
  });
  r.send(200, { jobs });
});

route('GET', '/api/questions', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { questions: r.deps.store.questionBank(r.ctx).map(q => ({
    id: q.id, canonical: q.canonical, origin: q.origin, industry: q.industry,
    domain: q.domain, topic: q.topic, difficulty: q.difficulty, aliases: q.aliases.length,
  })) });
});

route('POST', '/api/pools', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const raw = Array.isArray(r.body?.questions) ? r.body.questions.map((q: unknown) => String(q)) : [];
  r.send(200, { pool: poolView(submitPool(r.deps.store, r.ctx, {
    name: String(r.body?.name ?? ''),
    description: r.body?.description ? String(r.body.description) : '',
    questions: raw,
    requisitionId: r.body?.requisitionId ? String(r.body.requisitionId) : null,
  }, r.user.displayName)) });
});

route('GET', '/api/pools', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { pools: r.deps.store.pools(r.ctx).map(poolView) });
});

route('GET', '/api/pools/:id', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const pool = r.deps.store.pool(r.ctx, r.params.id!);
  if (!pool) throw new ApiError(404, 'not_found');
  r.send(200, { pool: poolView(pool), items: pool.items });
});

route('POST', '/api/pools/:id/approve', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { pool: poolView(approvePool(r.deps.store, r.ctx, r.params.id!, r.user.displayName)) });
});

route('POST', '/api/pools/:id/retire', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { pool: poolView(retirePool(r.deps.store, r.ctx, r.params.id!, r.user.displayName)) });
});

/* The backend search: candidates ranked by coverage, match quality and
   freshness over their published answers, question-to-question. */
route('POST', '/api/pools/:id/match', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { ranking: rankCandidates(r.deps.store, r.ctx, r.params.id!) });
});

route('POST', '/api/pools/:id/match/:candidateId', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { match: matchPoolForCandidate(r.deps.store, r.ctx, r.params.id!, r.params.candidateId!) });
});

/* The compiler: stitch the best matching answers into a reel with
   provenance, write the compiled_profile artifact, and best effort notify
   the ATS. Rendering a video file is a post-funding decision; the manifest
   is the deliverable. */
route('POST', '/api/pools/:id/compile', ['recruiter', 'hr', 'admin'], async r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const compile = compileProfile(r.deps.store, r.ctx, r.params.id!, String(r.body?.candidateId ?? ''),
    undefined, r.user.displayName);
  try {
    await deliverToActiveIntegrations(r.deps.store, r.ctx, r.deps.fetch ?? fetch, 'compiled_profile',
      compiledProfilePayload(r.deps.store, r.ctx, compile),
      atsContractForCandidate(r.deps.store, r.ctx, compile.candidateId), r.user.displayName);
  } catch { /* best effort: the reel exists in the spine regardless */ }
  r.send(200, { reel: compiledProfileView(r.deps.store, r.ctx, compile.artifactId) });
});

route('GET', '/api/profiles/:id', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  r.send(200, { reel: compiledProfileView(r.deps.store, r.ctx, r.params.id!) });
});

/* The other branch of the recruiter's decision: request fresh answers on
   the pool, all or selected. Clearing for round 2 stays the stage advance. */
route('POST', '/api/pools/:id/request/:candidateId', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const questionIds = Array.isArray(r.body?.questionIds) ? r.body.questionIds.map((q: unknown) => String(q)) : 'all';
  r.send(200, requestPoolAnswers(r.deps.store, r.ctx, r.params.id!, r.params.candidateId!,
    questionIds as string[] | 'all', r.user.displayName));
});

/* The analyzer ingest: coherence and correctness claims with their quotes.
   The deterministic verbosity signal computed at answer write and can never
   be posted here. */
route('POST', '/api/answers/:id/signals', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const batch = Array.isArray(r.body?.signals) ? r.body.signals : [];
  r.send(200, ingestSignals(r.deps.store, r.ctx, r.params.id!, batch, r.user.displayName));
});

/* The recruiter signal view: transcript-grounded kinds only, on published
   answers only. Self-only kinds are filtered in the module, not here. */
route('GET', '/api/recruiter/candidates/:id/signals', ['recruiter', 'hr', 'admin'], r => {
  assertModule(r.deps.store, r.ctx.tenantId, 'library');
  const published = r.deps.store.answers(r.ctx, { candidateId: r.params.id! })
    .filter(a => a.visibility === 'role_published');
  const answers = published.map(a => ({
    answerId: a.id,
    questionId: a.questionId,
    recordedAt: a.recordedAt,
    signals: recruiterSignalsForAnswer(r.deps.store, r.ctx, a.id),
  }));
  const ids = published.map(a => a.id);
  const heatmap = signalHeatmap(r.deps.store, r.ctx, r.params.id!, 'recruiter', { answersOf: () => ids });
  r.send(200, { answers, heatmap, label: 'machine signal' });
});

/* A recruiter attaches a candidate to an open requisition (bulk or one at a
   time). The candidate may already exist or arrive by name and email. */
route('POST', '/api/requisitions/:id/apply', STAFF, r => {
  const result = applyToRequisition(r.deps.store, r.ctx, actorOf(r), { ...r.body, requisitionId: r.params.id!, source: r.body?.source ?? 'recruiter' });
  r.send(200, { applicationId: result.application.id, candidateId: result.candidateId, dedup: result.dedup });
});

/* Bulk add: a list of candidate rows. One bad row never fails the batch. */
route('POST', '/api/requisitions/:id/bulk', STAFF, r => {
  const rows = Array.isArray(r.body?.candidates) ? r.body.candidates : [];
  if (!rows.length) throw new ApiError(400, 'candidates_required');
  r.send(200, bulkApply(r.deps.store, r.ctx, actorOf(r), r.params.id!, rows));
});

/* Bulk CV upload, one file per request so the browser can show progress per
   file: read, de-duplicate, attach, score (ADR-0026). A file that cannot be
   read is refused before any candidate exists. */
route('POST', '/api/requisitions/:id/upload', STAFF, async r => {
  try {
    const result = await applyWithCv(r.deps.store, r.ctx, {
      requisitionId: r.params.id!, bytes: decodeUpload(r.body?.dataBase64),
      filename: String(r.body?.filename ?? ''), source: 'bulk',
      uploader: { id: r.user.id, name: r.user.displayName, role: r.user.role }, llm: r.deps.llm,
    });
    r.send(200, {
      candidateId: result.candidateId, applicationId: result.application.id, name: result.name,
      created: result.created, dedup: result.dedup, rolesRead: result.rolesRead, parsedBy: result.parsedBy,
      status: result.application.status, score: result.application.score?.total ?? null,
    });
  } catch (e) {
    if (e instanceof IntakeError || e instanceof DocumentError) throw new ApiError(e.code === 'document_too_large' ? 413 : 400, e.code);
    throw e;
  }
}, { maxBody: UPLOAD_MAX_BODY });

/* One application, one stage (A9: a human action). */
route('POST', '/api/applications/:id/advance', STAFF, async r => {
  try {
    const stage = advanceApplication(r.ctx, r.deps.store, r.params.id!, r.user.displayName, r.user.role);
    /* Trust layer (ADR-0033): the stage event goes to every active
       integration of the tenant, best effort. */
    const app = r.deps.store.application(r.ctx, r.params.id!);
    if (app) {
      try {
        await deliverToActiveIntegrations(r.deps.store, r.ctx, r.deps.fetch ?? fetch, 'stage_advanced',
          stageAdvancedPayload(r.deps.store, r.ctx, app.candidateId, stage),
          atsContractForCandidate(r.deps.store, r.ctx, app.candidateId), r.user.displayName);
      } catch { /* best effort */ }
    }
    r.send(200, { stage });
  } catch (e) {
    if (e instanceof StageError) throw e;
    throw new ApiError(409, e instanceof Error ? e.message.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '') : 'advance_failed');
  }
});

route('POST', '/api/applications/:id/override', STAFF, r => {  const kind = String(r.body?.kind ?? '');
  if (!['adjust', 'include', 'exclude'].includes(kind)) throw new ApiError(400, 'bad_override');
  const application = overrideApplication(r.deps.store, r.ctx, actorOf(r), r.params.id!, {
    kind: kind as 'adjust', delta: r.body?.delta, reason: String(r.body?.reason ?? ''),
  });
  r.send(200, { application });
});

/* ---------- dispatcher ---------- */
export async function handleApi(req: IncomingMessage, res: ServerResponse, deps: ApiDeps,
  url: URL, auth: { user: User; csrf: string } | null): Promise<boolean> {
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/api/auth/login' || url.pathname === '/api/auth/logout') {
    await handleAuth(req, res, deps, url, send);
    return true;
  }
  if (req.method === 'GET' && handlePublicProfile(deps, url, send, auth)) return true;
  /* The apply page is public by design (ADR-0024): only an open requisition
     resolves, and only its public fields leave the server. */
  if (url.pathname.startsWith('/api/public/requisitions/') && req.method === 'GET') {
    const id = url.pathname.slice('/api/public/requisitions/'.length);
    const req0 = deps.store.publicRequisition(id);
    if (!req0) { send(404, { error: 'not_found' }); return true; }
    send(200, { requisition: {
      id: req0.id, title: req0.title, department: req0.department, location: req0.location,
      description: req0.description, headcount: req0.headcount,
      mustHaves: req0.criteria.mustHaves.map(m => ({ id: m.id, label: m.label, required: m.required })),
      minYears: req0.criteria.minYears, remoteOk: req0.criteria.remoteOk,
      workAuthRequired: req0.criteria.workAuthRequired,
    } });
    return true;
  }
  /* Public apply (ADR-0026): CV required, consent recorded as a
     ConsentRecord, rate limited per source address, upload-sized body. */
  if (url.pathname.startsWith('/api/public/apply/') && req.method === 'POST') {
    const id = url.pathname.slice('/api/public/apply/'.length);
    const ip = `apply:${req.socket.remoteAddress ?? 'unknown'}`;
    if (loginRateLimited(ip)) { send(429, { error: 'too_many_attempts' }); return true; }
    recordFailure(ip);
    let body: any;
    try { body = await readBody(req, UPLOAD_MAX_BODY); } catch { send(413, { error: 'too_large' }); return true; }
    const req0 = deps.store.publicRequisition(id);
    if (!req0) { send(404, { error: 'not_found' }); return true; }
    if (body?.consent !== true) { send(400, { error: 'consent_required' }); return true; }
    if (!body?.dataBase64) { send(400, { error: 'cv_required' }); return true; }
    const ctx = { tenantId: req0.tenantId };
    try {
      const answers = (body?.answers && typeof body.answers === 'object' ? body.answers : {}) as Record<string, string>;
      const result = await applyWithCv(deps.store, ctx, {
        requisitionId: req0.id, bytes: decodeUpload(body.dataBase64), filename: String(body?.filename ?? 'CV'),
        source: 'apply_page', answers: { workAuthorized: String(answers.workAuthorized ?? '') },
        name: body?.name ? String(body.name) : undefined,
        email: body?.email ? String(body.email) : null, phone: body?.phone ? String(body.phone) : null,
        uploader: { id: 'public', name: 'Public applicant', role: 'candidate' }, llm: deps.llm,
      });
      const now = new Date().toISOString();
      deps.store.insertConsent({
        id: randomUUID(), tenantId: req0.tenantId, candidateId: result.candidateId, sessionId: null,
        scope: `application:${req0.id}`, grantedAt: now, withdrawnAt: null,
        retentionPolicy: '12 months after the requisition closes', createdAt: now,
      });
      deps.store.audit(req0.tenantId, 'Public applicant', 'candidate', 'application_consent', result.application.id);
      send(200, { received: true, dedup: !!result.dedup });
    } catch (e) {
      if (e instanceof HiringError || e instanceof IntakeError || e instanceof DocumentError) { send(400, { error: e.code }); return true; }
      throw e;
    }
    return true;
  }
  /* The webhook is public but signature-authenticated: it is verified
     against the raw body before anything else runs. */
  if (url.pathname === '/api/webhooks/livekit' && req.method === 'POST') {
    await handleVoiceWebhook(req, deps, send);
    return true;
  }
  /* The proctor webhook (ADR-0031) is public but signature-authenticated:
     HMAC-SHA256 over the raw body, timing-safe, with a freshness window so
     a captured request cannot be replayed. */
  if (url.pathname === '/api/webhooks/proctor' && req.method === 'POST') {
    const cfg = proctorConfigFromEnv();
    if (!cfg) { send(503, { error: 'proctor_not_configured' }); return true; }
    let raw: string;
    try {
      raw = await readRawBody(req);
    } catch {
      send(413, { error: 'too_large' });
      return true;
    }
    const header = req.headers['x-certainty-signature'] as string | undefined;
    if (!verifyProctorWebhook(cfg, raw, header)) { send(401, { error: 'invalid_signature' }); return true; }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      send(400, { error: 'bad_json' });
      return true;
    }
    try {
      const result = ingestProctorEvent(deps.store, body);
      send(200, { success: true, kind: result.kind, artifactId: result.artifactId, flagId: result.flagId });
    } catch (e) {
      if (e instanceof ProctorError) {
        const status = e.code === 'missing_candidate_id' ? 400
          : e.code === 'candidate_not_found' ? 404
          : e.code === 'event_refused' ? 422
          : e.code === 'module_not_entitled' ? 402 : 409;
        send(status, { error: e.code });
        return true;
      }
      console.error('proctor webhook error', e);
      send(500, { error: 'internal' });
    }
    return true;
  }
  if (!auth && url.pathname === '/api/auth/sso' && req.method === 'POST') {
    const body = await readBody(req);
    const provider = entraFromEnv(process.env, deps.fetch);
    const user = await resolveSsoUser(deps.store, provider, String(body?.token ?? ''), body?.tenantId ? String(body.tenantId) : undefined);
    if (!user) { send(401, { error: provider ? 'sso_rejected' : 'sso_not_configured' }); return true; }
    const session = issueSession(user);
    deps.store.audit(user.tenantId, user.displayName, user.role, 'login_sso', user.id);
    res.setHeader('Set-Cookie', [
      `certainty_s=${session.token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200`,
      `certainty_csrf=${session.csrf}; Path=/; SameSite=Lax; Max-Age=43200`,
    ]);
    send(200, { user: { id: user.id, email: user.email, role: user.role, displayName: user.displayName, tenantId: user.tenantId } });
    return true;
  }
  if (!auth) { send(401, { error: 'unauthenticated' }); return true; }
  const match = routes.find(rt => rt.method === req.method && rt.re.test(url.pathname));
  if (!match) { send(404, { error: 'no_route' }); return true; }
  if (match.roles && !match.roles.includes(auth.user.role)) { send(403, { error: 'forbidden' }); return true; }
  const params = (url.pathname.match(match.re)!.groups ?? {}) as Record<string, string>;
  try {
    if (req.method !== 'GET') checkCsrf(req, auth.csrf);
    /* A password someone else chose (a recruiter-generated one) unlocks
       nothing but the screen that replaces it. */
    if (auth.user.mustChangePassword && !PASSWORD_GATE_ALLOWED.has(url.pathname)) {
      throw new ApiError(403, 'password_change_required');
    }
    /* Any route addressed at a candidate (path id or :candidateId) answers 404
       when that candidate is not in the caller's tenant, before any handler
       runs: unknown and foreign ids are indistinguishable. */
    const addressed = /^\/api\/recruiter\/candidates\/[^/]+\//.test(url.pathname) ? params.id : params.candidateId;
    if (addressed && !deps.store.candidate({ tenantId: auth.user.tenantId }, addressed)) throw new ApiError(404, 'not_found');
    const body = req.method === 'POST' ? await readBody(req, match.maxBody) : {};
    await match.handler({
      deps, user: auth.user, csrf: auth.csrf,
      ctx: { tenantId: auth.user.tenantId },
      params, body, send,
      sendRaw: (status, headers, buf) => { res.writeHead(status, headers); res.end(buf); },
      header: (name: string) => { const v = req.headers[name.toLowerCase()]; return Array.isArray(v) ? v[0] : v; },
      query: (k: string) => url.searchParams.get(k),
    });
  } catch (e) {
    if (e instanceof ApiError) send(e.status, { error: e.code });
    else if (e instanceof StageError) send(e.code.endsWith('not_found') ? 404 : 409, { error: e.code });
    else if (e instanceof HiringError) send(e.code === 'not_found' ? 404 : e.code === 'not_approver' ? 403 : 409, { error: e.code });
    else if (e instanceof OfferError) send(e.code.endsWith('not_found') ? 404 : e.code === 'not_approver' ? 403 : 409, { error: e.code });
    else if (e instanceof CommunicationError) send(e.code === 'not_found' || e.code === 'candidate_not_found' ? 404 : 409, { error: e.code });
    else if (e instanceof SchedulingError) send(e.code.endsWith('not_found') ? 404 : e.code.startsWith('invalid_') ? 400 : 409, { error: e.code });
    else if (e instanceof AssessmentError) send(e.code === 'not_found' || e.code === 'candidate_not_found' ? 404 : e.code.endsWith('_required') ? 400 : 409, { error: e.code });
    else if (e instanceof FlowError) send(e.code === 'active_session_exists' ? 409 : 409, { error: e.code });
    else if (e instanceof QuestionError || e instanceof AnswerError || e instanceof SignalError || e instanceof ReelError) {
      const code = e.code;
      const status = /not_found|no_matched_answers/.test(code) ? 404
        : /invalid|_empty|_required|_too_large|_failed|question_not_found/.test(code) ? 400 : 409;
      send(status, { error: code });
    }
    else if (e instanceof MediaError) send(e.code === 'media_not_found' ? 404 : 400, { error: e.code });
    else if (e instanceof Error && e.message.startsWith('module_not_entitled')) send(402, { error: e.message });
    else {
      send(500, { error: 'internal' });
      console.error('api error', url.pathname, e);
    }
  }
  return true;
}
