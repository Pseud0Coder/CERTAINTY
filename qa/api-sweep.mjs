/* API sweep: every backend route group, per role, against a running server.
   Usage: BASE=http://localhost:8331 node qa/api-sweep.mjs   (fresh data dir, demo seed on, CERTAINTY_LLM=off) */
import { writeCsv } from './lib.mjs';
const sections = process.argv.slice(2).length ? process.argv.slice(2) : ['s1-platform-screening', 's2-recruiter-candidate', 's3-hiring', 's4-admin', 's5-library-trust'];
for (const s of sections) { try { await import(`./${s}.mjs`); } catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(s)) continue; throw e; } }
writeCsv();
