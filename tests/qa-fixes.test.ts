/* Regression tests for defects found in the MVP QA pass (docs/qa/defects.csv). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/spine/db.ts';
import type { Ctx } from '../src/spine/db.ts';
import { seedDemo } from '../src/spine/seed.ts';
import { advance, advanceApplication, park, StageError } from '../src/spine/stages.ts';
import { quarantine, structure } from '../src/spine/quarantine.ts';
import { recordAnswer, AnswerError } from '../src/spine/answers.ts';
import { FileBlobStore, tenantOfRef } from '../src/spine/blob.ts';
import { deliverToActiveIntegrations } from '../src/spine/ats.ts';

function setup() {
  const store = new Store(':memory:');
  const ids = seedDemo(store);
  return { store, ids, ctx: { tenantId: ids.tenantId } as Ctx };
}

/* DEF-001, DEF-002: a record that is not there is a typed not-found, not an opaque error. */
test('park and advance on an unknown or foreign record raise a typed not-found', () => {
  const { store, ids, ctx } = setup();
  const other = store.db.prepare('SELECT id, tenant_id FROM candidates WHERE tenant_id != ? LIMIT 1').get(ids.tenantId) as { id: string; tenant_id: string };
  for (const fn of [
    () => park(ctx, store, other.id, true, 'qa', 'recruiter'),
    () => advance(ctx, store, other.id, 'qa', 'recruiter'),
    () => advance(ctx, store, randomUUID(), 'qa', 'recruiter'),
    () => advanceApplication(ctx, store, randomUUID(), 'qa', 'recruiter'),
  ]) assert.throws(fn, (e: unknown) => e instanceof StageError && e.code.endsWith('not_found'));
  assert.equal((store.candidate({ tenantId: other.tenant_id }, other.id))!.parked, false, 'foreign candidate must be untouched');
});

/* DEF-003: a JD in the usual shape yields its requirements. */
test('a job description with a requirements heading yields must-haves', () => {
  const jd = `Senior Backend Engineer\n\nWhat we're looking for:\n- 5+ years building production Java services\n- Experience with Kafka for event-driven systems\n\nNice to have:\n- Experience with Kubernetes\n`;
  const fields = structure('jd', jd) as { mustHave: string[] };
  assert.equal(fields.mustHave.length, 2);
  assert.ok(fields.mustHave.some(l => /Kafka/.test(l)));
  assert.ok(!fields.mustHave.some(l => /Kubernetes/.test(l)), 'nice-to-have is not a must');
});
test('a line that says must-have counts wherever it sits', () => {
  const fields = structure('jd', 'Must-have: Terraform\nSome prose here.') as { mustHave: string[] };
  assert.deepEqual(fields.mustHave, ['Terraform']);
});

/* DEF-004: switching a module off stops ATS delivery. */
test('ATS delivery sends nothing when the module is off', async () => {
  const { store, ids, ctx } = setup();
  store.setEntitlement(ids.tenantId, 'ats', false);
  let calls = 0;
  const out = await deliverToActiveIntegrations(store, ctx, (async () => { calls++; return new Response('ok'); }) as typeof fetch, 'stage_advanced', { a: 1 }, { client: true } as never);
  assert.deepEqual(out, []);
  assert.equal(calls, 0);
});

/* DEF-005: answer length is capped at fifteen minutes. */
test('an answer longer than fifteen minutes is refused', () => {
  const { store, ids, ctx } = setup();
  assert.throws(() => recordAnswer(store, ctx, ids.candidateId, { questionId: ids.capQuestionId, transcript: 'CAP trade-off.', durationS: 901 }, 'Nadia Rowe'),
    (e: unknown) => e instanceof AnswerError && e.code === 'duration_invalid');
  assert.doesNotThrow(() => recordAnswer(store, ctx, ids.candidateId, { questionId: ids.capQuestionId, transcript: 'CAP trade-off.', durationS: 900 }, 'Nadia Rowe'));
});

/* DEF-006: recordings are stored, tenant-bound and swept when unreferenced. */
test('blob store keeps bytes under the tenant, rejects foreign refs and sweeps orphans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blob-'));
  const blobs = new FileBlobStore(dir);
  const tenant = randomUUID();
  const info = blobs.put(tenant, Buffer.from('hello video'), 'webm');
  assert.equal(tenantOfRef(info.ref), tenant);
  assert.equal(blobs.read(info.ref)?.toString(), 'hello video');
  assert.equal(blobs.stat(info.ref)?.bytes, 11);
  assert.equal(blobs.read('blob://../../etc/passwd'), null, 'path traversal refs are not references');
  assert.equal(blobs.read(`blob://${tenant}/${'0'.repeat(64)}.webm`), null);
  assert.equal(blobs.sweep(new Set([info.ref]), 0), 0, 'referenced blobs are kept');
  assert.equal(blobs.sweep(new Set(), 10 * 60 * 1000), 0, 'fresh uploads are inside the grace window');
  assert.equal(blobs.sweep(new Set(), 0), 1, 'orphans are removed');
  assert.equal(blobs.read(info.ref), null);
  assert.throws(() => blobs.put('not-a-tenant', Buffer.from('x'), 'webm'));
  assert.throws(() => blobs.put(tenant, Buffer.from('x'), 'exe'));
});

test('the seeded Ledgerline JD yields three clean, distinct requirements', () => {
  const { store, ids, ctx } = setup();
  const jd = store.artifacts(ctx, ids.candidateId, 'jd').at(-1)!;
  const musts = (jd.fields as { mustHave: string[] }).mustHave;
  assert.deepEqual(musts, ['Kubernetes production experience', 'REST API design at scale', 'SQL optimization for high-volume systems']);
});
