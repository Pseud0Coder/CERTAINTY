/* Matching, ranking and the compiler (ADR-0037) verification harness:
   deterministic embedding behavior, question-to-question matching, the
   freshness decay and 12 month cliff, coverage ranking, the reel's
   provenance, and the request flow. Deterministic and offline. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/spine/db.ts';
import type { Ctx } from '../src/spine/db.ts';
import { seedDemo } from '../src/spine/seed.ts';
import { embed, cosine } from '../src/spine/similarity.ts';
import { submitPool, approvePool } from '../src/spine/questions.ts';
import { recordAnswer, setAnswerVisibility, revokeAnswer } from '../src/spine/answers.ts';
import { rankCandidates, matchPoolForCandidate, compileProfile, compiledProfileView, compiledProfilePayload, requestPoolAnswers, ReelError } from '../src/spine/reels.ts';

function setup() {
  const store = new Store(':memory:');
  const ids = seedDemo(store);
  const ctx: Ctx = { tenantId: ids.tenantId };
  return { store, ids, ctx };
}

/* ---------- the embedder ---------- */

test('the default embedder is deterministic and orders similarity sensibly', () => {
  const cap = 'Explain the CAP theorem and its trade-offs.';
  assert.equal(cosine(embed(cap), embed(cap)), 1);
  const near = cosine(embed(cap), embed('What is the CAP theorem?'));
  const far = cosine(embed(cap), embed('Describe your Kubernetes rollout strategy'));
  assert.ok(near > 0.8, `near got ${near}`);
  assert.equal(far, 0);
  assert.equal(embed('Explain the CAP theorem.').length, 512);
  /* Identical text, identical vector: reproducible matches. */
  assert.deepEqual(embed(cap), embed(cap));
});

/* ---------- matching and ranking ---------- */

test('the seeded pool ranks Nadia at 3 of 4 coverage, fresh, similarity 1', () => {
  const { store, ids, ctx } = setup();
  const ranking = rankCandidates(store, ctx, ids.poolId);
  assert.equal(ranking.length, 1);
  const row = ranking[0]!;
  assert.equal(row.candidateId, ids.candidateId);
  assert.equal(row.coverage, 0.75);
  assert.equal(row.meanSimilarity, 1);
  assert.equal(row.freshness, 1);
  assert.equal(row.score, 0.75);
  assert.equal(row.embedder, 'hash-bow-v1');
  assert.equal(row.matched.length, 3);
  /* The ranking states what fed it. */
  assert.ok(['coverage', 'meanSimilarity', 'freshness', 'embedder'].every(k => k in row));
});

test('a private answer never matches until the candidate publishes it', () => {
  const { store, ids, ctx } = setup();
  const pool = approvePool(store, ctx, submitPool(store, ctx, {
    name: 'ACID screen',
    questions: ['What is ACID compliance in databases?'],
  }, 'T. Rec').id, 'T. Rec');
  /* Nadia's ACID answer exists in the seed but is private. */
  const before = matchPoolForCandidate(store, ctx, pool.id, ids.candidateId)!;
  assert.equal(before.matched.length, 0);
  setAnswerVisibility(store, ctx, ids.privateAnswerId, 'role_published', 'Nadia Rowe');
  const after = matchPoolForCandidate(store, ctx, pool.id, ids.candidateId)!;
  assert.equal(after.matched.length, 1);
  assert.equal(after.coverage, 1);
});

test('the 12 month cliff drops old answers from matching entirely', () => {
  const { store, ids, ctx } = setup();
  const stale = recordAnswer(store, ctx, ids.candidateId, {
    questionId: ids.capQuestionId,
    transcript: 'CAP is a trade-off you make per workload.',
    durationS: 30,
    recordedAt: new Date(Date.now() - 13 * 30.44 * 86400_000).toISOString(),
  }, 'Nadia Rowe');
  setAnswerVisibility(store, ctx, stale.answer.id, 'role_published', 'Nadia Rowe');
  const row = matchPoolForCandidate(store, ctx, ids.poolId, ids.candidateId)!;
  /* The stale CAP retake never displaces the fresh seeded answer. */
  assert.ok(!row.matched.some(m => m.answerId === stale.answer.id));
  assert.equal(row.matched.length, 3);
});

