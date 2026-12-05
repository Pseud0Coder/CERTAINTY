/* Proctoring webhook plumbing (ADR-0031), server side.

   Two jobs:
     1. proctorConfigFromEnv: the shared secret of the proctoring agent.
        Without it the webhook is off: the route refuses everything, the
        way the LiveKit route refuses without keys (fail closed).
     2. verifyProctorWebhook: HMAC-SHA256 over `${timestamp}.${rawBody}`,
        carried as `t=<unix seconds>,v1=<hex>` in the
        `x-certainty-signature` header. Timing-safe comparison, and a 10
        minute freshness window so a captured request cannot be replayed.
        Unsigned, mis-signed, stale or replayed requests are refused
        before any parsing, like the LiveKit verifier verifies against the
        raw body before it parses anything. */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ProctorConfig { secret: string }

export function proctorConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProctorConfig | null {
  const secret = env.PROCTOR_WEBHOOK_SECRET?.trim();
  if (!secret || secret.length < 16) return null;
  return { secret };
}

const FRESHNESS_SECONDS = 600;

export function proctorSignature(secret: string, timestamp: number, rawBody: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

/* Extracts the timestamp and hex digest from a `t=...,v1=...` header. */
export function parseProctorSignature(header: string): { t: number; v1: string } | null {
  const t = /^t=(\d{1,12})/.exec(header.trim());
  const v = /(?:^|,)v1=([0-9a-fA-F]{64})(?=,|$)/.exec(header.trim());
  if (!t || !v) return null;
  return { t: Number(t[1]), v1: v[1]!.toLowerCase() };
}

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export function verifyProctorWebhook(
  cfg: ProctorConfig, rawBody: string, header: string | undefined, nowMs: number = Date.now(),
): boolean {
  if (!header) return false;
  const parsed = parseProctorSignature(header);
  if (!parsed) return false;
  const age = Math.abs(nowMs / 1000 - parsed.t);
  if (!Number.isFinite(age) || age > FRESHNESS_SECONDS) return false;
  const expected = createHmac('sha256', cfg.secret).update(`${parsed.t}.${rawBody}`).digest('hex');
  return sameHex(expected, parsed.v1);
}
