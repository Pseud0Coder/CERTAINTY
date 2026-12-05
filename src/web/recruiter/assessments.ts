/* Recruiter: Assessments (ADR-0024). Build a quiz with an answer key, invite
   candidates, and read scores that were computed in code. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear } from '../shared/dom.js';
import { modal, field, input, textarea, select, button, pill, errorText, caption, word, fmtDateTime } from '../shared/lib-ui.js';

interface Assessment { id: string; title: string; kind: string; passScore: number; durationMinutes: number; questions: Array<{ id: string; prompt: string; type: string; options: string[]; correct: string | null; points: number; competency: string }> }
interface Attempt { id: string; candidateId: string; status: string; submittedAt: string | null; score: { raw: number; normalized: number } | null; invitedAt?: string }
interface Cand { id: string; name: string }

export async function renderAssessments(content: HTMLElement): Promise<void> {
  clear(content);
  const add = button('New assessment', 'btn btn-primary', 'plus');
  content.append(viewHeader('Assessments', 'Short quizzes with an answer key. Scores are computed in code, so the same answers always score the same.', [add]));
  let list: Assessment[] = []; let cs: Cand[] = [];
  try { [list, cs] = await Promise.all([api.get('/api/assessments').then((d: { assessments: Assessment[] }) => d.assessments), api.get('/api/recruiter/pipeline').then((d: { candidates: Cand[] }) => d.candidates)]); } catch (e) { content.append(empty(errorText(e))); return; }
  const refresh = () => renderAssessments(content);
  add.addEventListener('click', () => showBuilder(refresh));
  if (!list.length) { content.append(empty('No assessments yet.', { label: 'New assessment', fn: () => showBuilder(refresh) })); return; }
  for (const a of list) {
    const panel = h('section', { class: 'panel mt-4', 'data-assessment': a.id });
    const invite = button('Invite a candidate', 'btn btn-sm'); const results = button('Results', 'btn btn-sm');
    invite.addEventListener('click', () => showInvite(a, cs, refresh));
    const holder = h('div', {});
    results.addEventListener('click', async () => {
      clear(holder);
      try {
        const d = await api.get(`/api/assessments/${a.id}`) as { attempts: Attempt[] };
        if (!d.attempts.length) { holder.append(empty('Nobody has been invited yet.')); return; }
        const t = h('table', { class: 'lb-table mt-3' }, h('thead', {}, h('tr', {}, ...['Candidate', 'Status', 'Score', 'Submitted'].map(x => h('th', {}, x)))));
        const body = h('tbody', {});
        for (const at of d.attempts) body.append(h('tr', {}, h('td', {}, cs.find(c => c.id === at.candidateId)?.name ?? 'Candidate'), h('td', {}, pill(word(at.status), at.status === 'scored' ? 'ok' : 'warn')),
          h('td', { class: 'num' }, at.score ? `${Math.round(at.score.normalized)} of 100 ${at.score.normalized >= a.passScore ? '(pass)' : '(below pass mark)'}` : '–'), h('td', { class: 'num' }, at.submittedAt ? fmtDateTime(at.submittedAt) : '–')));
        t.append(body); holder.append(h('div', { class: 'sheetwrap' }, t));
      } catch (e) { holder.append(empty(errorText(e))); }
    });
    panel.append(h('div', { class: 'panel-head' }, h('h2', { class: 't-section' }, a.title), stamp(word(a.kind))),
      caption(`${a.questions.length} question${a.questions.length === 1 ? '' : 's'} · ${a.durationMinutes} minutes · pass mark ${a.passScore}`), h('div', { class: 'row gap-2 mt-3' }, invite, results), holder);
    content.append(panel);
  }
}

function showInvite(a: Assessment, cs: Cand[], done: () => void): void {
  const { box, close } = modal(`Invite to ${a.title}`, 'The candidate sees it in their Inbox.', false);
  const who = select(cs.map(c => [c.id, c.name] as [string, string]), cs[0]?.id ?? '');
  const go = button('Send invitation', 'btn btn-primary'); const cancel = button('Cancel', 'btn ml-2'); cancel.addEventListener('click', close);
  go.addEventListener('click', async () => { try { await api.post(`/api/assessments/${a.id}/invite`, { candidateId: who.value }); close(); toast('Invitation sent.'); done(); } catch (e) { toast(errorText(e)); } });
  box.append(field('Candidate', who), h('div', { class: 'mt-4' }, go, cancel));
}

function showBuilder(done: () => void): void {
  const { box, close } = modal('New assessment', 'Multiple choice questions are scored against your key. Add as many as you need.');
  const title = input('text', '', 'Backend fundamentals'); const kind = select([['technical', 'Technical'], ['coding', 'Coding'], ['psychometric', 'Psychometric']], 'technical');
  const pass = input('number', '60'); const dur = input('number', '30');
  const qs = h('div', { class: 'lb-stack' });
  const rows: Array<{ prompt: HTMLInputElement; options: HTMLTextAreaElement; correct: HTMLInputElement; points: HTMLInputElement }> = [];
  const addQ = () => {
    const p = input('text', '', 'Question'); const o = textarea(3, '', 'Options, one per line'); const c = input('text', '', 'Correct option, exactly as written'); const pts = input('number', '1');
    rows.push({ prompt: p, options: o, correct: c, points: pts });
    qs.append(h('fieldset', { class: 'lb-q' }, h('legend', {}, `Question ${rows.length}`), p, o, h('div', { class: 'row gap-3' }, field('Correct answer', c), field('Points', pts))));
  };
  addQ();
  const more = button('Add a question', 'btn btn-sm'); more.addEventListener('click', addQ);
  box.append(field('Title', title), h('div', { class: 'row gap-3 wrap' }, field('Kind', kind), field('Pass mark (0 to 100)', pass), field('Minutes', dur)), qs, more);
  const go = button('Create assessment', 'btn btn-primary'); const cancel = button('Cancel', 'btn ml-2'); cancel.addEventListener('click', close);
  go.addEventListener('click', async () => {
    const questions = rows.map(r => ({ prompt: r.prompt.value, type: 'mcq', options: r.options.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean), correct: r.correct.value.trim() || null, points: Number(r.points.value) || 1 })).filter(q => q.prompt.trim());
    go.setAttribute('disabled', 'true');
    try { await api.post('/api/assessments', { title: title.value, kind: kind.value, passScore: Number(pass.value), durationMinutes: Number(dur.value), questions }); close(); toast('Assessment created.'); done(); }
    catch (e) { toast(errorText(e)); go.removeAttribute('disabled'); }
  });
  box.append(h('div', { class: 'mt-4' }, go, cancel));
}
