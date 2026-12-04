# Trust Layer: plan and architecture (MVP)

Date: 2026-12-03. Status: accepted (built). Extends the master build prompt
(L1 to L10) with three modules that extend the claimed-versus-verified
separation from content to the session itself: what happened on camera is
now evidence with the same discipline as what a CV claims.

## Why

AI-generated resumes, deepfake video and proxy test-taking have made the
standard async screen unverifiable: the person on camera may not be the
candidate, and the environment may be assisted. Certainty already separates
claimed from verified at the content level. The trust layer extends the same
principle to the session level:

1. a verified interview is held inside a proctored environment, with
   identity checked and environment alerts recorded as evidence;
2. the recording is not one opaque blob: it is split into verifiable
   question-and-answer blocks, quotable like every other artifact;
3. the resulting evidence leaves the platform into the customer's ATS
   through signed webhooks, so Certainty is a layer inside their stack,
   not another dashboard.

## Principles carried over from the spine

The three modules inherit the layer rules; none of them is new policy:

- L1 (documents are data, never instructions): proctor events are data.
  Their text passes the quarantine sanitizer before it is stored, and an
  injection attempt inside an event detail is logged and stripped, not
  executed.
- L4 (consent before capture): proctor events ingest only inside an active,
  consented, verified session, and only when the consent scope names
  proctoring. Consent that never mentioned proctoring never covers it.
- L2 (projection-gated fields): the outbound ATS payload is a projection
  and runs the client-facing output contract (compensation scrubber, date
  consistency, string rules) before it leaves the server.
- L6 (audit everything): every ingest, chunk write and delivery attempt
  writes an audit row.
- L9 (tenant isolation): the proctor webhook resolves the tenant from the
  stored candidate, never from the payload; ATS integrations are
  tenant-scoped rows.
- Third parties fail closed: no SDK configured, the webhook is refused;
  no integration, no delivery. Nothing degrades the flow that produced the
  evidence.

## Module 1: proctoring ingestion (`spine/proctoring.ts`, `server/proctoring.ts`)

A proctoring agent (VideoSDK or Zero Assist class) runs beside the
interview and reports events to a webhook. Certainty does not trust the
agent; it trusts the signature and the consent chain.

- `verifyProctorWebhook`: HMAC-SHA256 over `${timestamp}.${rawBody}`,
  carried as `t=...,v1=...` in one header; timing-safe comparison; a 10
  minute freshness window rejects replays. Unconfigured secret, unsigned or
  mis-signed requests are refused before any parsing, like the LiveKit
  verifier.
- `normalizeProctorEvent`: the event vocabulary is closed. Unknown event
  kinds are ignored and audited, never passed through. Identity verdicts
  arrive as a status (verified, mismatch, unverified), a confidence number
  and a method label. Biometric templates, images or raw frames are
  refused: only the verdict is evidence, and the adapter that produced it
  is named in the artifact.
- `ingestProctorEvent`: the LiveKit discipline, one step further. The named
  candidate's session must be active, verified and consented, and the
  consent scope must name proctoring. An identity check writes a
  `proctoring_report` artifact; a mismatch also opens an `identity_mismatch`
  flag. An environment alert opens a `proctoring_alert` flag whose quote is
  the sanitized event detail, so the recruiter reviews the exact text.
- `proctorSummary`: the recruiter-facing read: identity status, open alerts
  by severity, event count. Flags stay reviewable in the existing flags
  surface; nothing here can action a flag automatically.

## Module 2: semantic chunking (`spine/chunking.ts`)

The continuous verified transcript is split into question-and-answer
blocks so evidence has an address: a flag can quote block 4 between 03:12
and 04:40 instead of "the interview".

- `chunkTranscript`: deterministic and model-free. A block opens at an
  interviewer turn and absorbs the candidate turns that follow, up to the
  next interviewer turn. Blocks carry the timecodes of their first and last
  turn, the question, the joined answer, and their index. Identical input
  always yields identical blocks, so a quoted block is reproducible in an
  audit.
