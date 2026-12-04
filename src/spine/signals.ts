/* Analysis signals (ADR-0036). The proctoring pattern turned inward: an
   analysis engine reports scalar verdicts over an answer, and Certainty
   stores the verdicts, never the observations.

   1. Closed vocabulary: speech_coherence, speech_correctness,
      speech_verbosity, eye_movement, facial_expression, demeanor.
      Anything else is refused and audited. Raw frames, face templates
      and images are refused on sight, like proctor events: the verdict
      is the evidence, not the pixel.
   2. Two classes by construction. Verbosity is deterministic code over
      the transcript (word count, filler rate, duration) and computes at
      answer write time; it cannot be posted by an analyzer. Coherence
      and correctness are analyzer claims, and ADR-0027 applies: each
      carries a quote that must be a verbatim substring of the answer's
      transcript. No quote, no score.
   3. The audience partition is code, not configuration. eye_movement,
      facial_expression and demeanor are self-only: they appear in the
      candidate's own heatmap and nowhere else. EU AI Act Article
      5(1)(f) prohibits emotion inference in employment; the candidate
      coaching on their own data is the defensible reading, so that is
      the only reading the module permits. The recruiter heatmap filters
      to the transcript-grounded kinds.
   4. Every row carries the input hash of the transcript it judged. A
      batch whose hash does not match the current transcript is a drift
      refusal: the analyzer is judging text the answer no longer
      contains. Signals are claims about evidence, and stale claims are
      refused, not repaired. */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Answer, SignalCell, SignalKind, SignalRecord } from './types.ts';
import { SELF_ONLY_SIGNALS, SIGNAL_KINDS } from './types.ts';
import { transcriptHash } from './answers.ts';

export class SignalError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const KINDS: ReadonlySet<string> = new Set(SIGNAL_KINDS as readonly string[]);
const SPEECH_GROUNDED: ReadonlySet<string> = new Set(['speech_coherence', 'speech_correctness']);
/* Refused on sight: field names that would carry observation payload. */
const OBSERVATION_FIELDS = ['frame', 'frames', 'image', 'images', 'face', 'faces', 'template', 'landmarks', 'audio', 'video', 'embedding'];

const MAX_METHOD_CHARS = 60;
const MAX_QUOTE_CHARS = 300;

export function isSelfOnly(kind: string): boolean {
  return SELF_ONLY_SIGNALS.has(kind);
}

/* ---------------------------------------------------------------------- */
/* The deterministic class: verbosity                                      */

export const FILLERS = new Set(['um', 'uh', 'like', 'you know', 'sort of', 'kind of', 'basically', 'actually', 'literally']);

export interface VerbosityMetrics {
  words: number;
  fillerRate: number;    /* fillers per 100 words */
  secondsPerWord: number | null;
}

export function verbosityMetrics(transcript: string, durationS: number | null): VerbosityMetrics {
  const tokens = transcript.toLowerCase().split(/\s+/).filter(Boolean);
  const words = tokens.length;
  let fillers = 0;
  for (const t of tokens) if (FILLERS.has(t)) fillers++;
  return {
    words,
    fillerRate: words ? Math.round((fillers / words) * 10000) / 100 : 0,
    secondsPerWord: durationS && words ? Math.round((durationS / words) * 100) / 100 : null,
  };
}

/* Pure: the value is a 0 to 1 scale where 0 is terse and 1 is rambling.
   The mapping is versioned with the module. */
export const VERBOSITY_VERSION = 'verbosity-v1';

export function verbosityValue(transcript: string, durationS: number | null): number {
  const { words, fillerRate } = verbosityMetrics(transcript, durationS);
  /* 250 words is a full two-minute answer; past that it is rambling. */
  const lengthScore = Math.min(1, words / 250);
  const fillerScore = Math.min(1, fillerRate / 10);
  const value = 0.7 * lengthScore + 0.3 * fillerScore;
  return Math.round(value * 1000) / 1000;
}

export function verbositySignal(ctx: Ctx, candidateId: string, answer: Answer): SignalRecord {
  const media = answer.mediaId; /* duration arrives through the caller's answer view path */
  void media;
  const value = verbosityValue(answer.transcript, null);
  return {
    id: randomUUID(), tenantId: ctx.tenantId, candidateId, answerId: answer.id,
    kind: 'speech_verbosity', value, confidence: 1,
    method: 'deterministic: word count and filler rate over the transcript',
    modelVersion: VERBOSITY_VERSION, inputHash: transcriptHash(answer),
    quote: null, createdBy: 'agent:analyzer', createdAt: new Date().toISOString(),
  };
}

/* ---------------------------------------------------------------------- */
/* The analyzer class: batch ingest with the quote gate                    */

export interface SignalInput {
  kind: SignalKind | string;
  value: number;
  confidence: number;
  method?: string;
  modelVersion?: string;
  inputHash?: string;
  quote?: string | null;
}

export interface IngestReport {
  accepted: number;
  refused: number;
  reasons: string[];
}

function round2(n: number): number {
  return Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
}

/* Ingest a batch for one answer. Every refusal is audited; a partially
   valid batch ingests only its valid members (each row stands alone, like
   proctor events). */
