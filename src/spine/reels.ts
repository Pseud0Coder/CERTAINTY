/* Matching, ranking and the compiler (ADR-0037). The recruiter loop:
   upload a pool, find the candidates whose published answers best match
   it, rank them, compile the matching segments into a reel with
   provenance burned in, or request fresh answers on the pool.

   Five rules carry the design:
   1. Matching is question-to-question. A pool item's canonical text is
      compared with the canonical text of the questions the candidate
      has published answers for. The answer text never influences the
      match: a polished answer cannot buy a better match than an
      honest one.
   2. Only published answers of verified capture enter matching, and
      freshness applies: full weight for 6 months, decay to 12, out at
      12. The ranking row states coverage, quality, freshness and the
      embedder version: the ranking always says what fed it.
   3. The reel is a manifest with provenance burned into every entry:
      question, answer id, media hash, recording date, similarity and
      the proctor verdict at compile time. A reel can never be mistaken
      for a live interview. It is written as a compiled_profile artifact
      and delivered through the ATS webhook as a notification.
   4. Clearing for round 2 stays the human stage advance. The request
      flow lands as a candidate task on the existing candidate surface.
   5. Nothing here reads self-only signals: the compiler never touches
      what the recruiter must not see (ADR-0036's partition). */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Answer, Artifact, CandidateMatch, Question, QuestionPool, ReelEntry } from './types.ts';
import type { Embedder } from './similarity.ts';
import { embed, cosine, EMBEDDER_VERSION } from './similarity.ts';
import { freshnessFactor, monthsAgo } from './answers.ts';
import { proctorSummary } from './proctoring.ts';

export class ReelError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

export const MATCH_THRESHOLD = 0.55;

/* The default deterministic embedder wrapped as the interface. */
export const hashBowEmbedder: Embedder = { version: EMBEDDER_VERSION, embed };

/* ---------------------------------------------------------------------- */
/* Matching and ranking                                                    */

interface AnswerWithQuestion { answer: Answer; question: Question }

/* The published, in-freshness answers of one candidate, newest per
   question (retakes replace, like chunk blocks). */
function publishedAnswers(store: Store, ctx: Ctx, candidateId: string): AnswerWithQuestion[] {
  const byQuestion = new Map<string, Answer>();
  for (const a of store.answers(ctx, { candidateId })) {
    if (a.visibility !== 'role_published' || a.mode !== 'verified') continue;
    const prev = byQuestion.get(a.questionId);
    if (!prev || a.recordedAt > prev.recordedAt) byQuestion.set(a.questionId, a);
  }
  const out: AnswerWithQuestion[] = [];
  for (const [questionId, answer] of byQuestion) {
    const question = store.question(ctx, questionId);
    if (!question) continue;
    /* The 12 month cliff: past it, the answer never enters matching,
       though it stays in the candidate's private library. */
    if (freshnessFactor(answer.recordedAt) === 0) continue;
    out.push({ answer, question });
  }
  return out;
}

export function matchPoolForCandidate(store: Store, ctx: Ctx, poolId: string, candidateId: string,
  embedder: Embedder = hashBowEmbedder): CandidateMatch | null {
  const pool = store.pool(ctx, poolId);
  if (!pool) throw new ReelError('pool_not_found');
  if (pool.status !== 'active') throw new ReelError('pool_not_active');
  const candidate = store.candidate(ctx, candidateId);
  if (!candidate) throw new ReelError('candidate_not_found');

  const published = publishedAnswers(store, ctx, candidateId);
  const matched: CandidateMatch['matched'] = [];
  let freshnessSum = 0;
  pool.items.forEach((item, index) => {
    const itemQ = item.questionId ? store.question(ctx, item.questionId) : null;
    if (!itemQ) return;
    let best: { answer: Answer; similarity: number } | null = null;
    for (const { answer, question } of published) {
      const s = cosine(embedder.embed(itemQ.canonical), embedder.embed(question.canonical));
      if (s >= MATCH_THRESHOLD && (!best || s > best.similarity)) best = { answer, similarity: s };
    }
    if (best) {
      matched.push({ itemId: index, questionId: itemQ.id, answerId: best.answer.id, similarity: best.similarity });
      freshnessSum += freshnessFactor(best.answer.recordedAt);
    }
  });

  const coverage = pool.items.length ? matched.length / pool.items.length : 0;
  const meanSimilarity = matched.length
    ? matched.reduce((a, m) => a + m.similarity, 0) / matched.length : 0;
  const freshness = matched.length ? freshnessSum / matched.length : 0;
  const score = Math.round(coverage * meanSimilarity * freshness * 10000) / 10000;
  return {
    candidateId, candidateName: candidate.name,
    coverage: Math.round(coverage * 1000) / 1000,
    meanSimilarity: Math.round(meanSimilarity * 1000) / 1000,
    freshness: Math.round(freshness * 1000) / 1000,
    score, matched, embedder: embedder.version,
  };
}

