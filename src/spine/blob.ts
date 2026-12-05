/* Blob storage for answer recordings (ADR-0035). The spine keeps a reference
   and a hash; the bytes live here. The reference names its tenant, so a
   reference can never be replayed across tenants, and every read re-checks
   that. The file store is the MVP adapter; an object store (S3, R2) drops in
   behind the same interface. */
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface BlobInfo { ref: string; sha256: string; bytes: number }

export interface BlobStore {
  put(tenantId: string, bytes: Buffer, ext: string): BlobInfo;
  stat(ref: string): { bytes: number } | null;
  read(ref: string): Buffer | null;
  remove(ref: string): void;
  /* Delete every blob whose reference is not in `keep` and that is older than
     `graceMs` (uploads wait a moment for their row to be registered). */
  sweep(keep: Set<string>, graceMs?: number): number;
}

export const ALLOWED_MEDIA: Record<string, string> = {
  'video/webm': 'webm', 'video/mp4': 'mp4', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
};
export const MAX_BLOB_BYTES = 25 * 1024 * 1024;

const REF_RE = /^blob:\/\/([0-9a-f-]{36})\/([0-9a-f]{64})\.(webm|mp4|m4a|ogg)$/;

export function tenantOfRef(ref: string): string | null {
  const m = REF_RE.exec(ref);
  return m ? m[1]! : null;
}

export class FileBlobStore implements BlobStore {
  private root: string;
  constructor(root: string) { this.root = resolve(root); mkdirSync(this.root, { recursive: true }); }

  private path(ref: string): string | null {
    const m = REF_RE.exec(ref);
    if (!m) return null;
    return join(this.root, m[1]!, `${m[2]}.${m[3]}`);
  }

  put(tenantId: string, bytes: Buffer, ext: string): BlobInfo {
    if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error('bad_tenant');
    if (!['webm', 'mp4', 'm4a', 'ogg'].includes(ext)) throw new Error('bad_ext');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const ref = `blob://${tenantId}/${sha256}.${ext}`;
    const dir = join(this.root, tenantId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sha256}.${ext}`), bytes);
    return { ref, sha256, bytes: bytes.byteLength };
  }

  stat(ref: string): { bytes: number } | null {
    const p = this.path(ref);
    if (!p || !existsSync(p)) return null;
    return { bytes: statSync(p).size };
  }

  read(ref: string): Buffer | null {
    const p = this.path(ref);
    if (!p || !existsSync(p)) return null;
    return readFileSync(p);
  }

  remove(ref: string): void {
    const p = this.path(ref);
    if (p && existsSync(p)) unlinkSync(p);
  }

  sweep(keep: Set<string>, graceMs = 10 * 60 * 1000): number {
    let removed = 0;
    if (!existsSync(this.root)) return 0;
    for (const t of readdirSync(this.root)) {
      const dir = join(this.root, t);
      if (!statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) {
        const ref = `blob://${t}/${f}`;
        if (keep.has(ref)) continue;
        const p = join(dir, f);
        if (graceMs > 0 && Date.now() - statSync(p).mtimeMs < graceMs) continue;
        unlinkSync(p); removed++;
      }
    }
    return removed;
  }
}
