# Question library: plan and architecture (MVP)

Date: 2026-12-04. Status: accepted (built). Extends `docs/plan-trust-layer.md`
with the question-keyed library: the atomic unit of evidence becomes the
answer, one canonical question carrying one media segment, one transcript
and one set of analysis signals. The library, the heatmap, the matching and
the reels are all derived views of answers.

## Why

The async screen is one opaque session: unverifiable, unaddressable and
locked inside one platform. The question library re-keys the system around
the question. A candidate browses a job, sees the question set for their
domain, records an answer per question in their own time, and owns a
library of verified answer segments. A recruiter uploads their own pool,
the backend finds the semantically closest questions candidates have
already answered, ranks the candidates, compiles the matching segments
into a reel with provenance, and either clears the candidate for round 2
or requests fresh answers on their pool. Certainty stays the layer inside
their stack: the compiled profile also leaves through the ATS webhook.

## Decisions (the four the discussion settled)

1. Signals are self-view only. The candidate sees their full heatmap
   (own data, self-coaching). The recruiter sees transcript-grounded
   signals (coherence, correctness, verbosity) and proctor verdicts.
   Facial expression, eye movement and demeanor reads never reach a
   recruiter surface: EU AI Act Article 5(1)(f) prohibits emotion
   inference in employment, and an unverifiable score betrays the
   platform's own thesis. The partition is enforced in code, not config.
2. Freshness is a decay, not a cliff: full ranking weight for 6 months,
   linear decay from 6 to 12, out of recruiter-facing matching at 12.
   The answer stays in the candidate's private library forever.
   Freshness and retention are different clocks with different owners.
3. Visibility is private by default. A library answer enters
   recruiter-facing matching only when the candidate publishes it for
   their role. The sharing moment is the consent moment.
4. Both recording shapes converge on one answer record: a candidate
   picking a question and recording (the segment is the recording, the
   cut is exact), or a pool session clipped at question boundaries by
   the deterministic clipper (ADR-0032 discipline). Practice capture
   never enters the library.

## Principles carried over from the spine

- L1: pool text and answer transcripts pass the sanitizer at ingest. An
  injected line inside an answer is stripped and counted, never stored
  verbatim.
- L2: recruiter surfaces are projections. The recruiter answer view
  carries the question, the transcript, the recording date and the
  recruiter-safe signals. The self-only signal kinds are filtered by
  code, not by request.
- L4: every answer is written under a fresh consent record whose scope
  names video answer recording and analysis. Recording without consent
  does not exist in this module. Deleting the answer deletes the media.
- L6: every ingest, publish, pool approval, match run and compile writes
  an audit row.
- L9: pools, questions and answers are tenant-scoped rows; the platform
  bank is shared seed content with its own tenant scope, readable by
  every tenant, writable by no request.
- Fail closed: an unapproved pool never matches; an answer with no
  consent record never ingests; an unknown signal kind is refused.

## Module 1: question bank and pools (`spine/questions.ts`)

- `Question`: canonical text, taxonomy (industry, domain, topic),
  difficulty, origin (platform or tenant), alias list. Platform-seeded
  banks give each industry its theoretical-baseline pool; tenant
  questions are private to the tenant.
- `classifyQuestion`: deterministic keyword classifier over the seeded
  industries. Versioned and replaceable with a model later; the MVP
  classifier is code, so identical text always yields the same taxonomy.
- `submitPool`: raw recruiter text becomes a `pending_review` pool whose
  items carry the sanitized raw text, the best existing canonical match
  (cosine at or above the merge threshold), and the proposed canonical
  for unmatched text. Duplicate lines inside one upload collapse. No
  question is created, and nothing goes live, at submit time.
- `approvePool`: the human gate. Matched items bind to the existing
  canonical; unmatched items become new tenant questions with the
  classifier's taxonomy. The pool activates. Rejected pools retire.
  An LLM pass to align phrasing to a candidate's domain is a
  post-funding step behind the same gate; the gate, not the aligner,
  is the architectural decision.
- The platform bank never changes through any request path.

## Module 2: answers and media (`spine/media.ts`, `spine/answers.ts`)

- `MediaObject`: sha256, byte size, duration and a storage reference,
  registered against a consent record. The bytes live in blob storage;
  the spine holds the reference and the hash. Deletion of an answer
  deletes its media row (hard, tenant-scoped) so the blob store entry
  becomes unreachable garbage the storage layer can sweep.
- `recordAnswer`: the single shape. It inserts a fresh consent record
  (scope: video answer recording, sharing and analysis; default
  retention 6 months), registers the media, sanitizes the transcript,
  computes the deterministic verbosity signal, and writes the answer
  with visibility `private`. Caps: transcript 2000 characters, duration
  15 minutes, one media object per answer.
- Pool-session answers reuse the same write with the session and its
  consent as the source; the segment boundaries come from the
  deterministic chunker, so re-writing replaces the session's answers
  exactly like qa_chunk blocks.
