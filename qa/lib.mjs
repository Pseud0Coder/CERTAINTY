/* QA harness shared by the API sweep and the UI walk. Each check registers
   a row in docs/qa/feature-tests.csv. Run against a server: BASE=http://localhost:8331 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export const BASE = process.env.BASE ?? 'http://localhost:8331';
export const PASSWORD = 'certainty-demo';
export const CSV = new URL('../docs/qa/feature-tests.csv', import.meta.url).pathname;
export const COLS = ['id', 'area', 'role', 'feature', 'layer', 'expected', 'status', 'evidence', 'defect', 'last_run'];

export class Client {
  constructor(name) { this.name = name; this.cookies = {}; }
  async req(method, path, body, headers = {}) {
    const cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    const csrf = this.cookies.certainty_csrf ? decodeURIComponent(this.cookies.certainty_csrf) : '';
    const res = await fetch(BASE + path, {
      method, redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(method !== 'GET' && csrf ? { 'x-csrf': csrf } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie?.() ?? []) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.cookies[kv.slice(0, i)] = kv.slice(i + 1); }
    const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  get(p) { return this.req('GET', p); }
  post(p, b) { return this.req('POST', p, b ?? {}); }
  del(p) { return this.req('DELETE', p); }
  async login(email) { const r = await this.post('/api/auth/login', { email, password: PASSWORD }); if (r.status !== 200) throw new Error(`login ${email} -> ${r.status} ${JSON.stringify(r.data)}`); return r.data; }
}

export const results = [];
let seq = 0;
export async function check(id, area, role, feature, layer, expected, fn) {
  let status = 'PASS', evidence = '';
  try { const ev = await fn(); evidence = ev === undefined ? 'ok' : String(ev); }
  catch (e) { status = 'FAIL'; evidence = String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 300); }
  results.push({ id, area, role, feature, layer, expected, status, evidence, defect: '', last_run: new Date().toISOString().slice(0, 10) });
  console.log(`${status === 'PASS' ? 'ok  ' : 'FAIL'} ${id} ${feature}${status === 'FAIL' ? ' :: ' + evidence : ''}`);
}
export function note(id, area, role, feature, layer, expected, status, evidence = '') {
  results.push({ id, area, role, feature, layer, expected, status, evidence, defect: '', last_run: new Date().toISOString().slice(0, 10) });
  console.log(`${status.padEnd(4)} ${id} ${feature}`);
}
export const eq = (a, b, m) => { if (a !== b) throw new Error(`${m ?? 'value'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
export const ok = (c, m) => { if (!c) throw new Error(m ?? 'assertion failed'); };
export const status = (r, s, m) => { if (r.status !== s) throw new Error(`${m ?? 'status'}: expected ${s}, got ${r.status} ${typeof r.data === 'string' ? r.data.slice(0, 120) : JSON.stringify(r.data).slice(0, 160)}`); return r.data; };

const esc = v => { v = String(v ?? ''); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
/* Merge results into the CSV by id so API and UI runs add to one file and
   defect links survive a re-run. */
export function writeCsv(prefixes) {
  let existing = [];
  if (existsSync(CSV)) {
    const lines = readFileSync(CSV, 'utf8').split('\n').filter(Boolean).slice(1);
    existing = lines.map(parseLine).filter(r => r.length >= COLS.length).map(r => Object.fromEntries(COLS.map((c, i) => [c, r[i]])));
  }
  const byId = new Map(existing.map(r => [r.id, r]));
  for (const r of results) { const prev = byId.get(r.id); byId.set(r.id, { ...r, defect: r.defect || prev?.defect || '' }); }
  const rows = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  writeFileSync(CSV, [COLS.join(','), ...rows.map(r => COLS.map(c => esc(r[c])).join(','))].join('\n') + '\n');
  const n = k => results.filter(r => r.status === k).length;
  console.log(`\n${results.length} checks: ${n('PASS')} pass, ${n('FAIL')} fail, ${n('NOT_BUILT')} not built, ${n('MANUAL')} manual -> ${CSV}`);
}
function parseLine(line) { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; }