test('an 8 month answer decays: the freshness factor drags the score', () => {
  const { store, ids, ctx } = setup();
  /* A pool with one question answered only by an 8-month-old recording. */
  const pool = approvePool(store, ctx, submitPool(store, ctx, {
    name: 'ACID decay',
    questions: ['What is ACID compliance in databases?'],
  }, 'T. Rec').id, 'T. Rec');
  const old = recordAnswer(store, ctx, ids.candidateId, {
    questionId: store.questionBank(ctx).find(q => q.canonical.startsWith('What is ACID'))!.id,
    transcript: 'ACID is atomicity, consistency, isolation and durability.',
    durationS: 30,
    recordedAt: new Date(Date.now() - 8 * 30.44 * 86400_000).toISOString(),
  }, 'Nadia Rowe');
  setAnswerVisibility(store, ctx, old.answer.id, 'role_published', 'Nadia Rowe');
  const row = matchPoolForCandidate(store, ctx, pool.id, ids.candidateId)!;
  assert.equal(row.coverage, 1);
  assert.equal(row.meanSimilarity, 1);
  assert.ok(Math.abs(row.freshness - 0.667) < 0.01, `freshness got ${row.freshness}`);
  assert.ok(Math.abs(row.score - 0.667) < 0.01, `score got ${row.score}`);
  /* The fresh seeded pool (2 months old) carries no decay. */
  const fresh = matchPoolForCandidate(store, ctx, ids.poolId, ids.candidateId)!;
  assert.equal(fresh.freshness, 1);
});

test('matching is question-to-question: answer text never buys a better match', () => {
  const { store, ids, ctx } = setup();
  /* Same question as the pool's CAP item, wildly polished transcript. */
  const polished = recordAnswer(store, ctx, ids.candidateId, {
    questionId: ids.capQuestionId,
    transcript: 'eloquent masterpiece of storytelling about leadership and conflict resolution',
    durationS: 90,
  }, 'Nadia Rowe');
  setAnswerVisibility(store, ctx, polished.answer.id, 'role_published', 'Nadia Rowe');
  const row = matchPoolForCandidate(store, ctx, ids.poolId, ids.candidateId)!;
  const capMatch = row.matched.find(m => m.questionId === ids.capQuestionId)!;
  /* The newest answer wins the slot (retakes replace) but the similarity
     is the question similarity: 1, unaffected by the answer text. */
  assert.equal(capMatch.answerId, polished.answer.id);
  assert.equal(capMatch.similarity, 1);
});

/* ---------- the compiler ---------- */

test('compileProfile writes the reel with provenance burned into every entry', () => {
  const { store, ids, ctx } = setup();
  const compile = compileProfile(store, ctx, ids.poolId, ids.candidateId, undefined, 'T. Rec');
  assert.equal(compile.entries.length, 3);
  const first = compile.entries[0]!;
  assert.ok(first.question.length > 0);
  assert.ok(first.answerId.length > 0);
  assert.equal(first.similarity, 1);
  assert.equal(first.monthsAgo, 2);
  assert.ok(first.mediaSha256 && first.mediaSha256.length === 64);
  assert.equal(first.proctorIdentity, null, 'no proctor run in the seed: honest, not guessed');
  const view = compiledProfileView(store, ctx, compile.artifactId);
  assert.equal((view.entries as unknown[]).length, 3);
  assert.match(String(view.content), /Segments are pre-recorded answers, not a live interview/);
  assert.match(String(view.content), /recorded/);
  /* The artifact is the deliverable pattern: content is the manifest. */
  const artifact = store.artifact(ctx, compile.artifactId)!;
  assert.equal(artifact.kind, 'compiled_profile');
});

