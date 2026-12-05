/* Answers (ADR-0035). The atomic unit of the library: one question, one
   media segment, one sanitized transcript, one consent record, private by
   default.

   Four rules carry the design:
   1. Consent before capture, per answer (L4). recordAnswer mints a fresh
      consent record whose scope names video answer recording and analysis;
      there is no batch consent that quietly covers a later recording.
   2. The transcript is sanitized at ingest (L1): an injected line inside
      an answer is stripped and counted, never stored verbatim.
   3. Private by default. An answer enters recruiter-facing matching only
      after the candidate publishes it; the sharing moment is the consent
      moment. Revocation (delete) cascades the media row.
   4. Freshness is computed at read time from recordedAt, never stored, so
      the label cannot drift from the capture date: full weight for 6
      months, linear decay to 12, out of matching at 12, in the private
      library forever. */

import { createHash, randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Answer, AnswerVisibility, Question } from './types.ts';
import { sanitize } from './quarantine.ts';
import { registerMedia, type MediaInput } from './media.ts';
import { verbositySignal } from './signals.ts';

export class AnswerError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const MAX_TRANSCRIPT_CHARS = 2000;
const MAX_ANSWER_SECONDS = 15 * 60;

export const ANSWER_CONSENT_SCOPE = 'video answer recording, sharing and behavioural analysis';
const ANSWER_RETENTION_POLICY = '6 months, or withdrawal of the answer';

/* ---------------------------------------------------------------------- */
/* Freshness                                                               */

export const FRESHNESS_FULL_MONTHS = 6;
export const FRESHNESS_CLIFF_MONTHS = 12;

export function monthsAgo(recordedAt: string, now = new Date()): number {
  const t = new Date(recordedAt).getTime();
  if (!Number.isFinite(t)) return FRESHNESS_CLIFF_MONTHS + 1;
  return Math.max(0, (now.getTime() - t) / (1000 * 60 * 60 * 24 * 30.44));
}

/* Full weight for 6 months, linear decay from 6 to 12, zero at and after
   12. A private answer older than the cliff stays in the library; it just
   never enters matching. */
export function freshnessFactor(recordedAt: string, now = new Date()): number {
  const m = monthsAgo(recordedAt, now);
  if (m <= FRESHNESS_FULL_MONTHS) return 1;
  if (m >= FRESHNESS_CLIFF_MONTHS) return 0;
  return Math.round((1 - (m - FRESHNESS_FULL_MONTHS) / (FRESHNESS_CLIFF_MONTHS - FRESHNESS_FULL_MONTHS)) * 1000) / 1000;
}

export function freshnessLabel(recordedAt: string, now = new Date()): string {
  const m = monthsAgo(recordedAt, now);
  if (m < 1) return 'recorded this month';
  return `recorded ${Math.floor(m)} month${Math.floor(m) === 1 ? '' : 's'} ago`;
}

/* ---------------------------------------------------------------------- */
/* The single-shape write                                                  */

export interface RecordAnswerInput {
  questionId: string;
  transcript: string;
  durationS: number;
  media?: MediaInput | null;
  /* Pool-session shape: the source session and its consent. */
  sessionId?: string | null;
  consentId?: string | null;
  /* Capture date for the freshness clock. Default now; the seeder is the
      only caller that backdates, and it says so. */
  recordedAt?: string;
}

export interface RecordAnswerResult {
  answer: Answer;
  consentId: string;
  mediaId: string | null;
  injectionAttempts: number;
}

export function recordAnswer(store: Store, ctx: Ctx, candidateId: string, input: RecordAnswerInput, actor: string): RecordAnswerResult {
  const question = store.question(ctx, input.questionId);
  if (!question) throw new AnswerError('question_not_found');
  if (!Number.isFinite(input.durationS) || input.durationS < 0 || input.durationS > MAX_ANSWER_SECONDS) throw new AnswerError('duration_invalid');
  const nowIso = new Date().toISOString();

  /* L4: a fresh consent per answer, or the pool session's own consent when
     the answer is clipped out of a consented session. */
  let consentId = input.consentId ?? null;
  if (!consentId) {
    const consent = {
      id: randomUUID(), tenantId: ctx.tenantId, candidateId,
      sessionId: input.sessionId ?? null, scope: ANSWER_CONSENT_SCOPE,
      grantedAt: nowIso, withdrawnAt: null,
      retentionPolicy: ANSWER_RETENTION_POLICY, createdAt: nowIso,
    };
    store.insertConsent(consent);
    consentId = consent.id;
  } else {
    const existing = store.consent(ctx, consentId);
    if (!existing || existing.candidateId !== candidateId || !existing.grantedAt || existing.withdrawnAt) {
      throw new AnswerError('consent_invalid');
    }
  }

  /* L1: the transcript is data, never instructions. */
  const { clean, hits } = sanitize(String(input.transcript ?? '').slice(0, MAX_TRANSCRIPT_CHARS * 2));
  const transcript = clean.slice(0, MAX_TRANSCRIPT_CHARS).replace(/\s+/g, ' ').trim();
  if (!transcript) throw new AnswerError('transcript_required');
  const injectionAttempts = hits.filter(h => h.attempt).length;

  let mediaId: string | null = null;
  if (input.media) {
    const m = registerMedia(store, ctx, candidateId, input.media, consentId);
    mediaId = m.id;
  }

  const answer: Answer = {
    id: randomUUID(), tenantId: ctx.tenantId, candidateId,
    questionId: question.id, shape: input.sessionId ? 'pool' : 'single',
    mediaId, transcript, sessionId: input.sessionId ?? null, consentId,
    mode: 'verified', visibility: 'private', injectionAttempts,
    recordedAt: input.recordedAt ?? nowIso, createdAt: nowIso,
  };
  store.insertAnswer(answer);

  /* The deterministic signal class computes at write time; the analyzer
     classes arrive through the ingest gate. */
  store.insertSignal(verbositySignal(ctx, candidateId, answer));
  store.audit(ctx.tenantId, actor, 'candidate', 'answer_recorded', `${answer.id}:${question.id}`);
  return { answer, consentId, mediaId, injectionAttempts };
}

