/* Recruiter: Pools, ranking and reels (ADR-0034, ADR-0037), and the Trust
   panel on a candidate (ADR-0031, ADR-0032, ADR-0036). Every ranking states
   what fed it; every clip carries its recording date; every decision stays
   a human click. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear, icon, setWidthPct } from '../shared/dom.js';
import { modal, field, input, textarea, button, pill, fresh, prov, machineClaim, gate, fmtDay, fmtDateTime, fmtDur, errorText, caption, eyebrow, word } from '../shared/lib-ui.js';

export interface LibCtx { onCandidate: (id: string) => void; onChange: () => void }
interface Pool { id: string; name: string; description: string; status: string; items: number; matched: number; createdAt: string }
interface PoolItem { raw: string; questionId: string | null; similarity: number | null }
interface BankQuestion { id: string; canonical: string; origin: string; industry: string; domain: string; topic: string }
interface Matched { itemId: number; questionId: string; answerId: string; similarity: number }
interface Ranked { candidateId: string; candidateName: string; coverage: number; meanSimilarity: number; freshness: number; score: number; matched: Matched[]; embedder: string }
interface Entry { order: number; questionId: string; question: string; answerId: string; transcript: string; mediaSha256: string | null; durationS: number | null; recordedAt: string; monthsAgo: number; similarity: number; proctorIdentity: string | null; proctorOpenAlerts: { low: number; medium: number; high: number } | null }
interface Reel { id: string; candidateId: string; title: string; generatedAt: string; entries: Entry[] }

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'plain'> = { active: 'ok', pending_review: 'warn', retired: 'plain', rejected: 'bad' };
const STATUS_WORD: Record<string, string> = { active: 'Live', pending_review: 'Waiting for you', retired: 'Retired', rejected: 'Rejected' };

export async function renderPools(content: HTMLElement, ctx: LibCtx, selectedId: string | null = null): Promise<void> {
  clear(content);
  const upload = button('Upload a pool', 'btn btn-primary', 'plus');
  content.append(viewHeader('Question pools',
    'Your own question sets. Candidates are matched to a pool by the questions they have already answered, and nothing goes live until a person approves it.', [upload]));
  let pools: Pool[] = []; let bank: BankQuestion[] = [];
  try {
    pools = (await api.get('/api/pools')).pools;
    bank = (await api.get('/api/questions')).questions;
  } catch (e) { content.append(empty(errorText(e))); return; }
  const open = (id: string) => renderPools(content, ctx, id);
  upload.addEventListener('click', () => showUpload(id => open(id)));
  if (!pools.length) { content.append(empty('No pools yet. Upload your questions, one per line.', { label: 'Upload a pool', fn: () => showUpload(id => open(id)) })); return; }
  const current = pools.find(p => p.id === selectedId) ?? pools[0]!;

  const list = h('section', { class: 'panel', 'aria-label': 'Your pools' }, h('h2', { class: 't-section' }, 'Your pools'));
  for (const p of pools) {
    const row = h('button', { class: `lb-poolrow${p.id === current.id ? ' on' : ''}`, 'data-pool': p.id },
      h('div', {}, h('div', { class: 't-body' }, p.name), caption(`${p.items} question${p.items === 1 ? '' : 's'}${p.status === 'active' ? `, ${p.matched} matched` : ''}`)),
      pill(STATUS_WORD[p.status] ?? p.status, STATUS_TONE[p.status] ?? 'plain'));
    row.addEventListener('click', () => open(p.id));
    list.append(row);
  }
  const bankPanel = h('section', { class: 'panel' }, h('h2', { class: 't-section' }, 'The question bank'),
    h('p', { class: 't-secondary' }, `${bank.length} questions seeded for software, data, finance and healthcare. The bank itself is never changed by a pool.`));
  const layout = h('div', { class: 'lb-two mt-6' });
  const main = h('div', { class: 'lb-stack', id: 'pool-detail' });
  layout.append(main, h('aside', { class: 'lb-stack' }, list, bankPanel));
  content.append(layout);
  await renderPoolDetail(main, current.id, bank, ctx, () => open(current.id));
}

function showUpload(done: (id: string) => void): void {
  const { box, close } = modal('Upload a pool', 'Paste your questions, one per line. We match each to the closest question in the bank and show you what will happen before anything goes live.');
  const name = input('text', '', 'Core engineering screen');
  const desc = input('text', '', 'Optional description');
  const qs = textarea(9, '', 'Explain the CAP theorem and its trade-offs.\nWalk me through optimizing a slow SQL query.\n…');
  box.append(field('Pool name', name), field('Description', desc), field('Questions', qs, 'One per line. Duplicates collapse. Instruction-like lines are stripped and counted.'));
  const go = button('Review pool', 'btn btn-primary'); const cancel = button('Cancel', 'btn ml-2'); cancel.addEventListener('click', close);
  go.addEventListener('click', async () => {
    const lines = qs.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    go.setAttribute('disabled', 'true');
    try { const r = await api.post('/api/pools', { name: name.value, description: desc.value, questions: lines }); close(); toast('Pool saved for review.'); done(r.pool.id); }
    catch (e) { toast(errorText(e)); go.removeAttribute('disabled'); }
  });
  box.append(h('div', { class: 'mt-4' }, go, cancel)); name.focus();
}

async function renderPoolDetail(main: HTMLElement, id: string, bank: BankQuestion[], ctx: LibCtx, refresh: () => void): Promise<void> {
  clear(main);
  let pool: Pool; let items: PoolItem[];
  try { const d = await api.get(`/api/pools/${id}`); pool = d.pool; items = d.items; } catch (e) { main.append(empty(errorText(e))); return; }
  const canon = new Map(bank.map(q => [q.id, q]));
  main.append(h('div', { class: 'lb-poolhead' }, h('h2', { class: 'lb-serif' }, pool.name), pill(STATUS_WORD[pool.status] ?? pool.status, STATUS_TONE[pool.status] ?? 'plain')));
  if (pool.description) main.append(h('p', { class: 't-secondary' }, pool.description));

  const table = h('table', { class: 'lb-table' }, h('thead', {}, h('tr', {}, ...(pool.status === 'pending_review'
    ? ['As you wrote it', 'Becomes this question', 'Match', 'What will happen'] : ['Question', 'Bank question', 'Match']).map(x => h('th', {}, x)))));
  const body = h('tbody', {});
  const seen = new Set<string>();
  for (const it of items) {
    const q = it.questionId ? canon.get(it.questionId) : undefined;
    const dup = !!it.questionId && seen.has(it.questionId); if (it.questionId) seen.add(it.questionId);
    const matchCell = h('td', { class: 'num' }, it.similarity != null ? it.similarity.toFixed(2) : 'no match');
    if (pool.status === 'pending_review') {
      const what = !it.questionId ? stamp('Create a private question', 'claimed') : dup ? stamp('Merged, duplicate', 'gap') : stamp('Bind to bank question', 'confirmed');
      body.append(h('tr', {}, h('td', {}, it.raw), h('td', {}, q ? q.canonical : it.raw, q ? caption(`${q.domain} · ${q.topic}`) : caption('New question, classified for you')), matchCell, h('td', {}, what)));
    } else body.append(h('tr', {}, h('td', {}, it.raw), h('td', {}, q?.canonical ?? '(question removed)'), matchCell));
  }
  table.append(body);
  main.append(h('div', { class: 'sheetwrap' }, h('div', { class: 'table-scroll' }, table)));

  if (pool.status === 'pending_review') {
    const binds = items.filter(i => i.questionId).length; const creates = items.length - binds;
    const approve = button('Approve pool', 'btn btn-primary'); const reject = button('Reject and retire', 'btn');
    approve.addEventListener('click', async () => { approve.setAttribute('disabled', 'true'); try { await api.post(`/api/pools/${id}/approve`); toast('Pool approved. It is live.'); } catch (e) { toast(errorText(e)); } refresh(); });
    reject.addEventListener('click', async () => { if (!confirm('Reject this pool? Nothing is created.')) return; try { await api.post(`/api/pools/${id}/retire`); } catch (e) { toast(errorText(e)); } refresh(); });
    main.append(gate(`Approving binds ${binds} question${binds === 1 ? '' : 's'} to the bank${creates ? ` and creates ${creates} private question${creates === 1 ? '' : 's'}` : ''}.`,
      'The bank itself is never changed. After approval candidates can be matched against these questions, and not before. Rejecting creates nothing.', h('div', { class: 'row gap-2' }, approve, reject)));
    return;
  }
  if (pool.status !== 'active') return;
  const run = button('Run ranking', 'btn btn-primary'); const retire = button('Retire pool', 'btn btn-ghost danger');
  retire.addEventListener('click', async () => { if (!confirm('Retire this pool? It stops matching.')) return; try { await api.post(`/api/pools/${id}/retire`); } catch (e) { toast(errorText(e)); } refresh(); });
  const results = h('div', { class: 'lb-stack', id: 'ranking' });
  main.append(h('div', { class: 'row gap-2' }, run, retire), results);
  run.addEventListener('click', async () => { run.setAttribute('disabled', 'true'); await showRanking(results, pool, items, ctx, refresh); run.removeAttribute('disabled'); });
}

async function showRanking(into: HTMLElement, pool: Pool, items: PoolItem[], ctx: LibCtx, refresh: () => void): Promise<void> {
  clear(into);
  let ranking: Ranked[];
  try { ranking = (await api.post(`/api/pools/${pool.id}/match`)).ranking; } catch (e) { into.append(empty(errorText(e))); return; }
  into.append(h('p', { class: 't-secondary' }, `Candidates ordered by how much of this pool they have already answered, how closely, and how recently. Matched by the question, never by the answer text. Embedder ${ranking[0]?.embedder ?? 'hash-bow-v1'}. It tells you who to look at first. It never rejects anyone.`));
  if (!ranking.length) { into.append(empty('No candidate has published an answer close to these questions yet. Ask candidates to answer the pool.')); return; }
  const table = h('table', { class: 'lb-table', 'data-ranking': pool.id }, h('thead', {}, h('tr', {}, ...['#', 'Candidate', `Coverage, ${items.length} questions`, 'Match quality', 'Freshness', 'Value', ''].map(x => h('th', {}, x)))));
  const body = h('tbody', {});
  ranking.forEach((r, i) => {
    const sqs = h('span', { class: 'sqs' }, ...items.map((_, k) => h('i', { class: r.matched.some(m => m.itemId === k) ? 'f' : '' })));
    const bar = (v: number) => { const el = h('div', { class: 'fac' }, h('div', { class: 'bar' }, (() => { const x = h('i', {}); setWidthPct(x, Math.round(v * 100)); return x; })()), h('b', {}, v.toFixed(2))); el.style.gridTemplateColumns = '1fr 38px'; return el; };
    const reel = button('Reel', 'btn btn-sm'); const ask = button('Ask', 'btn btn-sm');
    reel.addEventListener('click', () => showReel(pool, r, ctx));
    ask.addEventListener('click', async () => { try { await api.post(`/api/pools/${pool.id}/request/${r.candidateId}`, {}); toast(`Asked ${r.candidateName} to answer this pool.`); } catch (e) { toast(errorText(e)); } });
    const name = h('button', { class: 'lb-linkbtn' }, r.candidateName); name.addEventListener('click', () => ctx.onCandidate(r.candidateId));
    body.append(h('tr', { 'data-candidate': r.candidateId }, h('td', { class: 'num' }, String(i + 1)), h('td', {}, name), h('td', {}, sqs, h('span', { class: 'lb-cap' }, ` ${r.matched.length} of ${items.length}`)),
      h('td', {}, bar(r.meanSimilarity)), h('td', {}, bar(r.freshness)), h('td', {}, h('span', { class: 'rankval' }, r.score.toFixed(2))), h('td', {}, h('div', { class: 'row gap-2' }, reel, ask))));
  });
  table.append(body);
  into.append(h('div', { class: 'sheetwrap' }, h('div', { class: 'table-scroll' }, table)),
    h('p', { class: 'lb-cap' }, 'Coverage × match quality × freshness. A value is not a decision: moving anyone on is a stage move that only you make.'));
  void refresh;
}

async function showReel(pool: Pool, r: Ranked, ctx: LibCtx): Promise<void> {
  const { box, close } = modal(`${r.candidateName}: compiled reel`, '');
  box.classList.add('lb-reelmodal');
  let reel: Reel;
  try { reel = (await api.post(`/api/pools/${pool.id}/compile`, { candidateId: r.candidateId })).reel; } catch (e) { box.append(empty(errorText(e))); return; }
  box.append(h('div', { class: 'lb-banner' }, icon('answers'), h('div', {}, h('b', {}, 'This is a compiled reel, not a live interview. '),
    document.createTextNode('Each clip was recorded by the candidate in their own time, in answer to a close question, and says when. Nobody on this page was asked these exact questions today.'))));
  const player = h('div', { class: 'lb-reelplayer' });
  const listEl = h('div', { class: 'lb-reellist', role: 'list' });
  const show = (e: Entry) => {
    clear(player);
    const media = h('div', { class: 'lb-video' });
    const v = h('video', { controls: '', preload: 'metadata', playsinline: '', src: `/api/answers/${e.answerId}/media`, 'aria-label': e.question }) as HTMLVideoElement;
    v.addEventListener('error', () => media.replaceChildren(h('div', { class: 'lb-novideo' }, 'No recording file for this clip (demo data). The transcript below is what was recorded.')));
    media.append(v);
    player.append(media, h('div', { class: 'lb-burn' }, h('span', {}, `Recorded ${fmtDay(e.recordedAt)} · ${e.monthsAgo} month${e.monthsAgo === 1 ? '' : 's'} ago`), h('span', {}, 'Not a live interview')),
      h('h3', { class: 'lb-serif' }, e.question), h('p', { class: 'lb-transcript' }, e.transcript), fresh(e.monthsAgo, { axis: false }),
      prov(h('span', {}, `Matched to your question at ${e.similarity.toFixed(2)}`), h('span', {}, e.durationS ? `Length ${fmtDur(e.durationS)}` : ''),
        h('span', {}, e.proctorIdentity ? `Identity: ${e.proctorIdentity}` : 'Identity: not proctored'),
        ...(e.proctorOpenAlerts && (e.proctorOpenAlerts.low + e.proctorOpenAlerts.medium + e.proctorOpenAlerts.high) ? [h('span', {}, 'Open proctor alerts: see Trust')] : [])));
    listEl.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.getAttribute('data-answer') === e.answerId));
  };
  for (const e of reel.entries) {
    const b = h('button', { class: 'lb-reelitem', role: 'listitem', 'data-answer': e.answerId }, h('span', { class: 'num' }, String(e.order)), h('span', {}, h('div', { class: 't-body' }, e.question), caption(`recorded ${fmtDay(e.recordedAt)}${e.durationS ? ` · ${fmtDur(e.durationS)}` : ''}`)));
    b.addEventListener('click', () => show(e)); listEl.append(b);
  }
  const missing = pool.items - reel.entries.length;
  if (missing > 0) listEl.append(h('div', { class: 'lb-reelitem gap' }, h('span', {}, '–'), h('span', {}, h('div', { class: 't-body' }, `${missing} question${missing === 1 ? '' : 's'} with no close published answer`), caption('Ask the candidate to answer them'))));
  box.append(h('div', { class: 'lb-reelgrid' }, player, listEl));
  if (reel.entries[0]) show(reel.entries[0]);

  const clear2 = button(`Clear ${r.candidateName} for round 2`, 'btn btn-primary'); const askMore = button('Ask for the missing answers', 'btn');
  clear2.addEventListener('click', async () => {
    if (!confirm(`Move ${r.candidateName} to the next stage? This is recorded with your name.`)) return;
    try { const d = await api.post(`/api/recruiter/candidates/${r.candidateId}/advance`); toast(`${r.candidateName} moved to ${d.stage}.`); close(); ctx.onChange(); } catch (e) { toast(errorText(e)); }
  });
  askMore.addEventListener('click', async () => { try { await api.post(`/api/pools/${pool.id}/request/${r.candidateId}`, {}); toast('Request sent as a to-do for the candidate.'); } catch (e) { toast(errorText(e)); } });
  box.append(gate('Round 2 is a human decision', 'Moving anyone on, or not, is a stage move that only you make. It is recorded with your name.', h('div', { class: 'row gap-2' }, clear2, askMore)));
  const done = button('Close', 'btn mt-3'); done.addEventListener('click', close); box.append(done);
}

/* ---------------- Trust panel on a candidate ---------------- */
interface Summary { identity: { status: string; confidence: number | null; method: string; provider: string; at: string } | null; openAlerts: { low: number; medium: number; high: number }; openIdentityMismatches: number; eventsIngested: number; lastEventAt: string | null }
interface Signal { kind: string; value: number; confidence: number; method: string; quote: string | null; modelVersion: string }
interface Chunk { artifactId: string; index: number; question: string; answer: string; from: string; to: string }

