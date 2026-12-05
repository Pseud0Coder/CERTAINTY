# QA: feature tests and defects

Two files are the record. Both are plain CSV.

| File | What it is |
|---|---|
| `feature-tests.csv` | One row per checked feature: id, area, role, feature, layer (`api` or `ui`), expected result, status (`PASS`, `FAIL`, `NOT_BUILT`, `MANUAL`), evidence, linked defect, date of the last run. |
| `defects.csv` | One row per defect found: where it was found, severity, root cause, the fix, status and the regression test. |
| `baseline-before-fixes.csv` | The first full run, before any fix, kept so the change can be seen. |

`MANUAL` means a person has to look: the check needs something a test server does not have (a live proctoring vendor, a public webhook receiver) or is a product decision.

## Running it

Needs Node 26 on the path for the server and the API sweep, and Playwright (Node 22) for the browser walk.

```
npm test                      # unit tests (323)
qa/run.sh                     # API sweep on a fresh database; rewrites feature-tests.csv
qa/run.sh --ui                # browser walk on a fresh database; rewrites feature-tests.csv
PROCTOR_WEBHOOK_SECRET=qa-proctor-secret qa/run.sh   # also exercises the signed proctor webhook
```

`qa/run.sh` wipes `data/`, boots the server with the scripted model provider (`CERTAINTY_LLM=off`, so results are repeatable), runs the checks and stops the server. The CSV is merged by id, so an API run and a UI run add to one file and defect links survive.

Fixtures (`qa/fixtures/*.pdf`) are regenerated with `qa/make-fixtures.mjs`.