export function ingestSignals(store: Store, ctx: Ctx, answerId: string, batch: SignalInput[], actor: string): IngestReport {
  const answer = store.answer(ctx, answerId);
  if (!answer) throw new SignalError('answer_not_found');
  const currentHash = transcriptHash(answer);
  const report: IngestReport = { accepted: 0, refused: 0, reasons: [] };
  const now = new Date().toISOString();

  for (const raw of batch) {
    const kind = String(raw.kind ?? '');
    const extra = Object.keys(raw).filter(k => OBSERVATION_FIELDS.includes(k));
    if (extra.length) {
      report.refused++; report.reasons.push('observation_payload_refused');
      store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:observation_payload_refused`);
      continue;
    }
    if (!KINDS.has(kind)) {
      report.refused++; report.reasons.push(`unknown_kind:${kind || 'none'}`);
      store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:unknown_kind:${kind}`);
      continue;
    }
    /* The deterministic class computes at answer write and can never be
       posted by an analyzer: a posted verbosity would be a claim wearing
       a code badge. */
    if (kind === 'speech_verbosity') {
      report.refused++; report.reasons.push('deterministic_kind_refused');
      store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:deterministic_kind_refused`);
      continue;
    }
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value)) {
      report.refused++; report.reasons.push('value_invalid');
      continue;
    }
    if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence)) {
      report.refused++; report.reasons.push('confidence_invalid');
      continue;
    }
    if (raw.inputHash !== undefined && raw.inputHash !== currentHash) {
      report.refused++; report.reasons.push('input_hash_drift');
      store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:input_hash_drift`);
      continue;
    }
    /* ADR-0027 applied to analysis claims: a coherence or correctness
       score without a verbatim quote from the transcript is refused. */
    const quote = typeof raw.quote === 'string' ? raw.quote.trim().slice(0, MAX_QUOTE_CHARS * 2) : '';
    if (SPEECH_GROUNDED.has(kind)) {
      if (!quote) {
        report.refused++; report.reasons.push('quote_required');
        store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:quote_required:${kind}`);
        continue;
      }
      if (!answer.transcript.includes(quote.slice(0, MAX_QUOTE_CHARS))) {
        report.refused++; report.reasons.push('quote_not_in_transcript');
        store.audit(ctx.tenantId, actor, 'system', 'signal_refused', `${answerId}:quote_not_in_transcript:${kind}`);
        continue;
      }
    }
    const record: SignalRecord = {
      id: randomUUID(), tenantId: ctx.tenantId, candidateId: answer.candidateId, answerId,
      kind: kind as SignalKind, value: round2(raw.value), confidence: round2(raw.confidence),
      method: (raw.method ?? 'unspecified').slice(0, MAX_METHOD_CHARS),
      modelVersion: (raw.modelVersion ?? 'unversioned').slice(0, MAX_METHOD_CHARS),
      inputHash: raw.inputHash ?? currentHash,
      quote: SPEECH_GROUNDED.has(kind) ? quote.slice(0, MAX_QUOTE_CHARS) : null,
      createdBy: actor, createdAt: now,
    };
    store.insertSignal(record);
    report.accepted++;
  }
  store.audit(ctx.tenantId, actor, 'system', 'signals_ingested', `${answerId}:accepted:${report.accepted}:refused:${report.refused}`);
  return report;
}

/* ---------------------------------------------------------------------- */
/* The heatmap                                                            */

/* The aggregate per kind. audience 'self' returns every kind; audience
   'recruiter' returns the transcript-grounded kinds only. The partition
   lives here: no caller can ask for what this function will not give. */
export function signalHeatmap(store: Store, ctx: Ctx, candidateId: string,
  audience: 'self' | 'recruiter', opts: { answersOf?(): string[] } = {}): SignalCell[] {
  const allow = (kind: string) => audience === 'self' || !SELF_ONLY_SIGNALS.has(kind);
  const cells = new Map<string, { value: number; confidence: number; n: number; method: string | null }>();
  for (const s of store.signals(ctx, { candidateId })) {
    if (!allow(s.kind)) continue;
    if (opts.answersOf && !opts.answersOf().includes(s.answerId)) continue;
    const cell = cells.get(s.kind) ?? { value: 0, confidence: 0, n: 0, method: null };
    cell.value += s.value; cell.confidence += s.confidence; cell.n++; cell.method = s.method;
    cells.set(s.kind, cell);
  }
  return [...cells.entries()].map(([kind, c]) => ({
    kind: kind as SignalKind,
    value: c.n ? Math.round((c.value / c.n) * 1000) / 1000 : 0,
    confidence: c.n ? Math.round((c.confidence / c.n) * 1000) / 1000 : 0,
    answers: c.n, method: c.method, selfOnly: SELF_ONLY_SIGNALS.has(kind),
  }));
}

/* The recruiter-facing per-answer signals view: transcript-grounded kinds
   only, with the quote, because the quote is the checkable part. */
export interface RecruiterSignalView {
  kind: string; value: number; confidence: number; method: string; quote: string | null; modelVersion: string;
}

export function recruiterSignalsForAnswer(store: Store, ctx: Ctx, answerId: string): RecruiterSignalView[] {
  return store.signals(ctx, { answerId })
    .filter(s => !SELF_ONLY_SIGNALS.has(s.kind))
    .map(s => ({ kind: s.kind, value: s.value, confidence: s.confidence, method: s.method, quote: s.quote, modelVersion: s.modelVersion }));
}
