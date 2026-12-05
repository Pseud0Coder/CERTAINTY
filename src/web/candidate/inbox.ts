/* Candidate: Inbox. Messages from the agency, interview meetings and the
   assessments they have asked the candidate to take. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear, icon } from '../shared/dom.js';
import { modal, button, field, pill, fmtDateTime, errorText, word, caption } from '../shared/lib-ui.js';

interface Message { id: string; channel: string; subject: string; body: string; status: string; createdAt: string }
interface Meeting { id: string; kind: string; startsAt: string; endsAt: string; timezone: string; location: string; status: string; title: string }
interface Attempt { id: string; assessmentId: string; status: string; submittedAt: string | null; raw: number | null; normalized: number | null; title: string; durationMinutes: number | null; questionCount: number }
interface Question { id: string; prompt: string; type: string; options: string[]; points: number; competency: string }

export async function renderInbox(content: HTMLElement): Promise<void> {
  clear(content);
  content.append(viewHeader('Inbox', 'Messages from your agency, interviews on the calendar, and assessments waiting for you.'));
  let messages: Message[] = [], meetings: Meeting[] = [], attempts: Attempt[] = [];
  try {
    [messages, meetings, attempts] = await Promise.all([
      api.get('/api/candidate/messages').then((d: { messages: Message[] }) => d.messages),
      api.get('/api/candidate/meetings').then((d: { meetings: Meeting[] }) => d.meetings),
      api.get('/api/candidate/attempts').then((d: { attempts: Attempt[] }) => d.attempts),
    ]);
  } catch (e) { content.append(empty(errorText(e))); return; }
  const refresh = () => renderInbox(content);

  /* Assessments first: they are the only thing that asks the candidate to act. */
  const asm = h('section', { class: 'panel mt-6', 'aria-label': 'Assessments' }, h('h2', { class: 't-section' }, 'Assessments'));
  if (!attempts.length) asm.append(empty('No assessments right now.'));
  for (const a of attempts) {
    const row = h('div', { class: 'srow', 'data-attempt': a.id },
      h('div', {}, h('div', { class: 't-body' }, a.title), h('div', { class: 'lb-cap' }, `${a.questionCount} question${a.questionCount === 1 ? '' : 's'}${a.durationMinutes ? ` · ${a.durationMinutes} minutes` : ''}`)));
    if (a.status === 'invited' || a.status === 'started') {
      const go = button(a.status === 'started' ? 'Continue' : 'Start', 'btn btn-primary btn-sm');
      go.addEventListener('click', () => takeAttempt(a, refresh));
      row.append(go);
    } else row.append(h('div', { class: 'row gap-2' }, stamp(a.normalized != null ? `Scored ${Math.round(a.normalized)} out of 100` : word(a.status), 'confirmed')));
    asm.append(row);
  }
  content.append(asm);

  const meet = h('section', { class: 'panel mt-6', 'aria-label': 'Meetings' }, h('h2', { class: 't-section' }, 'Interviews'));
  if (!meetings.length) meet.append(empty('Nothing is scheduled yet.'));
  for (const m of meetings) {
    const when = `${fmtDateTime(m.startsAt)} to ${new Date(m.endsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    const tone = m.status === 'confirmed' ? 'ok' : m.status === 'cancelled' ? 'bad' : 'warn';
    const ics = button('Add to calendar', 'btn btn-sm');
    ics.addEventListener('click', () => downloadIcs(m));
    meet.append(h('div', { class: 'srow', 'data-meeting': m.id },
      h('div', {}, h('div', { class: 't-body' }, m.title === word(m.kind) ? m.title : `${m.title} · ${word(m.kind)}`), h('div', { class: 'lb-cap' }, `${when} (${m.timezone})${m.location ? ` · ${m.location}` : ''}`)),
      h('div', { class: 'row gap-2' }, pill(word(m.status), tone as 'ok' | 'warn' | 'bad'), ...(m.status === 'cancelled' ? [] : [ics]))));
  }
  content.append(meet);

  const msg = h('section', { class: 'panel mt-6', 'aria-label': 'Messages' }, h('h2', { class: 't-section' }, 'Messages'));
  if (!messages.length) msg.append(empty('No messages yet.'));
  for (const m of messages) {
    msg.append(h('article', { class: 'lb-message', 'data-message': m.id },
      h('div', { class: 'row gap-2' }, icon('messages'), h('b', {}, m.subject || '(no subject)'), caption(fmtDateTime(m.createdAt))),
      h('p', { class: 'lb-transcript' }, m.body)));
  }
  content.append(msg);
}

function takeAttempt(a: Attempt, done: () => void): void {
  void (async () => {
    let started: { attempt: Attempt; questions: Question[] };
    try { started = await api.post(`/api/attempts/${a.id}/start`); } catch (e) { toast(errorText(e)); return; }
    const { box, close } = modal(a.title, `${started.questions.length} questions. Answer each one, then submit. You cannot change answers after submitting.`);
    const answers: Record<string, string> = {};
    const t0 = Date.now();
    started.questions.forEach((q, i) => {
      const blockEl = h('fieldset', { class: 'lb-q' }, h('legend', { class: 't-body' }, `${i + 1}. ${q.prompt}`), caption(`${q.points} point${q.points === 1 ? '' : 's'}${q.competency ? ` · ${q.competency}` : ''}`));
      if (q.type === 'mcq' && q.options.length) {
        for (const o of q.options) {
          const id = `q-${q.id}-${o}`;
          const r = h('input', { type: 'radio', name: `q-${q.id}`, id, value: o }) as HTMLInputElement;
          r.addEventListener('change', () => { answers[q.id] = o; });
          blockEl.append(h('label', { class: 'lb-opt', for: id }, r, document.createTextNode(` ${o}`)));
        }
      } else {
        const ta = h('textarea', { rows: q.type === 'code' ? '8' : '4', 'aria-label': `Answer ${i + 1}`, class: q.type === 'code' ? 'lb-code' : '' }) as HTMLTextAreaElement;
        ta.addEventListener('input', () => { answers[q.id] = ta.value; });
        blockEl.append(ta);
      }
      box.append(blockEl);
    });
    const submit = button('Submit answers', 'btn btn-primary'); const later = button('Close for now', 'btn ml-2');
    later.addEventListener('click', () => { close(); done(); });
    submit.addEventListener('click', async () => {
      submit.setAttribute('disabled', 'true');
      try {
        const r = await api.post(`/api/attempts/${a.id}/submit`, { answers, durationMinutes: Math.max(1, Math.round((Date.now() - t0) / 60000)) }) as { attempt: Attempt };
        close(); toast(r.attempt.normalized != null ? `Submitted. You scored ${Math.round(r.attempt.normalized)} out of 100.` : 'Submitted. Your recruiter will review it.'); done();
      } catch (e) { toast(errorText(e)); submit.removeAttribute('disabled'); }
    });
    box.append(h('div', { class: 'mt-4' }, submit, later));
  })();
}

function downloadIcs(m: Meeting): void {
  const f = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s: string) => s.replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Certainty//Inbox//EN', 'BEGIN:VEVENT', `UID:${m.id}@certainty`, `DTSTAMP:${f(new Date().toISOString())}`,
    `DTSTART:${f(m.startsAt)}`, `DTEND:${f(m.endsAt)}`, `SUMMARY:${esc(m.title)}`, `LOCATION:${esc(m.location)}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const url = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  const a = h('a', { href: url, download: 'interview.ics' }); document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
void field;