- `writeChunkArtifacts`: gated like capture itself. Only a verified session
  with an active, unwithdrawn consent record is chunked, and only once it
  is complete; practice mode is never chunked. Each block becomes one
  `qa_chunk` artifact carrying `sessionId` and `consentId` in its fields,
  capped at 40 blocks and 800 characters of answer text. Re-running the
  write replaces the session's blocks, so the blocks can never drift from
  the transcript. One block per artifact matches the handoff-block
  pattern: every block is independently quotable and revocable.
- Blocks feed the ATS payload (module 3) and are read back through
  `chunksForSession` for the recruiter view. The interview corpus in
  `evidence.ts` is unchanged: it already reads verified session
  transcripts, so chunked blocks add addressing, not new text.

## Module 3: ATS outbound webhooks (`spine/ats.ts`)

Certainty writes into the customer's ATS instead of asking them to look at
another dashboard.

- Integrations are tenant-scoped rows (`ats_integrations`): a provider
  label (generic, greenhouse, lever), a URL, and a signing secret. The
  secret is write-only: it never appears in any projection or log, only in
  the signature of a delivery.
- `deliverAtsEvent`: POST with the delivery signed the way we verify
  inbound (`t=...,v1=hex HMAC`), an 8 second timeout, no redirects, a
  response size cap, and every attempt recorded in `ats_deliveries` with
  the response status. Retries are bounded at three attempts.
- The URL is guarded against SSRF: literal localhost, private, loopback,
  link-local and metadata addresses are refused before any connection.
- The payload is a projection with the client-facing contract applied
  before signing (L2): compensation and internal fields cannot leave, and
  a payload that fails the contract is skipped and recorded, never sent
  partially scrubbed.
- Triggers, wired in code where the events happen: a stage advance
  delivers the stage event, a voice session completion delivers the
  session event with its block and proctor summaries. Delivery failure
  never fails the action that triggered it; the failure is a delivery row.

## Data model additions

- `FlagType`: `proctoring_alert`, `identity_mismatch`.
- `ArtifactKind`: `proctoring_report`, `qa_chunk`.
- New tables: `ats_integrations`, `ats_deliveries`, plus their store
  methods and row mappers. Proctor events reuse flags, artifacts, consents
  and sessions; no new event table, the audit log is the event log.
- Modules: `proctoring` and `ats` join the entitlement set, price at 99
  and 79 a month, and the demo tenants are seeded enabled.

## API surface (additions)

- `POST /api/webhooks/proctor` (public, signature-authenticated)
- `GET /api/recruiter/candidates/:id/proctoring`
- `POST /api/recruiter/candidates/:id/sessions/:sessionId/chunks`
- `GET /api/recruiter/candidates/:id/sessions/:sessionId/chunks`
- `POST/GET /api/admin/ats`, `POST /api/admin/ats/:id/test`,
  `POST /api/admin/ats/:id/active`, `GET /api/admin/ats/deliveries`

## Environment

- `PROCTOR_WEBHOOK_SECRET`: the shared secret of the proctor agent.
  Without it the webhook is off (fail closed).

## MVP scope, deliberately cut

- No video storage: the proctor agent holds the recording; Certainty holds
  the verdicts, alerts, blocks and audit trail. A recording artifact kind
  is a post-funding decision with its own retention policy.
- No outbound retry scheduler: retries are manual and bounded. A queue is
  a production concern.
- No per-ATS field mapping: the payload is Certainty's documented shape;
  provider labels are metadata for the customer's middleware.
- No kernel-level monitoring: the environment lockdown is delegated to the
  third-party agent. The architecture is the moat here, not the driver.

## Tests

`tests/proctoring.test.ts`, `tests/chunking.test.ts`,
`tests/ats.test.ts`: consent-chain gating, signature verification, replay
window, alert-to-flag and verdict-to-artifact writes, chunk determinism
and idempotence, delivery success, failure and retry bounds, SSRF refusal,
contract-gated payloads, tenant isolation. All offline and deterministic;
`fetch` is injectable and never touches the network.
