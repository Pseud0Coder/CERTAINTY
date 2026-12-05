# Trust layer handoff: sync guide for the primary dev agent

Date: 2026-12-03. This document describes exactly what was built on top of
the CERTAINTY codebase (git short hash at build time: see `git log`), why,
and how to sync it into the working repository. Companion documents:
`docs/plan-trust-layer.md` (architecture), `docs/adr-log.md` (ADR-0031,
ADR-0032, ADR-0033 appended at the end of the log).

## What this changes

Three modules that extend the claimed-versus-verified separation from
content to the session itself:

1. **Proctoring ingestion** (`ADR-0031`): a third-party proctoring agent
   reports environment and identity events to a signed webhook; the
   verdicts and alerts become evidence under the same consent discipline
   as voice capture, one step stricter (the consent scope must name
   proctoring).
2. **Semantic chunking** (`ADR-0032`): completed verified transcripts split
   into deterministic question-and-answer blocks, one artifact per block,
   quotable by timecode.
3. **ATS outbound webhooks** (`ADR-0033`): stage advances and session
   completions deliver signed, contract-gated projection payloads to
   tenant-configured ATS integrations, with a delivery log and bounded
   retries.

Nothing existing was restructured. The modules reuse the spine's storage,
quarantine, contracts, projections and audit surfaces, and follow the
fail-closed provider conventions throughout. All 279 tests pass (240
pre-existing plus 39 new) and `npm run typecheck` is clean.

## New files

| File | Purpose |
|---|---|
| `src/spine/proctoring.ts` | Event normalization (closed vocabulary, biometric refusal), consent-gated ingestion, artifact/flag writes, recruiter summary |
| `src/server/proctoring.ts` | Env config, HMAC-SHA256 signature verification (timing-safe, 10 min freshness) |
| `src/spine/chunking.ts` | Deterministic Q&A block splitting, consent-gated idempotent artifact writes, ordered read path |
| `src/spine/ats.ts` | Integration lifecycle, SSRF-guarded URLs, signing, delivery + bounded retry, projection payload builders |
| `tests/proctoring.test.ts` | 15 tests: signature and replay window, consent chain and scope, closed vocabulary, biometric refusal, verdict/alert writes, tenant isolation |
| `tests/chunking.test.ts` | 12 tests: block determinism, caps, capture gate, idempotence, read path, tenant isolation |
| `tests/ats.test.ts` | 12 tests: SSRF guard, lifecycle, signed delivery verified against the exact body, retry bounds, contract-gated skip, fan-out isolation |
| `docs/plan-trust-layer.md` | The plan and architecture this implements |

## Modified files

| File | Change |
|---|---|
| `src/spine/types.ts` | `FlagType` += `proctoring_alert`, `identity_mismatch`; `ArtifactKind` += `proctoring_report`, `qa_chunk`; new types `ProctorEventKind`, `ProctorIdentityStatus`, `ProctorSeverity`, `QaChunk`, `AtsProvider`, `AtsDeliveryStatus`, `AtsEvent`, `AtsIntegration`, `AtsDelivery` |
| `src/spine/db.ts` | New tables `ats_integrations`, `ats_deliveries` (+ indexes); store methods `insertAtsIntegration/atsIntegration(s)/updateAtsIntegration/deleteAtsIntegration`, `insertAtsDelivery/atsDelivery/atsDeliveries/updateAtsDelivery`; migration that auto-entitles `proctoring` and `ats` for tenants that already run every pre-existing module |
| `src/spine/quarantine.ts` | New exported `scrubInline()`: same injection rule set as the line filter, applied as substrings, for one-line external text (proctor alert details) where dropping the whole line would discard the alert |
| `src/spine/billing.ts` | `MODULES` += `proctoring` (99/mo), `ats` (79/mo) |
| `src/spine/seed.ts` | Both demo tenants' entitlement loops include the new modules (tenant 1 enabled, tenant 2 pipeline-only as before) |
| `src/server/api.ts` | Imports; proctor webhook in the dispatcher (before auth, after the LiveKit webhook); trust-layer read routes; admin ATS routes; chunking + ATS fan-out wired into the session-complete route; ATS fan-out best-effort after both advance routes |
| `README.md`, `.env.example` | Trust layer sections, `PROCTOR_WEBHOOK_SECRET` |
| `docs/adr-log.md` | ADR-0031, ADR-0032, ADR-0033 appended |

## Data model

- New tables (created by `ensureSchema`, so both fresh and existing
  databases get them at boot): `ats_integrations`, `ats_deliveries`.
- No existing column or table changes. Proctor events reuse `flags`,
  `artifacts`, `consents`, `sessions`, `audit_events`.
- New artifact kinds: `proctoring_report` (identity verdicts, high
  severity alerts), `qa_chunk` (Q&A blocks).
