/* Semantic chunking (ADR-0032). The continuous verified transcript is split
   into question-and-answer blocks so evidence has an address: a flag can
   quote block 4 between 03:12 and 04:40 instead of "somewhere in the
   interview".

   Three rules carry the design:
   1. Deterministic by construction. Chunking is code, not a model: a block
      opens at an interviewer turn and absorbs the candidate turns that
      follow, up to the next interviewer turn. Identical transcripts always
      yield identical blocks, so a quoted block is reproducible in an
      audit (the ADR-0027 measurement rule applied to evidence).
   2. Capture discipline applies to derived data. Only a verified,
      completed session with an active, unwithdrawn consent record is
      chunked; practice mode is never chunked. Each block carries the
      sessionId and consentId it was captured under.
   3. One block per artifact (the handoff-block pattern): every block is
      independently quotable, revocable and retention-managed. Re-writing
      replaces the session's blocks, so blocks can never drift from the
      transcript. Answer text passes the sanitizer (L1) on the way in:
      a block is data, never instructions. */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Artifact, InterviewSession, QaChunk, TranscriptTurn } from './types.ts';
import { sanitize } from './quarantine.ts';

export class ChunkingError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const MAX_CHUNKS = 40;
const MAX_QUESTION_CHARS = 400;
const MAX_ANSWER_CHARS = 800;

export interface QaBlock {
  index: number;
  question: string;
  answer: string;
  from: string;
  to: string;
  injectionAttempts: number;
}

const INTERVIEWER = /^interviewer$/i;

/* Pure and deterministic: same turns in, same blocks out. */
export function chunkTranscript(transcript: TranscriptTurn[]): QaBlock[] {
  const blocks: QaBlock[] = [];
  let open: { question: string; from: string; answers: string[]; to: string; attempts: number } | null = null;

  const close = () => {
    if (!open) return;
    const { clean } = sanitize(open.answers.join(' ').slice(0, MAX_ANSWER_CHARS * 2));
    blocks.push({
      index: blocks.length,
      question: open.question.slice(0, MAX_QUESTION_CHARS),
      answer: clean.slice(0, MAX_ANSWER_CHARS).replace(/\s+/g, ' ').trim(),
      from: open.from, to: open.to,
      /* Attempt counting is turn-level: the sanitizer drops an injected
         line wholesale, so the count must be taken from the turn passes,
         not from the joined (already scrubbed) text. */
      injectionAttempts: open.attempts,
    });
    open = null;
  };

  for (const turn of transcript) {
    if (INTERVIEWER.test(turn.who)) {
      close();
      const { clean, hits } = sanitize(turn.text.slice(0, MAX_QUESTION_CHARS * 2));
      open = {
        question: clean.slice(0, MAX_QUESTION_CHARS).replace(/\s+/g, ' ').trim(),
        from: turn.t, answers: [], to: turn.t,
        attempts: hits.filter(h => h.attempt).length,
      };
    } else if (open) {
      const { clean, hits } = sanitize(turn.text.slice(0, MAX_ANSWER_CHARS * 2));
      open.answers.push(clean.slice(0, MAX_ANSWER_CHARS));
      open.attempts += hits.filter(h => h.attempt).length;
      open.to = turn.t;
    }
    /* A candidate turn before any question is preamble, not evidence:
       it has no question to bind to and is dropped. */
  }
  close();
  return blocks.slice(0, MAX_CHUNKS);
}

/* The capture gate: verified, complete, consented. */
function chunkableSession(store: Store, ctx: Ctx, sessionId: string): InterviewSession {
  const session = store.session(ctx, sessionId);
  if (!session) throw new ChunkingError('session_not_found');
  if (session.mode !== 'verified') throw new ChunkingError('not_verified');
  if (session.status !== 'complete') throw new ChunkingError('session_not_complete');
  const consent = session.consentId ? store.consent(ctx, session.consentId) : null;
  if (!consent || consent.candidateId !== session.candidateId || !consent.grantedAt || consent.withdrawnAt) {
    throw new ChunkingError('consent_required');
  }
  return session;
}

export interface ChunkWriteResult { sessionId: string; consentId: string; blocks: number }

/* Writes the session's blocks as qa_chunk artifacts. Idempotent: the
   session's previous blocks are removed first, so blocks never drift from
   the transcript. Audited once per write (L6). */
export function writeChunkArtifacts(store: Store, ctx: Ctx, sessionId: string, actor: string): ChunkWriteResult {
  const session = chunkableSession(store, ctx, sessionId);
  const blocks = chunkTranscript(session.transcript);
  const consentId = session.consentId!;

  for (const art of store.artifacts(ctx, session.candidateId, 'qa_chunk')) {
    if ((art.fields as { sessionId?: string }).sessionId === sessionId) store.deleteArtifact(ctx, art.id);
  }
  const now = new Date().toISOString();
  for (const block of blocks) {
    const artifact: Artifact = {
      id: randomUUID(), tenantId: ctx.tenantId, candidateId: session.candidateId, kind: 'qa_chunk',
      title: `Q&A block ${block.index + 1} (${block.from} to ${block.to})`,
      quarantine: block.injectionAttempts > 0 ? 'sanitized' : 'clean',
      fields: {
        sessionId, consentId, index: block.index, source: 'verified_transcript',
        question: block.question, answer: block.answer, from: block.from, to: block.to,
        injectionAttempts: block.injectionAttempts, writtenAt: now,
      },
      sanitizedText: `Q: ${block.question}\nA: ${block.answer}`,
      content: null, injectionAttempts: block.injectionAttempts,
      createdBy: 'agent:chunker', createdAt: now,
    };
    store.insertArtifact(artifact);
  }
  store.audit(ctx.tenantId, actor, 'recruiter', 'qa_chunks_written', `${sessionId}:${blocks.length}`);
  return { sessionId, consentId, blocks: blocks.length };
}

/* The read path: blocks for one session, in order, with the artifact id
   so a flag can quote the exact block. */
export interface ChunkView extends QaChunk { artifactId: string; quarantine: string }

export function chunksForSession(store: Store, ctx: Ctx, sessionId: string): ChunkView[] {
  const session = store.session(ctx, sessionId);
  if (!session) throw new ChunkingError('session_not_found');
  const views: ChunkView[] = [];
  for (const a of store.artifacts(ctx, session.candidateId, 'qa_chunk')) {
    const f = a.fields as Record<string, unknown>;
    if (f.sessionId !== sessionId) continue;
    views.push({
      artifactId: a.id, quarantine: a.quarantine,
      sessionId: sessionId,
      consentId: typeof f.consentId === 'string' ? f.consentId : null,
      index: typeof f.index === 'number' ? f.index : 0,
      question: String(f.question ?? ''),
      answer: String(f.answer ?? ''),
      from: String(f.from ?? ''),
      to: String(f.to ?? ''),
    });
  }
  return views.sort((a, b) => a.index - b.index).slice(0, MAX_CHUNKS);
}
