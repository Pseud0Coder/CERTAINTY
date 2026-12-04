/* Semantic similarity (ADR-0037 support). The embedder is an interface with
   a deterministic default, so the whole matching workflow is reproducible
   offline and a real embedding model drops in without touching callers.

   The default is a hashed bag-of-words over stopword-filtered tokens
   (version hash-bow-v1): fixed dimensions, TF weights, L2 normalized.
   Identical text yields an identical vector, so a match result is
   reproducible in an audit, mirroring the chunker's determinism rule. */

export interface Embedder {
  version: string;
  embed(text: string): number[];
}

export const EMBED_DIMS = 512;
export const EMBEDDER_VERSION = 'hash-bow-v1';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'describe', 'do', 'does', 'for',
  'from', 'had', 'has', 'have', 'how', 'i', 'in', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or',
  'tell', 'that', 'the', 'their', 'them', 'they', 'this', 'these', 'those', 'to', 'was', 'we',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'with', 'would', 'you', 'your',
  'about', 'explain', 'walk',
]);

/* FNV-1a: small, stable, no dependencies. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function tokenize(text: string): string[] {
  return text.toLowerCase()
    .replace(/[^a-z0-9+#./-]+/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !STOPWORDS.has(t))
    .map(t => (t.endsWith('s') && t.length > 3 ? t.slice(0, -1) : t));
}

/* The default embedder: deterministic, offline, versioned. */
export function embed(text: string): number[] {
  const vec = new Array<number>(EMBED_DIMS).fill(0);
  const tokens = tokenize(text);
  for (const tok of tokens) {
    const idx = fnv1a(tok) % EMBED_DIMS;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map(v => v / norm);
}

/* Cosine similarity for L2-normalized vectors: the dot product. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length && i < b.length; i++) dot += a[i]! * b[i]!;
  return Math.round(dot * 10000) / 10000;
}