/* Rank every candidate with at least one published answer. The result
   states what fed it; the embedder version travels with the rows. */
export function rankCandidates(store: Store, ctx: Ctx, poolId: string,
  embedder: Embedder = hashBowEmbedder): CandidateMatch[] {
  const seen = new Map<string, CandidateMatch | null>();
  /* answers() is tenant-scoped; candidates come from the tenant's spine. */
  for (const a of store.answers(ctx)) {
    if (!seen.has(a.candidateId)) seen.set(a.candidateId, null);
  }
  const rows: CandidateMatch[] = [];
  for (const candidateId of seen.keys()) {
    const row = matchPoolForCandidate(store, ctx, poolId, candidateId, embedder);
    if (row && row.matched.length > 0) rows.push(row);
  }
  return rows.sort((a, b) => b.score - a.score || b.coverage - a.coverage);
}

/* ---------------------------------------------------------------------- */
/* The compiler                                                            */

export interface CompileResult {
  artifactId: string;
  entries: ReelEntry[];
  poolId: string;
  candidateId: string;
}

export function compileProfile(store: Store, ctx: Ctx, poolId: string, candidateId: string,
  embedder: Embedder = hashBowEmbedder, actor = 'system'): CompileResult {
  const pool = store.pool(ctx, poolId);
  if (!pool) throw new ReelError('pool_not_found');
  if (pool.status !== 'active') throw new ReelError('pool_not_active');
  const candidate = store.candidate(ctx, candidateId);
  if (!candidate) throw new ReelError('candidate_not_found');

  const match = matchPoolForCandidate(store, ctx, poolId, candidateId, embedder);
  if (!match || match.matched.length === 0) throw new ReelError('no_matched_answers');

  const proctor = proctorSummary(store, ctx, candidateId);
  const entries: ReelEntry[] = [];
  for (const m of match.matched) {
    const answer = store.answer(ctx, m.answerId)!;
    const question = store.question(ctx, m.questionId)!;
    const media = answer.mediaId ? store.media(ctx, answer.mediaId) : null;
    entries.push({
      order: entries.length + 1,
      questionId: question.id, question: question.canonical,
      answerId: answer.id,
      transcript: answer.transcript.slice(0, 200),
      mediaSha256: media?.sha256 ?? null, durationS: media?.durationS ?? null,
      recordedAt: answer.recordedAt,
      monthsAgo: Math.floor(monthsAgo(answer.recordedAt)),
      similarity: m.similarity,
      proctorIdentity: proctor.identity?.status ?? null,
      proctorOpenAlerts: proctor.openAlerts,
    });
  }

  const now = new Date().toISOString();
  const artifact: Artifact = {
    id: randomUUID(), tenantId: ctx.tenantId, candidateId,
    kind: 'compiled_profile',
    title: `Answer reel: ${pool.name} (${entries.length} answers)`,
    quarantine: 'clean',
    fields: {
      poolId, candidateId, embedder: embedder.version, generatedAt: now,
      coverage: match.coverage, meanSimilarity: match.meanSimilarity,
      freshness: match.freshness, entries,
    },
    sanitizedText: null,
    content: manifestText(pool, candidate.name, entries),
    injectionAttempts: 0,
    createdBy: actor === 'system' ? 'agent:compiler' : actor, createdAt: now,
  };
  store.insertArtifact(artifact);
  store.audit(ctx.tenantId, actor, 'recruiter', 'profile_compiled', `${artifact.id}:${poolId}:${candidateId}`);
  return { artifactId: artifact.id, entries, poolId, candidateId };
}

