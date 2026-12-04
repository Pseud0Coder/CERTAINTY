/* Question bank and pools (ADR-0034). The question is the primary key of
   the library: one canonical question text with a taxonomy, merged with
   its near-duplicates, owned by the platform bank or by one tenant.

   Three rules carry the design:
   1. Pool upload is ingestion, not publication. Raw recruiter text lands
      in a pending_review pool whose items carry the sanitized raw text
      and the best existing canonical match. No question is created and
      nothing goes live at submit time: the approve step is a human gate,
      exactly like flag actions and stage advances (A9).
   2. The taxonomy is deterministic code (classifyQuestion, versioned),
      so identical text always yields the same classification. An LLM
      pass that aligns phrasing to a candidate's domain slots behind the
      same gate later; the gate, not the aligner, is the decision.
   3. The platform bank is shared seed content: it is readable through
      the bank read by every tenant and writable by no request path. */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { Difficulty, Question, QuestionPool, PoolItem } from './types.ts';
import { sanitize } from './quarantine.ts';
import { cosine, embed } from './similarity.ts';

export class QuestionError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const MAX_POOL_ITEMS = 60;
const MAX_ITEM_CHARS = 400;
const MAX_NAME_CHARS = 80;
export const MERGE_THRESHOLD = 0.90;

/* ---------------------------------------------------------------------- */
/* Deterministic taxonomy classifier                                       */

interface Taxonomy { industry: string; domain: string; topic: string }

const TAXONOMY_RULES: Array<{ re: RegExp; tax: Taxonomy }> = [
  { re: /\b(kubernetes|docker|terraform|ci\/cd|pipeline|deployment|observability|prometheus|incident)\b/i, tax: { industry: 'software', domain: 'devops', topic: 'operations' } },
  { re: /\b(sql|database|index|query|normaliz|transaction|acid|cap theorem|replication)\b/i, tax: { industry: 'software', domain: 'data', topic: 'storage' } },
  { re: /\b(react|frontend|component|css|accessibility|render|api design|rest|concurrency|algorithm|data structure)\b/i, tax: { industry: 'software', domain: 'engineering', topic: 'fundamentals' } },
  { re: /\b(a\/b test|roadmap|retention|funnel|growth|prioriti|user research|kpi)\b/i, tax: { industry: 'software', domain: 'product', topic: 'growth' } },
  { re: /\b(ledger|reconciliation|compliance|forecast|variance|audit)\b/i, tax: { industry: 'finance', domain: 'accounting', topic: 'controls' } },
  { re: /\b(patient|clinical|care pathway|consent|medical record)\b/i, tax: { industry: 'healthcare', domain: 'clinical', topic: 'practice' } },
];

const DEFAULT_TAXONOMY: Taxonomy = { industry: 'general', domain: 'general', topic: 'general' };

/* Pure and deterministic: same text in, same taxonomy out. */
export function classifyQuestion(text: string): Taxonomy {
  for (const rule of TAXONOMY_RULES) {
    if (rule.re.test(text)) return rule.tax;
  }
  return DEFAULT_TAXONOMY;
}

export const CLASSIFIER_VERSION = 'keyword-v1';

/* ---------------------------------------------------------------------- */
/* Canonical text helpers                                                  */

/* The canonical form: sanitized, whitespace-normalized, capped. */
export function canonicalText(raw: string): { clean: string; injectionAttempts: number } {
  const { clean, hits } = sanitize(raw.slice(0, MAX_ITEM_CHARS * 2));
  return {
    clean: clean.slice(0, MAX_ITEM_CHARS).replace(/\s+/g, ' ').trim(),
    injectionAttempts: hits.filter(h => h.attempt).length,
  };
}

/* Best existing canonical for a raw text, above the merge threshold. */
export function bestMatch(text: string, bank: Question[]): { question: Question | null; similarity: number } {
  let best: Question | null = null;
  let score = 0;
  const v = embed(text);
  for (const q of bank) {
    const s = cosine(v, embed(q.canonical));
    if (s > score) { score = s; best = q; }
  }
  if (best && score >= MERGE_THRESHOLD) return { question: best, similarity: Math.round(score * 1000) / 1000 };
  return { question: null, similarity: score > 0 ? Math.round(score * 1000) / 1000 : 0 };
}

/* ---------------------------------------------------------------------- */
/* Platform seeding (the only writer of platform rows)                     */

export function seedPlatformQuestion(
  store: Store, canonical: string, tax: { industry: string; domain: string; topic: string }, difficulty: Difficulty,
): Question {
  const q: Question = {
    id: randomUUID(), tenantId: 'platform', origin: 'platform', canonical,
    industry: tax.industry, domain: tax.domain, topic: tax.topic, difficulty,
    aliases: [], createdBy: 'seed', createdAt: new Date().toISOString(),
  };
  store.insertQuestion(q);
  return q;
}

/* ---------------------------------------------------------------------- */
/* Pool ingest with the human gate                                        */

export interface PoolSubmission { name: string; description?: string; questions: string[]; requisitionId?: string | null }

/* Submit: normalize, deduplicate, propose canonical matches. Nothing goes
   live. Injection attempts inside pool text are counted per pool and the
   sanitized text is stored (L1): a pool is data, never instructions. */