test('compiling for a candidate with no published matches fails closed', () => {
  const { store, ids, ctx } = setup();
  /* Owen never recorded answers. */
  const row = store.db.prepare("SELECT id FROM candidates WHERE name = 'Owen Castel'").get() as { id: string };
  assert.throws(() => compileProfile(store, ctx, ids.poolId, row.id, undefined, 'T. Rec'),
    (e: unknown) => e instanceof ReelError && e.code === 'no_matched_answers');
  assert.throws(() => compileProfile(store, ctx, randomUUID(), ids.candidateId),
    (e: unknown) => e instanceof ReelError && e.code === 'pool_not_found');
  assert.throws(() => compileProfile(store, ctx, ids.poolId, randomUUID()),
    (e: unknown) => e instanceof ReelError && e.code === 'candidate_not_found');
});

test('the ATS notification is a projection: counts and questions, no transcripts', () => {
  const { store, ids, ctx } = setup();
  const compile = compileProfile(store, ctx, ids.poolId, ids.candidateId);
  const payload = JSON.stringify(compiledProfilePayload(store, ctx, compile));
  const parsed = JSON.parse(payload) as { reel: { count: number; questions: string[] } };
  assert.equal(parsed.reel.count, 3);
  assert.equal(parsed.reel.questions.length, 3);
  assert.ok(!payload.includes('cannot give up consistency'), 'no transcript text in the notification');
  assert.ok(!payload.toLowerCase().includes('compensation'), 'no internal fields');
  assert.ok(!payload.includes('68,000'), 'comp figure cannot leak');
});

test('revoking an answer removes it from future compiles', () => {
  const { store, ids, ctx } = setup();
  revokeAnswer(store, ctx, ids.publishedAnswerId, 'Nadia Rowe');
  const row = matchPoolForCandidate(store, ctx, ids.poolId, ids.candidateId)!;
  assert.equal(row.matched.length, 2);
  const compile = compileProfile(store, ctx, ids.poolId, ids.candidateId);
  assert.ok(compile.entries.every(e => e.answerId !== ids.publishedAnswerId));
});

/* ---------- the request flow ---------- */

test('a pool request lands as a candidate task with the question list', () => {
  const { store, ids, ctx } = setup();
  const { taskId } = requestPoolAnswers(store, ctx, ids.poolId, ids.candidateId, 'all', 'T. Rec');
  const task = store.tasks(ctx, ids.candidateId).find(t => t.id === taskId)!;
  assert.equal(task.type, 'task');
  assert.equal(task.source, 'recruiter');
  assert.match(task.title, /Record video answers for Core engineering screen/);
  assert.match(task.body, /Explain the CAP theorem and its trade-offs\./);
  /* Selected questions only. */
  const selected = requestPoolAnswers(store, ctx, ids.poolId, ids.candidateId, [ids.capQuestionId], 'T. Rec');
  const task2 = store.tasks(ctx, ids.candidateId).find(t => t.id === selected.taskId)!;
  assert.match(task2.body, /requested fresh video answers for 1 question/);
  assert.match(task2.body, /\n\n1\. Explain the CAP theorem and its trade-offs\.$/);
  assert.throws(() => requestPoolAnswers(store, ctx, ids.poolId, ids.candidateId, [randomUUID()], 'T. Rec'),
    (e: unknown) => e instanceof ReelError && e.code === 'questions_invalid');
  assert.ok(store.auditList(ctx, 30).some(e => e.action === 'pool_answers_requested'));
});

test('matching refuses pools that are not active', () => {
  const { store, ids, ctx } = setup();
  const pending = submitPool(store, ctx, { name: 'Pending', questions: ['Explain the CAP theorem and its trade-offs.'] }, 'T. Rec');
  assert.throws(() => matchPoolForCandidate(store, ctx, pending.id, ids.candidateId),
    (e: unknown) => e instanceof ReelError && e.code === 'pool_not_active');
});
