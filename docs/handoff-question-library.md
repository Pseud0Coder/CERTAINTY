# Question library handoff: sync guide for the primary dev agent

Date: 2026-12-04. This document describes exactly what was built on top of
the CERTAINTY codebase, why, and how to sync it into the working
repository. Companion documents: `docs/plan-question-library.md`
(architecture, including the four settled decisions),
`docs/adr-log.md` (ADR-0034 to ADR-0037 appended at the end of the log).

## What this changes

Four modules that re-key the evidence system around the question, per the
product discussion (the social-media-style answer library):

1. **Question bank and pools** (`ADR-0034`): canonical questions with
   taxonomy; platform banks per industry; recruiter pools ingest into
   `pending_review` and go live only through the human approval gate.
2. **Answers and media** (`ADR-0035`): one answer = one question, one
   media segment, one transcript, one per-answer consent record;
   private by default; freshness decay 6/12 months.
3. **Analysis signals** (`ADR-0036`): closed vocabulary; verbosity is
   deterministic code; coherence/correctness claims must quote the
   transcript; self-only kinds (eye movement, facial expression,
   demeanor) never reach a recruiter surface.
4. **Matching, ranking and reels** (`ADR-0037`): question-to-question
   semantic match with a deterministic embedder; ranking states what
   fed it; the compiler writes a `compiled_profile` reel with
   provenance burned into every entry; the request flow lands as a
   candidate task.

Nothing existing was restructured. The modules reuse the spine's
storage, quarantine, projections, proctoring summary and audit surfaces.
All 316 tests pass (279 pre-existing plus 37 new) and
`npm run typecheck` is clean.

## New files

| File | Purpose |
|---|---|
| `src/spine/questions.ts` | Question/pool model, canonicalization + merge threshold, deterministic taxonomy classifier, pool submit/approve/retire human gate, candidate bank projection |
| `src/spine/similarity.ts` | `Embedder` interface + deterministic default (`hash-bow-v1`, hashed bag-of-words), `embed`, `cosine` |
| `src/spine/media.ts` | Media object registration (sha256/bytes/duration/storage ref, consent-bound), hard delete |
| `src/spine/answers.ts` | `recordAnswer` (per-answer consent, L1 sanitize, verbosity compute), visibility switch, revocation cascade, freshness math and labels, library reads |
| `src/spine/signals.ts` | Closed vocabulary ingest with quote grounding and input-hash drift refusal, deterministic verbosity class, self/recruiter audience partition, heatmaps |
| `src/spine/reels.ts` | `matchPoolForCandidate`, `rankCandidates`, `compileProfile` + views + ATS notification payload, `requestPoolAnswers` |
| `tests/questions.test.ts` | 8 tests: duplicate collapse, canonical matching, injection stripping, the human gate, classifier determinism, bank projection, tenant isolation |
| `tests/answers.test.ts` | 8 tests: per-answer consent, unknown question refusal, injection stripping, media caps, publish/revoke cascade, freshness math, pool-session shape |
| `tests/signals.test.ts` | 9 tests: verbosity math, quote grounding both ways, closed vocabulary, deterministic-kind refusal, observation refusal, hash drift, audience partition |
| `tests/reels.test.ts` | 12 tests: embedder determinism, coverage ranking, publish gating, the 12 month cliff, decay, question-to-question honesty, compile provenance, ATS projection, revocation, request flow |
| `docs/plan-question-library.md` | The plan and architecture this implements |

## Modified files

| File | Change |
|---|---|
| `src/spine/types.ts` | `ArtifactKind` += `compiled_profile`; `AtsEvent` += `compiled_profile`; new section: `PLATFORM_SCOPE`, `Question`, `PoolItem`, `QuestionPool`, `PoolStatus`, `MediaObject`, `Answer`, `AnswerVisibility`, `AnswerShape`, `SignalKind`, `SIGNAL_KINDS`, `SELF_ONLY_SIGNALS`, `SignalRecord`, `SignalCell`, `CandidateMatch`, `ReelEntry` |
| `src/spine/db.ts` | New tables `questions`, `question_pools`, `media_objects`, `answers`, `signal_records` (+ tenant indexes); store methods for each: `insertQuestion/question/questionBank/updateQuestion`, `insertPool/pool/pools/updatePool`, `insertMedia/media/mediaForCandidate/deleteMedia`, `insertAnswer/answer/answers/updateAnswer/deleteAnswer`, `insertSignal/signals/deleteSignalsForAnswer` |
| `src/spine/seed.ts` | `SeedIds` += `poolId`, `capQuestionId`, `publishedAnswerId`, `privateAnswerId`; platform bank (12 questions across software/data/devops/finance/healthcare), one active tenant pool, three published + one private answer for Nadia (recorded two months ago, real module calls, no direct inserts), one grounded coherence signal + one self-only signal |
| `src/spine/billing.ts` | `MODULES` += `library`, monthly price 149 |
| `src/server/api.ts` | 19 routes: candidate (`questions`, `answers` CRUD, `visibility`, `heatmap`, `jobs`) and staff (`/api/questions`, `/api/pools` CRUD + `approve`/`retire`/`match`/`match/:candidateId`/`compile`, `/api/profiles/:id`, `request/:candidateId`, `/api/answers/:id/signals`, `/api/recruiter/candidates/:id/signals`); dispatcher maps `QuestionError`, `AnswerError`, `SignalError`, `ReelError` |
| `README.md` | Question library section + doc links |
| `docs/adr-log.md` | ADR-0034, ADR-0035, ADR-0036, ADR-0037 appended |

## Verification

```bash
node --test tests/*.test.ts   # 316 pass, 0 fail
npm run typecheck             # clean (spine + web)
```

The `npm test` script (`node --test tests/`) works on Node 26+; on some
Node 24 builds the directory form needs the glob above instead.

## Deliberate cuts (post-funding, in dependency order)

1. Video rendering of the reel: the manifest and playlist are the
   deliverable; a rendered mp4 is a separate decision with its own
   retention class.
2. Real embedding model: the interface and versioning are in place;
   `hash-bow-v1` is deterministic and offline. Swapping in a model
   changes no caller.
3. LLM pool phrasing alignment to a candidate's domain: the human gate
   it slots behind already exists.
4. Blob storage adapter: `storageRef` is an opaque reference; the MVP
   stores the reference and hash, the adapter writes the bytes.
5. Retry scheduler for ATS deliveries, per-tenant field mapping per
   provider, and media byte metering: unchanged from the trust layer's
   cuts.

## Known follow-ups

- `retention.ts` sweep should include `media_objects` and answer consent
  policies (rows exist; the sweep wiring is a small change when blob
  storage lands).
- The recruiter web app surfaces (pool upload UI, ranking table, reel
  player) are UI work on the API contract defined here; the API is the
  contract.
- Signal heatmap currently aggregates with a plain mean per kind; a
  confidence-weighted aggregate is a drop-in change inside
  `signalHeatmap`.