/* The human-readable manifest: the playlist with its provenance, the form
   the recruiter actually reads. Every entry states it is a recording and
   how old it is. */
function manifestText(pool: QuestionPool, candidateName: string, entries: ReelEntry[]): string {
  const lines = entries.map(e =>
    `${e.order}. ${e.question} (recorded ${e.recordedAt.slice(0, 10)}, ${e.monthsAgo} month${e.monthsAgo === 1 ? '' : 's'} ago, similarity ${e.similarity}, media ${e.mediaSha256 ?? 'none'}, identity ${e.proctorIdentity ?? 'unproctored'})`);
  return [
    `Answer reel for ${candidateName}`,
    `Pool: ${pool.name}`,
    `Segments are pre-recorded answers, not a live interview.`,
    ...lines,
  ].join('\n');
}

/* The notification payload for the ATS webhook: counts and question list
   only. The evidence stays in Certainty behind its consent gates. */
export function compiledProfilePayload(store: Store, ctx: Ctx, compile: CompileResult): Record<string, unknown> {
  const candidate = store.candidate(ctx, compile.candidateId)!;
  const artifact = store.artifact(ctx, compile.artifactId)!;
  const fields = artifact.fields as { entries?: ReelEntry[]; poolId?: string; coverage?: number };
  return {
    candidate: {
      id: candidate.id, name: candidate.name, targetRole: candidate.targetRole,
      employer: candidate.employer, stage: candidate.stage,
    },
    reel: {
      poolId: fields.poolId, coverage: fields.coverage,
      count: fields.entries?.length ?? 0,
      questions: (fields.entries ?? []).map(e => e.question),
    },
    at: new Date().toISOString(),
  };
}

/* The compiled profile as a projection the recruiter reads. */
export function compiledProfileView(store: Store, ctx: Ctx, artifactId: string): Record<string, unknown> {
  const artifact = store.artifact(ctx, artifactId);
  if (!artifact || artifact.kind !== 'compiled_profile') throw new ReelError('profile_not_found');
  return {
    id: artifact.id, candidateId: artifact.candidateId, title: artifact.title,
    generatedAt: (artifact.fields as { generatedAt?: string }).generatedAt,
    content: artifact.content,
    entries: (artifact.fields as { entries?: ReelEntry[] }).entries,
  };
}

/* ---------------------------------------------------------------------- */
/* The request flow                                                        */

/* The recruiter asks a candidate to answer the pool, all or selected
   questions. The request lands as a candidate task on the existing
   candidate-facing surface and is audited. Clearing for round 2 is the
   existing human stage advance; this is the other branch of the decision. */
export function requestPoolAnswers(store: Store, ctx: Ctx, poolId: string, candidateId: string,
  questionIds: string[] | 'all', actor: string): { taskId: string } {
  const pool = store.pool(ctx, poolId);
  if (!pool) throw new ReelError('pool_not_found');
  if (pool.status !== 'active') throw new ReelError('pool_not_active');
  const candidate = store.candidate(ctx, candidateId);
  if (!candidate) throw new ReelError('candidate_not_found');

  const wanted = questionIds === 'all'
    ? pool.items.map(i => i.questionId).filter((x): x is string => !!x)
    : questionIds.filter(id => pool.items.some(i => i.questionId === id));
  if (wanted.length === 0) throw new ReelError('questions_invalid');

  const questions = wanted.map(id => store.question(ctx, id)?.canonical).filter(Boolean) as string[];
  const task = {
    id: randomUUID(), tenantId: ctx.tenantId, candidateId,
    type: 'task' as const, done: false, source: 'recruiter' as const,
    title: `Record video answers for ${pool.name}`,
    body: `A recruiter has requested fresh video answers for ${wanted.length} question${wanted.length === 1 ? '' : 's'} from the pool ${pool.name}. Recording happens in your own time, one question at a time, and each answer is published only if you choose to publish it.\n\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`,
    flagId: null, createdAt: new Date().toISOString(),
  };
  store.insertTask(task);
  store.audit(ctx.tenantId, actor, 'recruiter', 'pool_answers_requested', `${pool.id}:${candidateId}:${wanted.length}`);
  return { taskId: task.id };
}
