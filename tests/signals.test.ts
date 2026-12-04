/* Analysis signals (ADR-0036) verification harness: the closed vocabulary,
   quote grounding for coherence and correctness claims, input-hash drift
   refusal, observation payload refusal, the deterministic verbosity class,
   and the self-only audience partition enforced in code. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/spine/db.ts';
import type { Ctx } from '../src/spine/db.ts';
import { seedDemo } from '../src/spine/seed.ts';
import { ingestSignals, signalHeatmap, recruiterSignalsForAnswer, verbosityValue, verbosityMetrics, SignalError } from '../src/spine/signals.ts';
import { recordAnswer, transcriptHash } from '../src/spine/answers.ts';

function setup() {
  const store = new Store(':memory:');
  const ids = seedDemo(store);
  const ctx: Ctx = { tenantId: ids.tenantId };
  return { store, ids, ctx };
}

const CAP_TRANSCRIPT = 'The CAP theorem says a distributed store cannot give up consistency, availability and partition tolerance at the same time, so you pick the trade you can live with per workload.';

/* ---------- the deterministic class ---------- */

test('verbosity is pure math over the transcript', () => {
  assert.equal(verbosityValue('word '.repeat(250), null), 0.7);
  /* 10 words, all fillers: full filler score, negligible length score. */
  assert.equal(verbosityValue('um like um like um like um like um like', null), 0.328);
  assert.equal(verbosityValue('short answer', null) > 0, true);
  const m = verbosityMetrics('um um basically I like deployed it', null);
  assert.equal(m.words, 7);
  assert.equal(m.fillerRate, 57.14);
});

/* ---------- the analyzer class ---------- */

test('a grounded coherence claim is accepted with its quote', () => {
  const { store, ids, ctx } = setup();
  /* A fresh answer, so the row count is this ingest alone. */
  const r = recordAnswer(store, ctx, ids.candidateId, {
    questionId: ids.capQuestionId, transcript: CAP_TRANSCRIPT, durationS: 40,
  }, 'Nadia Rowe');
  const report = ingestSignals(store, ctx, r.answer.id, [{
    kind: 'speech_coherence', value: 0.9, confidence: 0.8, method: 'llm-judge',
    modelVersion: 'v1', quote: 'you pick the trade you can live with',
  }], 'agent:analyzer');
  assert.deepEqual(report.accepted, 1);
  const rows = store.signals(ctx, { answerId: r.answer.id }).filter(s => s.kind === 'speech_coherence');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.quote, 'you pick the trade you can live with');
  assert.ok(rows[0]!.inputHash.length === 64);
});

test('no quote, no score: ungrounded claims are refused and audited', () => {
  const { store, ids, ctx } = setup();
  const report = ingestSignals(store, ctx, ids.publishedAnswerId, [
    { kind: 'speech_coherence', value: 0.9, confidence: 0.8 },
    { kind: 'speech_correctness', value: 0.1, confidence: 0.9, quote: 'a phrase that appears nowhere in the transcript' },
  ], 'agent:analyzer');
  assert.equal(report.accepted, 0);
  assert.equal(report.refused, 2);
  assert.ok(report.reasons.includes('quote_required'));
  assert.ok(report.reasons.includes('quote_not_in_transcript'));
  assert.ok(store.auditList(ctx, 30).some(e => e.action === 'signal_refused' && e.target.includes('quote_required')));
});

test('the vocabulary is closed and the deterministic kind cannot be posted', () => {
  const { store, ids, ctx } = setup();
  const report = ingestSignals(store, ctx, ids.publishedAnswerId, [
    { kind: 'handshake_confidence', value: 0.5, confidence: 0.5 },
    { kind: 'speech_verbosity', value: 0.1, confidence: 1 },
    { kind: '', value: 0.5, confidence: 0.5 },
  ], 'agent:analyzer');
  assert.equal(report.accepted, 0);
  assert.equal(report.refused, 3);
  assert.ok(report.reasons.some(r => r.startsWith('unknown_kind:')));
  assert.ok(report.reasons.includes('deterministic_kind_refused'));
});

test('observation payloads are refused on sight', () => {
  const { store, ids, ctx } = setup();
  const report = ingestSignals(store, ctx, ids.publishedAnswerId, [
    { kind: 'facial_expression', value: 0.5, confidence: 0.5, frame: 'base64...' } as never,
    { kind: 'demeanor', value: 0.5, confidence: 0.5, face: { template: 'AAAA' } } as never,
  ], 'agent:analyzer');
  assert.equal(report.accepted, 0);
  assert.equal(report.refused, 2);
  assert.ok(report.reasons.filter(r => r === 'observation_payload_refused').length === 2);
});

