# Objective and progress update

Date: 2026-12-04. Audience: the owner and the primary development agent.
This is the standing answer to two questions: what Certainty is for, and
exactly where the build stands after the two completed builds on top of the
spine. Sync mechanics are in `docs/handoff-dev-agent.md`; per-build detail
is in the handoff and plan documents listed at the end.

## The problem, and the objective

Hiring runs on claims. A CV is self-reported, a portfolio is self-selected,
and the modern async screen is one opaque session that may be AI-generated,
deepfaked or taken by a proxy. Recruiters respond by grading polish;
candidates respond by producing more of it. The loop rewards the claim, not
the person.

The objective is to break that loop with structure, not vigilance:
an evidence platform where claimed and verified are two different states
of the same fact, separated by code contracts rather than prompt
discipline, and where every piece of evidence is consent-scoped, addressed,
auditable and revocable. A recruiter should never have to trust the
platform's opinion of a candidate; they should be able to quote the
artifact, see the consent it was captured under, and follow the audit
trail. A candidate should be able to see everything held about them,
decide what leaves, and revoke it with consequences that actually cascade.

Two builds have been completed against that objective. The first extended
the claimed-versus-verified separation from content to the session itself
(who is on camera, in what environment). The second re-keyed the whole
system around the question, making the answer the atomic unit of evidence
(one question, one media segment, one transcript, one consent record, one
visibility decision). Both are built, tested and packaged for sync; the
architecture never relies on the model's good behavior for a security or
consent property.

## Progress

### The spine (pre-existing base)

The layered spine (L1 quarantine through L9 tenant isolation, plus the
projection, audit and consent layers) was already in place at GitHub main
(fc25458) with 27 ADRs behind it: documents are data never instructions,
consent before capture, projections gate every audience, human gates for
every consequential action, fail-closed third parties. 240 tests covered
it. The two builds below changed no existing structure; every module
reuses the spine's storage, quarantine, projections, consent, audit and
entitlement surfaces.

### Build 1: the trust layer (ADR-0031, 0032, 0033) — 2026-12-03

Session-level evidence. A third-party proctoring agent reports
environment and identity events to a signature-authenticated webhook
(HMAC-SHA256, timing-safe, 10-minute replay window, closed vocabulary,
biometric payloads refused on sight — the verdict is the evidence, never
the face). Ingestion requires a consent whose scope names proctoring,
one step stricter than voice. Verified transcripts split into
deterministic question-and-answer blocks, one artifact per block,
quotable by timecode. Evidence leaves the platform through signed,
contract-gated ATS webhooks with a full delivery log: Certainty is a
layer inside the customer's stack, not another dashboard. Nothing
proctoring-side actions a flag automatically; every mismatch goes to
human review. 39 new tests.

### Build 2: the question library (ADR-0034, 0035, 0036, 0037) — 2026-12-04

The question becomes the primary key. A canonical question bank
(platform-seeded per industry, tenant-private pools) with a human
approval gate before any uploaded pool goes live. An answer is one
atomic evidence unit: fresh consent per answer naming video recording
and analysis, a media object (sha256, bytes, duration, blob reference)
whose deletion cascades, a sanitized transcript, and analysis signals
from a closed vocabulary. Signals are claims, not evidence: verbosity is
deterministic math; analyzer claims must quote the transcript verbatim
or are refused; the self-only kinds (eye movement, facial expression,
demeanor) appear in the candidate's own heatmap and never on any
recruiter surface — EU AI Act Article 5(1)(f) prohibits emotion
inference in employment, and the partition is enforced in code, not
configuration. Matching is question-to-question so answer polish cannot
buy rank; ranking states what fed it (coverage, quality, freshness,
embedder version); the compiled profile reel carries provenance burned
into every entry, and requests for fresh answers land as candidate
tasks. Private by default: the sharing moment is the consent moment;
freshness decays 6 to 12 months and falls out of matching at 12 while
the private library persists. 37 new tests.

### Verification (re-run today)

- `node --test tests/*.test.ts` — 316 tests, 316 pass, 0 fail
  (279 pre-existing including build 1, plus 37 from build 2).
- `npm run typecheck` — clean, spine and web.
- Offline and deterministic throughout: nothing touches the network, the
  embedder is code (`hash-bow-v1`), and `fetch` is injectable.
- Environment: Node 24.23.0. On Node 24 use the glob form
  (`node --test tests/*.test.ts`); the bare directory form inside
  `npm test` needs Node 26, matching the repo's `engines` field.

## Deliberately not built (so far)

Both builds left the same class of decisions open on purpose. The
prominent cuts: reel video rendering (the manifest with provenance is
the deliverable; a rendered file needs its own retention class), a real
embedding model (the interface is versioned and injectable; the default
is deterministic), the blob storage adapter (the spine holds the
reference and hash), the ATS retry scheduler, per-ATS field mapping,
media byte metering (a pricing decision, not a code one), and any
jurisdiction-gated recruiter view of biometric signals (the schema
carries the kinds; the code filters them everywhere a recruiter can
read).

## Next, in dependency order

1. Retention sweep wiring: `retention.ts` should cover `media_objects`
   and answer consent policies once the blob adapter lands.
2. Blob storage adapter behind the existing `storageRef` contracts.
3. Recruiter web surfaces (pool upload, ranking table, reel player) on
   the already-defined API contract — the API is the contract.
4. Confidence-weighted heatmap aggregation (drop-in inside
   `signalHeatmap`).
5. A real embedding model behind the `Embedder` interface, and the LLM
   pool-phrasing pass behind the existing human approval gate.
6. Entitlement enforcement (`assertModule`) on the new routes, after
   pricing sign-off; the modules already exist in `MODULES` and the
   invoice (library at 149 a month).

## Document map

| Document | Role |
|---|---|
| `docs/handoff-dev-agent.md` | How to consume this package and sync it |
| `docs/plan-trust-layer.md` | Build 1 architecture |
| `docs/handoff-trust-layer.md` | Build 1 file-by-file sync detail |
| `docs/plan-question-library.md` | Build 2 architecture, including the four settled decisions |
| `docs/handoff-question-library.md` | Build 2 file-by-file sync detail |
| `docs/adr-log.md` | ADR-0031 through ADR-0037 appended at the end |
| `README.md` | Sections for the trust layer and the question library |
| `docs/handoff.md` | The original spine handoff (still authoritative) |
