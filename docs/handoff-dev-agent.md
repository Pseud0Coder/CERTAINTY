# Dev agent handoff: the full package and how to sync it

Date: 2026-12-04. This document is the single entry point for the primary
development agent consuming this package. It covers both completed builds
(the trust layer and the question library) plus the objective and progress
summary. The per-build documents remain the file-by-file detail; this one
tells you what to read, how to sync, and what rules bind all further work.

## The package

- `certainty-handoff.zip` — the complete working repository (the spine
  plus both builds, all docs, all tests). Heavy media assets are
  excluded to keep the archive small: the `certainty/` storyboard
  directory and `docs/pr-media/` gifs. Both are tracked in git, so
  `git checkout -- .` or a fresh clone restores them; the code and
  tests never depend on them.
- `certainty-handoff.patch` — one cumulative diff from GitHub main
  (`fc25458`, the current `main` of Pseud0Coder/CERTAINTY) to exactly
  this state, including both builds and the new documents.

## Read order

1. `docs/progress-update.md` — the objective, what exists, what is
   deliberately not built, what is next.
2. `docs/handoff-trust-layer.md` — build 1 (ADR-0031/0032/0033) sync
   detail: proctoring ingestion, semantic chunking, ATS outbound
   webhooks.
3. `docs/handoff-question-library.md` — build 2 (ADR-0034 through
   ADR-0037) sync detail: question bank and pools, answers and media,
   analysis signals, matching/ranking/reels.
4. `docs/plan-question-library.md` and `docs/plan-trust-layer.md` — the
   architectures, including the four settled product decisions in the
   question library plan.
5. `docs/adr-log.md` — ADR-0031 through ADR-0037 appended at the end
   of the log; read them before changing any of the new modules.

## Syncing

Nothing existing was restructured; the diff is additive plus targeted
extensions (`types.ts`, `db.ts`, `seed.ts`, `billing.ts`, `api.ts`,
`README.md`, `.env.example`, `docs/adr-log.md`).

Path A — extract the zip:

```bash
git clone https://github.com/Pseud0Coder/CERTAINTY certainty-sync
cd certainty-sync
unzip -o certainty-handoff.zip -d .
npm install
```

Path B — apply the patch:

```bash
git clone https://github.com/Pseud0Coder/CERTAINTY certainty-sync
cd certainty-sync
git apply certainty-handoff.patch
npm install
```

Both end at the identical tree (modulo the excluded media, which git
restores). If your working tree already carries other work, apply the
patch, not the zip, and resolve conflicts file by file; the new modules
(`proctoring`, `chunking`, `ats`, `questions`, `similarity`, `media`,
`answers`, `signals`, `reels`) are standalone files with no merge
surface beyond `types.ts`, `db.ts`, `seed.ts`, `billing.ts`, `api.ts`
and `README.md`.

## Verify after syncing

```bash
npm install
npm run typecheck
node --test tests/*.test.ts        # 316 tests, 316 pass, 0 fail
npm start                           # boots, demo seeds, /api/public/config answers
```

Node note (unchanged from build 1): on Node 24 use the glob form above;
the bare `node --test tests/` inside `npm test` needs Node 26, matching
the repo's `engines` field. Verified today on Node 24.23.0: 316/316 and
a clean typecheck.

## Non-negotiables (bind all further work)

1. Signals are claims, never evidence. No signal may auto-score, rank
   or reject a candidate anywhere in the code.
2. The self-only signal kinds (eye movement, facial expression,
   demeanor) never reach a recruiter surface. The partition lives in
   `signals.ts` and `answers.ts`, in code, not configuration. EU AI
   Act Article 5(1)(f) is the reason; the platform's own thesis is the
   other one.
3. No biometric payloads in storage: templates, frames and images are
   refused at normalization. Only scalar verdicts enter, everywhere.
4. Human gates stay human: pool approval before a pool can match, flag
   actions, stage advances. No agent clears anything.
5. Matching is question-to-question. Answer text never influences the
   match; a polished answer cannot buy a better rank than an honest
   one.
6. Consent before capture, per answer. Recording without a consent
   record whose scope names it does not exist. Deleting an answer
   cascades its media and signals.
7. The deterministic parts stay deterministic and versioned: chunking,
   verbosity, the embedder. Reproducibility across identical runs is an
   audit requirement (ADR-0027), not a preference.
8. Tenant isolation at the query layer, always. The platform bank is
   readable by every tenant and writable by no request path.
9. Fail closed on third parties: unconfigured provider, refused
   route; no integration, no delivery; nothing degrades the flow that
   produced the evidence.

## Known follow-ups (with the reason each is open)

- `retention.ts` sweep does not yet cover `media_objects` and answer
  consent policies — wire it when the blob adapter lands.
- Recruiter web surfaces (pool upload UI, ranking table, reel player)
  are UI work on the already-defined API contract; the API is the
  contract.
- The heatmap aggregates with a plain mean per kind; a
  confidence-weighted aggregate is a drop-in inside `signalHeatmap`.
- Entitlement enforcement (`assertModule`) is not wired on the new
  routes, matching the LiveKit posture — pending pricing sign-off.
- Blob adapter, real embedding model, LLM pool phrasing, reel video
  rendering, ATS retry scheduler, per-ATS field mapping, media byte
  metering: all post-funding decisions with their rationale in the
  plans and the per-build handoffs.