- New flag types: `proctoring_alert`, `identity_mismatch`.
- New entitlement modules: `proctoring`, `ats`. The migration grants them
  only to tenants that already run all ten pre-existing modules, so
  minimal tenants (Northgate) stay minimal.

## API surface (new)

### Public, signature-authenticated

```
POST /api/webhooks/proctor
  header: x-certainty-signature: t=<unix seconds>,v1=<hex>
  signature: HMAC-SHA256(secret, `${t}.${rawBody}`).hex
  freshness: 10 minutes
  body: { data: { provider, event, candidateId, sessionId?, ts?,
                 status?, confidence?, method?,    # identity_check
                 severity?, detail? } }            # environment_alert
  event in: session_started | session_ended | heartbeat |
            identity_check | environment_alert
  503 proctor_not_configured | 401 invalid_signature | 400 bad_json |
  400 missing_candidate_id | 404 candidate_not_found |
  422 event_refused | 409 consent_required | proctoring_not_consented
```

Field names that would carry biometric payload (`template`, `face`,
`image`, `frame`, `embedding`, `photo`, ...) are refused (422
event_refused) before storage: the verdict is the evidence.

### Staff (recruiter/hr/admin)

```
GET  /api/recruiter/candidates/:id/proctoring
     -> { identity: { status, confidence, method, provider, at } | null,
          openAlerts: { low, medium, high },
          openIdentityMismatches, eventsIngested, lastEventAt }
POST /api/recruiter/candidates/:id/sessions/:sessionId/chunks
     -> { sessionId, consentId, blocks }
GET  /api/recruiter/candidates/:id/sessions/:sessionId/chunks
     -> { chunks: [{ artifactId, quarantine, sessionId, consentId,
                    index, question, answer, from, to }] }
```

### Admin

```
POST   /api/admin/ats                { provider, name, url, secret }
GET    /api/admin/ats                -> integrations (secret never returned)
POST   /api/admin/ats/:id/active     { active: boolean }
DELETE /api/admin/ats/:id
POST   /api/admin/ats/:id/test       -> delivery attempt against the integration
GET    /api/admin/ats/deliveries     -> delivery log (payload not echoed)
POST   /api/admin/ats/deliveries/:id/retry
```

### Triggers (in code, no scheduler)

- `POST /api/recruiter/candidates/:id/advance` and
  `POST /api/applications/:id/advance`: after the stage moves, the
  `stage_advanced` event fans out to active integrations, best effort.
- `POST /api/sessions/:id/complete`: chunks the session (verified,
  consented, completed only) and delivers `session_completed` with block
  and proctor summaries, best effort.

### Outbound delivery contract (for the ATS receiver)

```
POST <integration url>
headers: content-type: application/json
         user-agent: certainty-ats
         x-certainty-event: stage_advanced | session_completed | test
         x-certainty-signature: t=<unix>,v1=hex HMAC-SHA256(secret, `${t}.${body}`)
body: { event, data: <projection payload>, sentAt }
```

Payloads are projections: candidate public view only (no compensation,
no internal fields), verified by `runContract` with
`clientFacing: true` before signing; a contract failure is recorded as a
`skipped` delivery, never sent. A receiver should verify the signature
over the exact raw body and reject stale timestamps (the same discipline
the platform demands inbound).

## Environment

- `PROCTOR_WEBHOOK_SECRET` (optional, >= 16 chars): enables
  `/api/webhooks/proctor`. Without it the route refuses everything
  (503), like the LiveKit route without keys.

## Verify after syncing

```bash
npm install
npm run typecheck
node --test "tests/*.test.ts"     # 279 tests
node --test tests/proctoring.test.ts tests/chunking.test.ts tests/ats.test.ts
npm start                         # boots, demo seeds, /api/public/config answers
```

Note: this build was verified on Node 24, where `node --test tests/` (the
bare directory form in `npm test`) treats the directory as a module and
fails before loading anything. The repo's `engines` field is `node >= 26`;
on Node 26 the bare directory form works. On older Node, use the glob
form above. Nothing in the failure touches the code under test.

## Intentionally deferred (post-MVP decisions)

- **Video storage.** The proctor agent holds the recording; Certainty
  holds verdicts, alerts, blocks and the audit trail. A recording
  artifact kind needs its own retention policy first (biometric-adjacent
  data, GDPR).
- **Delivery retry scheduler.** Retries are manual, bounded at three. A
  background queue is a production concern.
- **Per-ATS field mapping.** The payload is Certainty's documented shape;
  the provider label is metadata for the customer's middleware.
- **Kernel-level lockdown.** Deliberately out of scope: delegated to the
  third-party agent. The architecture (consent, ingestion, evidence,
  audit) is the durable part; the driver is not.
- **Entitlement enforcement on the new read routes.** The modules exist
  in `MODULES` and the invoice, but the routes do not call
  `assertModule` yet, matching the LiveKit routes' posture. Decide
  pricing sign-off before wiring the 402s.