export function submitPool(store: Store, ctx: Ctx, input: PoolSubmission, actor: string): QuestionPool {
  const name = (input.name ?? '').trim();
  if (!name || name.length > MAX_NAME_CHARS) throw new QuestionError('name_invalid');
  const raws = (input.questions ?? []).map(q => String(q).trim()).filter(Boolean);
  if (raws.length === 0) throw new QuestionError('pool_empty');
  if (raws.length > MAX_POOL_ITEMS) throw new QuestionError('pool_too_large');

  const bank = store.questionBank(ctx);
  const seen = new Set<string>();
  const items: PoolItem[] = [];
  let injectionAttempts = 0;
  for (const raw of raws) {
    const { clean, injectionAttempts: att } = canonicalText(raw);
    injectionAttempts += att;
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;   /* exact duplicates collapse */
    seen.add(key);
    const { question, similarity } = bestMatch(clean, bank);
    items.push({ raw: clean, questionId: question?.id ?? null, similarity: question ? similarity : null });
  }
  if (items.length === 0) throw new QuestionError('pool_empty');

  const pool: QuestionPool = {
    id: randomUUID(), tenantId: ctx.tenantId, name,
    description: (input.description ?? '').slice(0, 500),
    status: 'pending_review', items, requisitionId: input.requisitionId ?? null,
    createdBy: actor, createdAt: new Date().toISOString(),
  };
  store.insertPool(pool);
  store.audit(ctx.tenantId, actor, 'recruiter', 'pool_submitted',
    `${pool.id}:${items.length}${injectionAttempts > 0 ? `:${injectionAttempts}` : ''}`);
  return pool;
}

/* The human gate: matched items bind to the existing canonical (the alias
   is recorded so later merges find it), unmatched items become new tenant
   questions with the classifier's taxonomy. The pool activates. */
export function approvePool(store: Store, ctx: Ctx, poolId: string, actor: string): QuestionPool {
  const pool = store.pool(ctx, poolId);
  if (!pool) throw new QuestionError('pool_not_found');
  if (pool.status !== 'pending_review') throw new QuestionError('pool_not_pending');
  const now = new Date().toISOString();
  let created = 0;

  for (const item of pool.items) {
    if (item.questionId) {
      const q = store.question(ctx, item.questionId);
      if (!q) { item.questionId = null; continue; }
      if (item.raw && !q.aliases.includes(item.raw) && q.canonical.toLowerCase() !== item.raw.toLowerCase()) {
        store.updateQuestion(ctx, { ...q, aliases: [...q.aliases, item.raw].slice(0, 20) });
      }
    }
    if (!item.questionId) {
      const tax = classifyQuestion(item.raw);
      const q: Question = {
        id: randomUUID(), tenantId: ctx.tenantId, origin: 'tenant', canonical: item.raw,
        industry: tax.industry, domain: tax.domain, topic: tax.topic, difficulty: 'intermediate',
        aliases: [], createdBy: actor, createdAt: now,
      };
      store.insertQuestion(q);
      item.questionId = q.id;
      created++;
    }
  }
  if (pool.items.some(i => !i.questionId)) throw new QuestionError('canonicalization_failed');
  pool.status = 'active';
  store.updatePool(ctx, pool);
  store.audit(ctx.tenantId, actor, 'recruiter', 'pool_approved', `${pool.id}:created:${created}`);
  return pool;
}

export function retirePool(store: Store, ctx: Ctx, poolId: string, actor: string): QuestionPool {
  const pool = store.pool(ctx, poolId);
  if (!pool) throw new QuestionError('pool_not_found');
  if (pool.status === 'retired') return pool;
  pool.status = 'retired';
  store.updatePool(ctx, pool);
  store.audit(ctx.tenantId, actor, 'recruiter', 'pool_retired', pool.id);
  return pool;
}

/* The projection a recruiter or candidate reads. Items stay honest: a
   pending pool shows raw text and proposed matches, an active pool shows
   the bound canonicals. */
export interface PoolView {
  id: string; name: string; description: string; status: string; items: number;
  matched: number; requisitionId: string | null; createdBy: string; createdAt: string;
}

export function poolView(p: QuestionPool): PoolView {
  return {
    id: p.id, name: p.name, description: p.description, status: p.status,
    items: p.items.length, matched: p.items.filter(i => i.questionId).length,
    requisitionId: p.requisitionId, createdBy: p.createdBy, createdAt: p.createdAt,
  };
}

/* The candidate browse: the bank for a domain, search included. Private
   tenant questions are excluded from candidate browsing; the platform bank
   plus nothing else is the public surface. */
export interface QuestionView {
  id: string; canonical: string; industry: string; domain: string; topic: string; difficulty: string;
}

export function candidateQuestionBank(store: Store, ctx: Ctx, filter: {
  industry?: string; domain?: string; q?: string; limit?: number;
} = {}): QuestionView[] {
  const bank = store.questionBank(ctx).filter(q => q.origin === 'platform');
  const needle = (filter.q ?? '').toLowerCase();
  return bank
    .filter(q => (!filter.industry || q.industry === filter.industry)
      && (!filter.domain || q.domain === filter.domain)
      && (!needle || q.canonical.toLowerCase().includes(needle)))
    .slice(0, filter.limit ?? 100)
    .map(q => ({ id: q.id, canonical: q.canonical, industry: q.industry, domain: q.domain, topic: q.topic, difficulty: q.difficulty }));
}
