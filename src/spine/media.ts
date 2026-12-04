/* Media objects (ADR-0035). The trust layer deliberately stored no video;
   the question library needs it, so storage gets the full treatment instead
   of a bolt-on:

   1. The bytes live in blob storage; the spine holds the reference, the
      sha256, the byte size and the duration. The hash makes the reference
      checkable: a render can be verified against the row it claims to be.
   2. Every media object is registered against the consent record under
      which it was captured. Retention rides that consent's policy, like
      transcript text (the retention sweep reads mediaForCandidate).
   3. Deleting the answer deletes the row (hard, tenant-scoped), so the
      referenced blob becomes unreachable garbage the storage layer sweeps.
      There is no zombie playback path after revocation. */

import { randomUUID } from 'node:crypto';
import type { Store, Ctx } from './db.ts';
import type { MediaObject } from './types.ts';

export class MediaError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const MAX_DURATION_S = 15 * 60;
const MAX_BYTES = 500 * 1000 * 1000;   /* 500 MB per answer recording */
const MAX_REF_CHARS = 300;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface MediaInput {
  sha256: string;
  bytes: number;
  durationS: number;
  storageRef: string;
}

export function registerMedia(store: Store, ctx: Ctx, candidateId: string,
  input: MediaInput, consentId: string): MediaObject {
  if (!SHA256_RE.test(input.sha256)) throw new MediaError('sha256_invalid');
  if (!Number.isFinite(input.bytes) || input.bytes <= 0 || input.bytes > MAX_BYTES) {
    throw new MediaError('bytes_invalid');
  }
  if (!Number.isFinite(input.durationS) || input.durationS <= 0 || input.durationS > MAX_DURATION_S) {
    throw new MediaError('duration_invalid');
  }
  const ref = input.storageRef.trim();
  if (!ref || ref.length > MAX_REF_CHARS || /[^a-z0-9._:/-]/i.test(ref)) {
    throw new MediaError('storage_ref_invalid');
  }
  const m: MediaObject = {
    id: randomUUID(), tenantId: ctx.tenantId, candidateId, kind: 'answer_video',
    sha256: input.sha256, bytes: Math.round(input.bytes), durationS: Math.round(input.durationS),
    storageRef: ref, consentId, createdAt: new Date().toISOString(),
  };
  store.insertMedia(m);
  return m;
}

/* Hard delete, tenant-scoped like every other spine write. Called only
   through answer revocation, never by an API path on its own: media
   without an answer is unreachable garbage by construction. */
export function deleteMedia(store: Store, ctx: Ctx, mediaId: string): void {
  if (!store.media(ctx, mediaId)) throw new MediaError('media_not_found');
  store.deleteMedia(ctx, mediaId);
}