/* ---------------------------------------------------------------------- */
/* Visibility and revocation                                               */

/* Publish: the sharing consent moment. Audited; nothing else changes:
   the answer was already evidence, it becomes visible. */
export function setAnswerVisibility(store: Store, ctx: Ctx, answerId: string,
  visibility: AnswerVisibility, actor: string): Answer {
  if (visibility !== 'private' && visibility !== 'role_published') throw new AnswerError('visibility_invalid');
  const answer = store.answer(ctx, answerId);
  if (!answer) throw new AnswerError('answer_not_found');
  store.updateAnswer(ctx, answerId, { visibility });
  store.audit(ctx.tenantId, actor, 'candidate', visibility === 'role_published' ? 'answer_published' : 'answer_unpublished', answerId);
  return { ...answer, visibility };
}

/* Revoke: the delete. Cascades the media row and the signals, so the
   revoked answer leaves nothing playable or analyzable behind. */
export function revokeAnswer(store: Store, ctx: Ctx, answerId: string, actor: string): void {
  const answer = store.answer(ctx, answerId);
  if (!answer) throw new AnswerError('answer_not_found');
  if (answer.mediaId) store.deleteMedia(ctx, answer.mediaId);
  store.deleteSignalsForAnswer(ctx, answerId);
  store.deleteAnswer(ctx, answerId);
  store.audit(ctx.tenantId, actor, 'candidate', 'answer_revoked', answerId);
}

/* ---------------------------------------------------------------------- */
/* Reads                                                                  */

export interface AnswerView {
  id: string;
  questionId: string;
  question: string;
  transcript: string;
  mediaSha256: string | null;
  hasMedia: boolean;
  durationS: number | null;
  visibility: AnswerVisibility;
  recordedAt: string;
  monthsAgo: number;
  freshnessLabel: string;
  injectionAttempts: number;
}

export function answerView(store: Store, ctx: Ctx, a: Answer, question: Question | null): AnswerView {
  const media = a.mediaId ? store.media(ctx, a.mediaId) : null;
  return {
    id: a.id, questionId: a.questionId, question: question?.canonical ?? '(question removed)',
    transcript: a.transcript,
    mediaSha256: media?.sha256 ?? null, hasMedia: !!media, durationS: media?.durationS ?? null,
    visibility: a.visibility, recordedAt: a.recordedAt,
    monthsAgo: Math.floor(monthsAgo(a.recordedAt)),
    freshnessLabel: freshnessLabel(a.recordedAt),
    injectionAttempts: a.injectionAttempts,
  };
}

export function answersForCandidate(store: Store, ctx: Ctx, candidateId: string): AnswerView[] {
  return store.answers(ctx, { candidateId })
    .map(a => answerView(store, ctx, a, store.question(ctx, a.questionId)));
}

/* The candidate browse with recorded state: every platform question with
   whether this candidate has an answer (and its freshness). */
export interface BankEntry {
  questionId: string;
  canonical: string;
  industry: string;
  domain: string;
  topic: string;
  difficulty: string;
  answered: boolean;
  answerId: string | null;
  freshnessLabel: string | null;
}

export function bankWithAnswerState(store: Store, ctx: Ctx, candidateId: string): BankEntry[] {
  const mine = new Map(store.answers(ctx, { candidateId }).map(a => [a.questionId, a]));
  return store.questionBank(ctx).map(q => {
    const a = mine.get(q.id) ?? null;
    return {
      questionId: q.id, canonical: q.canonical, industry: q.industry, domain: q.domain,
      topic: q.topic, difficulty: q.difficulty,
      answered: !!a, answerId: a?.id ?? null,
      freshnessLabel: a ? freshnessLabel(a.recordedAt) : null,
    };
  });
}

/* The sha256 of the transcript as it stands: the analyzer's input hash
   must match this or the analyzer is judging stale text. */
export function transcriptHash(answer: Answer): string {
  return createHash('sha256').update(answer.transcript).digest('hex');
}