- `publishAnswer` / `revokeAnswer`: the visibility switch and the
  delete. Publish is the sharing consent; revoke cascades media. Both
  are candidate actions, both audited.
- Freshness labels are computed at read time, never stored, so they
  cannot drift from the recording date.

## Module 3: analysis signals (`spine/signals.ts`)

- Closed vocabulary: speech_coherence, speech_correctness,
  speech_verbosity, eye_movement, facial_expression, demeanor.
  Anything else is refused and audited.
- Two classes by construction. Verbosity is deterministic code over the
  transcript (word count, filler rate, duration); it is computed at
  answer write and cannot be posted by an analyzer. Coherence and
  correctness are analyzer claims, and ADR-0027 applies: each must carry
  a quote that is a verbatim substring of the answer transcript, or it
  is refused. No quote, no score.
- Every signal row carries value, confidence, method label, model
  version and the input hash of the transcript it was computed over. A
  batch whose hash does not match the current transcript is a drift
  refusal: the analyzer is judging text the answer no longer contains.
- Raw frames, face templates and images are refused on sight, exactly
  like proctor events. Only scalar verdicts enter storage.
- `signalHeatmap`: the aggregate per kind. `audience: 'self'` returns
  every kind. `audience: 'recruiter'` returns the transcript-grounded
  kinds only. The partition is in the module, not in the caller.

## Module 4: matching, ranking and the compiler (`spine/reels.ts`)

- `Embedder` interface, `hashBowEmbedder` the default: deterministic
  hashed bag-of-words, version `hash-bow-v1`, injectable so a real
  embedding model drops in without touching the workflow. Identical
  text yields an identical vector, so match results are reproducible.
- Matching is question-to-question: a pool item's canonical text
  against the canonical text of the questions the candidate has
  published answers for, cosine at or above the match threshold. The
  candidate's answer text never influences the match, so a polished
  answer cannot buy a better match than an honest one.
- Ranking: coverage (fraction of the pool matched) times mean match
  quality times the freshness factor. The result row states all three
  components and the embedder version: the ranking always says what
  fed it.
- `compileProfile`: per pool item, the best matching published answer
  becomes one reel entry carrying provenance: question, answer id,
  transcript excerpt, media reference, recording date, months ago,
  similarity, and the proctor verdict at compile time. The reel is
  written as a `compiled_profile` artifact (the deliverable pattern)
  and best-effort delivered through the ATS webhook as
  `compiled_profile`. The MVP reel is the manifest and playlist;
  rendering a stitched video file is a post-funding decision.
- `requestPoolAnswers`: the recruiter asks a candidate to answer the
  pool, all or selected questions. The request lands as a candidate
  task (the existing candidate-facing surface) with the question list,
  and is audited. Clearing for round 2 is the existing human stage
  advance; no agent clears anything.

## Data model additions

- New tables (JSON-blob rows like `ats_integrations`): `questions`,
  `question_pools`, `media_objects`, `answers`, `signal_records`, with
  store methods and tenant-scoped reads. Platform bank rows carry the
  `platform` tenant scope.
- `ArtifactKind`: `compiled_profile`. `AtsEvent`: `compiled_profile`.
- Module `library` joins the entitlement set at 149 a month; demo
  tenants are seeded enabled.

## API surface (additions)

- `GET /api/candidate/questions` (browse, search, filter)
- `POST /api/candidate/answers`, `GET /api/candidate/answers`,
  `POST /api/candidate/answers/:id/visibility`,
  `DELETE /api/candidate/answers/:id`
- `GET /api/candidate/heatmap`, `GET /api/candidate/jobs`
- `GET /api/questions`, `POST /api/pools`, `GET /api/pools`,
  `GET /api/pools/:id`, `POST /api/pools/:id/approve`,
  `POST /api/pools/:id/retire`, `POST /api/pools/:id/match`,
  `POST /api/pools/:id/compile`,
  `POST /api/pools/:id/request/:candidateId`
- `GET /api/recruiter/candidates/:id/signals`
- `POST /api/answers/:id/signals` (analyzer ingest, staff)

## MVP scope, deliberately cut

- No video rendering: the reel is a manifest and playlist with
  provenance. Rendering is a post-funding decision with its own
  retention class.
- No per-question retake history: the newest published answer for a
  question is the library's answer; retakes replace, like chunk blocks.
- No recruiter-facing biometric view, even jurisdiction-gated: the
  schema carries the kinds, the code filters them everywhere a
  recruiter can read.
- No cron for freshness: labels and decay are computed at read and
  compile time.
- No billing for media bytes: usage meters exist, metering video is a
  pricing decision, not a code one.

## Tests

`tests/questions.test.ts`, `tests/answers.test.ts`,
`tests/signals.test.ts`, `tests/reels.test.ts`: pool normalization and
the human gate, injection stripping in pool and answer text, consent
and media discipline, visibility gating of matching, freshness decay
and the 12 month cliff, quote-grounded signal refusals, the self-only
partition, deterministic embedder behavior, coverage ranking,
compile provenance, and the request flow. All offline and
deterministic; the embedder is code, and nothing touches the network.