test('an input hash that does not match the current transcript is drift', () => {
  const { store, ids, ctx } = setup();
  const stale = ingestSignals(store, ctx, ids.publishedAnswerId, [{
    kind: 'speech_coherence', value: 0.5, confidence: 0.5,
    quote: 'you pick the trade you can live with', inputHash: 'deadbeef'.padEnd(64, '0'),
  }], 'agent:analyzer');
  assert.equal(stale.refused, 1);
  assert.ok(stale.reasons.includes('input_hash_drift'));
  /* The current hash verifies. */
  const answer = store.answer(ctx, ids.publishedAnswerId)!;
  const fresh = ingestSignals(store, ctx, ids.publishedAnswerId, [{
    kind: 'speech_correctness', value: 0.7, confidence: 0.6,
    quote: 'partition tolerance at the same time', inputHash: transcriptHash(answer),
  }], 'agent:analyzer');
  assert.equal(fresh.accepted, 1);
  /* An unknown answer is a not-found, not a silent pass. */
  assert.throws(() => ingestSignals(store, ctx, 'no-such-answer', [], 'a'),
    (e: unknown) => e instanceof SignalError && e.code === 'answer_not_found');
});

/* ---------- the audience partition ---------- */

test('self-only kinds reach the self heatmap and never a recruiter surface', () => {
  const { store, ids, ctx } = setup();
  /* The seed wrote one coherence and one eye_movement on Nadia's answer. */
  const self = signalHeatmap(store, ctx, ids.candidateId, 'self');
  const recruiter = signalHeatmap(store, ctx, ids.candidateId, 'recruiter');
  const selfKinds = self.map(c => c.kind);
  const recruiterKinds = recruiter.map(c => c.kind);
  assert.ok(selfKinds.includes('eye_movement'));
  assert.ok(selfKinds.includes('speech_coherence'));
  assert.ok(selfKinds.includes('speech_verbosity'));
  assert.ok(!recruiterKinds.includes('eye_movement'));
  assert.ok(!recruiterKinds.includes('facial_expression'));
  assert.ok(!recruiterKinds.includes('demeanor'));
  assert.ok(recruiterKinds.includes('speech_coherence'));
  /* Cells are labeled machine signal side by their selfOnly flag. */
  assert.equal(self.find(c => c.kind === 'eye_movement')!.selfOnly, true);
  assert.equal(recruiter.find(c => c.kind === 'speech_verbosity')!.selfOnly, false);
});

test('recruiter per-answer signals carry the quote and exclude self-only kinds', () => {
  const { store, ids, ctx } = setup();
  ingestSignals(store, ctx, ids.publishedAnswerId, [{
    kind: 'speech_correctness', value: 0.8, confidence: 0.7, quote: 'partition tolerance at the same time',
  }], 'agent:analyzer');
  const rows = recruiterSignalsForAnswer(store, ctx, ids.publishedAnswerId);
  assert.ok(rows.every(r => r.kind.startsWith('speech_')));
  const correctness = rows.find(r => r.kind === 'speech_correctness')!;
  assert.equal(correctness.quote, 'partition tolerance at the same time');
  assert.ok(!rows.some(r => r.kind === 'eye_movement'));
});

test('a signal for a withdrawn-content answer reads through the module, still partitioned', () => {
  const { store, ids, ctx } = setup();
  const r = recordAnswer(store, ctx, ids.candidateId, {
    questionId: ids.capQuestionId, transcript: CAP_TRANSCRIPT, durationS: 30,
  }, 'Nadia Rowe');
  ingestSignals(store, ctx, r.answer.id, [
    { kind: 'demeanor', value: 0.5, confidence: 0.6 },
    { kind: 'speech_coherence', value: 0.7, confidence: 0.7, quote: 'you pick the trade you can live with' },
  ], 'agent:analyzer');
  const recruiter = signalHeatmap(store, ctx, ids.candidateId, 'recruiter');
  assert.ok(!recruiter.some(c => c.kind === 'demeanor'));
  const self = signalHeatmap(store, ctx, ids.candidateId, 'self');
  assert.ok(self.some(c => c.kind === 'demeanor'));
});