const KIND_WORD: Record<string, string> = { speech_coherence: 'Coherence', speech_correctness: 'Correctness', speech_verbosity: 'Verbosity' };

export async function renderTrustPanel(candidateId: string, sessions: Array<{ id: string; mode?: string; status?: string; date?: string; createdAt?: string }>): Promise<HTMLElement> {
  const panel = h('div', { class: 'lb-stack mt-4' });
  let sum: Summary | null = null;
  try { sum = await api.get(`/api/recruiter/candidates/${candidateId}/proctoring`); } catch (e) { panel.append(empty(errorText(e))); return panel; }
  const idCard = h('section', { class: 'panel', 'aria-label': 'Identity and environment' }, h('h2', { class: 't-section' }, 'Who was on camera'));
  if (sum!.identity) {
    const i = sum!.identity;
    idCard.append(h('p', { class: 't-body' }, stamp(`Identity ${i.status}${i.confidence != null ? `, confidence ${i.confidence.toFixed(2)}` : ''}`, i.status === 'verified' ? 'confirmed' : i.status === 'mismatch' ? 'blocking' : 'gap')),
      caption(`Checked by ${i.provider} (${i.method}) on ${fmtDateTime(i.at)}. Certainty keeps the verdict and the vendor’s name. It keeps no face, template or image.`));
  } else idCard.append(h('p', { class: 't-secondary' }, 'No identity check has been reported for this candidate. Proctoring runs beside a verified interview and reports to Certainty.'));
  const a = sum!.openAlerts;
  idCard.append(h('dl', { class: 'kv mt-3' }, h('dt', {}, 'Open alerts'), h('dd', {}, `${a.high} high · ${a.medium} medium · ${a.low} low`),
    h('dt', {}, 'Identity mismatches'), h('dd', {}, String(sum!.openIdentityMismatches)), h('dt', {}, 'Events ingested'), h('dd', {}, String(sum!.eventsIngested))));
  idCard.append(h('p', { class: 'lb-cap mt-3' }, 'Alerts appear as flags under Gap flags. Nothing here lowers a score, moves a stage or rejects anyone: a person reviews each one.'));
  panel.append(idCard);

  const sigCard = h('section', { class: 'panel', 'aria-label': 'Answer reads' }, h('h2', { class: 't-section' }, 'Reads of published answers'));
  try {
    const sg = await api.get(`/api/recruiter/candidates/${candidateId}/signals`) as { answers: Array<{ answerId: string; recordedAt: string; signals: Signal[] }>; heatmap: Array<{ kind: string; value: number; answers: number }> };
    if (!sg.answers.length) sigCard.append(empty('No published answers to read yet.'));
    else {
      sigCard.append(h('p', { class: 'lb-cap' }, 'Machine claims computed from the transcript. They help you decide what to listen to. They do not score the candidate.'));
      for (const hm of sg.heatmap) sigCard.append(h('div', { class: 'srow' }, h('div', {}, machineClaim(), h('span', { class: 't-body' }, ` ${KIND_WORD[hm.kind] ?? hm.kind}`)), h('b', { class: 'lb-num' }, `${hm.value.toFixed(2)} over ${hm.answers} answer${hm.answers === 1 ? '' : 's'}`)));
      for (const ans of sg.answers) for (const s of ans.signals.filter(x => x.quote)) sigCard.append(h('blockquote', { class: 'quote' }, `“${s.quote}”`, caption(`${KIND_WORD[s.kind] ?? s.kind} ${s.value.toFixed(2)}, confidence ${s.confidence.toFixed(2)}, ${s.method}. Quoted from the transcript.`)));
    }
  } catch (e) { sigCard.append(empty(errorText(e))); }
  panel.append(sigCard);

  const blocks = h('section', { class: 'panel', 'aria-label': 'Interview blocks' }, h('h2', { class: 't-section' }, 'The interview, in answerable blocks'),
    h('p', { class: 'lb-cap' }, 'A verified interview is cut into question-and-answer blocks with timecodes, so a flag can say block 3, 03:12 to 04:40, instead of “the interview”.'));
  const verified = sessions.filter(s => s.mode === 'verified');
  if (!verified.length) blocks.append(empty('No verified session yet.'));
  for (const s of verified) {
    const holder = h('div', { class: 'mt-3' });
    const loadBlocks = async () => {
      clear(holder);
      try {
        const d = await api.get(`/api/recruiter/candidates/${candidateId}/sessions/${s.id}/chunks`) as { chunks?: Chunk[]; blocks?: Chunk[] };
        const list = d.chunks ?? d.blocks ?? [];
        if (!list.length) {
          const cut = button('Cut into blocks', 'btn btn-sm');
          cut.addEventListener('click', async () => { try { await api.post(`/api/recruiter/candidates/${candidateId}/sessions/${s.id}/chunks`); await loadBlocks(); } catch (e) { toast(errorText(e)); } });
          holder.append(caption('Not cut into blocks yet.'), cut); return;
        }
        const ul = h('ol', { class: 'timeline' });
        for (const c of list) ul.append(h('li', {}, h('span', { class: 'tc' }, `${c.from} – ${c.to}`), h('div', {}, h('div', { class: 't-body' }, `${c.index + 1}. ${c.question}`), caption(c.answer.slice(0, 220) + (c.answer.length > 220 ? '…' : '')))));
        holder.append(ul);
      } catch (e) { holder.append(caption(errorText(e))); }
    };
    blocks.append(h('div', { class: 'lb-cap mt-3' }, `Session ${fmtDay(s.date ?? s.createdAt ?? '')}`), holder);
    await loadBlocks();
  }
  panel.append(blocks);
  void eyebrow; void word; void textarea;
  return panel;
}
