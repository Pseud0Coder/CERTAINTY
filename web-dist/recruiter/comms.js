/* Recruiter: Messages and Meetings (ADR-0024). Templates in English and
   Arabic, a queue that fails closed when no transport is configured, and
   interviews with an ICS file for every meeting. */
import { api } from '../shared/api.js';
import { h, viewHeader, toast, empty, clear } from '../shared/dom.js';
import { modal, field, input, textarea, select, button, pill, fmtDateTime, errorText, caption, word } from '../shared/lib-ui.js';
const TEMPLATES = [
    ['application_received', 'Application received'], ['screening_invite', 'Screening invite'], ['interview_invite', 'Interview invite'],
    ['assessment_invite', 'Assessment invite'], ['offer_sent', 'Offer sent'], ['rejection', 'Rejection'], ['document_request', 'Document request'], ['status_update', 'Status update'],
];
const MSG_TONE = { sent: 'ok', queued: 'warn', failed: 'bad', received: 'plain', escalated: 'bad' };
async function candidates() { return (await api.get('/api/recruiter/pipeline')).candidates; }
const candSelect = (cs) => select(cs.map(c => [c.id, c.name]), cs[0]?.id ?? '');
export async function renderMessages(content) {
    clear(content);
    const compose = button('New message', 'btn btn-primary', 'plus');
    const inbound = button('Record a reply', 'btn');
    const send = button('Send queued', 'btn');
    content.append(viewHeader('Messages', 'Templated messages to candidates in English or Arabic. With no email transport connected, messages stay queued and the candidate reads them in their Inbox.', [inbound, send, compose]));
    let messages = [];
    let cs = [];
    try {
        [messages, cs] = await Promise.all([api.get('/api/messages').then((d) => d.messages), candidates()]);
    }
    catch (e) {
        content.append(empty(errorText(e)));
        return;
    }
    const refresh = () => renderMessages(content);
    const name = (id) => cs.find(c => c.id === id)?.name ?? 'Candidate';
    compose.addEventListener('click', () => showCompose(cs, refresh));
    inbound.addEventListener('click', () => showInbound(cs, refresh));
    send.addEventListener('click', async () => {
        send.setAttribute('disabled', 'true');
        try {
            const r = await api.post('/api/messages/send');
            toast(r.provider ? `${r.sent} sent, ${r.failed} failed.` : `No email transport is connected, so ${r.queued} message${r.queued === 1 ? ' stays' : 's stay'} queued. Candidates can read them in their Inbox.`);
        }
        catch (e) {
            toast(errorText(e));
        }
        refresh();
    });
    if (!messages.length) {
        content.append(empty('No messages yet.', { label: 'New message', fn: () => showCompose(cs, refresh) }));
        return;
    }
    const table = h('table', { class: 'lb-table', 'data-table': 'messages' }, h('thead', {}, h('tr', {}, ...['When', 'Candidate', 'Message', 'Status', ''].map(x => h('th', {}, x)))));
    const body = h('tbody', {});
    for (const m of messages) {
        const esc = button('Escalate', 'btn btn-sm');
        esc.addEventListener('click', async () => {
            const reason = prompt('Why does this need a person?', 'Candidate asked a question that needs a human answer.');
            if (!reason)
                return;
            try {
                await api.post(`/api/messages/${m.id}/escalate`, { reason });
                toast('Escalated.');
            }
            catch (e) {
                toast(errorText(e));
            }
            refresh();
        });
        body.append(h('tr', { 'data-message': m.id }, h('td', { class: 'num' }, fmtDateTime(m.createdAt)), h('td', {}, name(m.candidateId), caption(`${m.direction === 'in' ? 'Received' : 'Sent'} · ${m.channel} · ${m.locale}`)), h('td', {}, h('b', {}, m.subject || '(no subject)'), caption(m.body.slice(0, 140) + (m.body.length > 140 ? '…' : ''))), h('td', {}, pill(word(m.status), MSG_TONE[m.status] ?? 'plain'), m.escalationReason ? caption(m.escalationReason) : ''), h('td', {}, m.direction === 'in' && m.status !== 'escalated' ? esc : '')));
    }
    table.append(body);
    content.append(h('div', { class: 'sheetwrap mt-6' }, h('div', { class: 'table-scroll' }, table)));
}
function showCompose(cs, done) {
    const { box, close } = modal('New message', 'Pick a template; the candidate’s name and role are filled in. Edit the subject or body to override it.');
    const who = candSelect(cs);
    const tpl = select(TEMPLATES, 'status_update');
    const channel = select([['email', 'Email'], ['sms', 'SMS'], ['whatsapp', 'WhatsApp']], 'email');
    const locale = select([['en', 'English'], ['ar', 'Arabic']], 'en');
    const role = input('text', '', 'Role, for example Senior Engineer');
    const link = input('text', '', 'Link, if the template uses one');
    const subject = input('text', '', 'Subject (optional override)');
    const text = textarea(4, '', 'Body (optional override)');
    box.append(field('Candidate', who), h('div', { class: 'row gap-3 wrap' }, field('Template', tpl), field('Channel', channel), field('Language', locale)), field('Role', role), field('Link', link), field('Subject', subject), field('Body', text));
    const go = button('Queue message', 'btn btn-primary');
    const cancel = button('Cancel', 'btn ml-2');
    cancel.addEventListener('click', close);
    go.addEventListener('click', async () => {
        go.setAttribute('disabled', 'true');
        try {
            await api.post('/api/messages', { candidateId: who.value, template: tpl.value, channel: channel.value, locale: locale.value, vars: { role: role.value, link: link.value }, subject: subject.value || undefined, body: text.value || undefined });
            close();
            toast('Message queued.');
            done();
        }
        catch (e) {
            toast(errorText(e));
            go.removeAttribute('disabled');
        }
    });
    box.append(h('div', { class: 'mt-4' }, go, cancel));
}
function showInbound(cs, done) {
    const { box, close } = modal('Record a reply', 'Log a reply a candidate sent you elsewhere. Messages that look like a complaint or a legal question are flagged for a person.');
    const who = candSelect(cs);
    const channel = select([['email', 'Email'], ['sms', 'SMS'], ['whatsapp', 'WhatsApp']], 'email');
    const text = textarea(5, '', 'What they wrote');
    box.append(field('From', who), field('Channel', channel), field('Message', text));
    const go = button('Record reply', 'btn btn-primary');
    const cancel = button('Cancel', 'btn ml-2');
    cancel.addEventListener('click', close);
    go.addEventListener('click', async () => {
        try {
            await api.post('/api/messages/inbound', { candidateId: who.value, channel: channel.value, body: text.value });
            close();
            toast('Reply recorded.');
            done();
        }
        catch (e) {
            toast(errorText(e));
        }
    });
    box.append(h('div', { class: 'mt-4' }, go, cancel));
}
/* ---------------- Meetings ---------------- */
export async function renderMeetings(content, timezone) {
    clear(content);
    const add = button('Schedule an interview', 'btn btn-primary', 'plus');
    content.append(viewHeader('Meetings', 'Interviews, screenings and assessments on the calendar. Every meeting has an ICS file.', [add]));
    let meetings = [];
    let cs = [];
    try {
        [meetings, cs] = await Promise.all([api.get('/api/meetings').then((d) => d.meetings), candidates()]);
    }
    catch (e) {
        content.append(empty(errorText(e)));
        return;
    }
    const refresh = () => renderMeetings(content, timezone);
    add.addEventListener('click', () => showSchedule(cs, timezone, refresh));
    if (!meetings.length) {
        content.append(empty('Nothing is scheduled.', { label: 'Schedule an interview', fn: () => showSchedule(cs, timezone, refresh) }));
        return;
    }
    const name = (id) => cs.find(c => c.id === id)?.name ?? 'Candidate';
    const table = h('table', { class: 'lb-table', 'data-table': 'meetings' }, h('thead', {}, h('tr', {}, ...['When', 'Candidate', 'Where', 'Status', ''].map(x => h('th', {}, x)))));
    const body = h('tbody', {});
    for (const m of meetings.sort((a, b) => a.startsAt.localeCompare(b.startsAt))) {
        const tone = m.status === 'confirmed' ? 'ok' : m.status === 'cancelled' ? 'bad' : m.status === 'completed' ? 'plain' : 'warn';
        const acts = h('div', { class: 'row gap-2 wrap' });
        const act = (label, fn, cls = 'btn btn-sm') => { const b = button(label, cls); b.addEventListener('click', async () => { try {
            await fn();
        }
        catch (e) {
            toast(errorText(e));
        } refresh(); }); acts.append(b); };
        if (m.status === 'proposed' || m.status === 'rescheduled')
            act('Confirm', async () => { await api.post(`/api/meetings/${m.id}/confirm`); toast('Confirmed.'); });
        if (!['cancelled', 'completed'].includes(m.status)) {
            act('Reschedule', async () => { const s = prompt('New start (YYYY-MM-DD HH:MM, UTC)', m.startsAt.slice(0, 16).replace('T', ' ')); if (!s)
                return; const start = new Date(s.replace(' ', 'T') + ':00Z'); if (Number.isNaN(start.getTime())) {
                toast('That date was not understood.');
                return;
            } const len = Date.parse(m.endsAt) - Date.parse(m.startsAt); await api.post(`/api/meetings/${m.id}/reschedule`, { startsAt: start.toISOString(), endsAt: new Date(start.getTime() + len).toISOString(), note: 'Rescheduled by recruiter' }); toast('Rescheduled. The candidate sees the new time.'); });
            act('Complete', async () => { await api.post(`/api/meetings/${m.id}/complete`); });
            act('Cancel', async () => { if (!confirm('Cancel this meeting?'))
                return; await api.post(`/api/meetings/${m.id}/cancel`, { note: 'Cancelled by recruiter' }); }, 'btn btn-sm btn-ghost danger');
        }
        const ics = button('ICS', 'btn btn-sm');
        ics.addEventListener('click', async () => { try {
            const d = await api.get(`/api/meetings/${m.id}`);
            const url = URL.createObjectURL(new Blob([d.ics], { type: 'text/calendar' }));
            const a = h('a', { href: url, download: 'interview.ics' });
            document.body.append(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
        }
        catch (e) {
            toast(errorText(e));
        } });
        acts.append(ics);
        body.append(h('tr', { 'data-meeting': m.id }, h('td', { class: 'num' }, fmtDateTime(m.startsAt), caption(`to ${new Date(m.endsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} · ${m.timezone}`)), h('td', {}, name(m.candidateId), caption(word(m.kind))), h('td', {}, m.location || 'Not set'), h('td', {}, pill(word(m.status), tone)), h('td', {}, acts)));
    }
    table.append(body);
    content.append(h('div', { class: 'sheetwrap mt-6' }, h('div', { class: 'table-scroll' }, table)));
}
function showSchedule(cs, timezone, done) {
    const { box, close } = modal('Schedule an interview', 'Pick a candidate and a time, or suggest slots from the hours you are free. Times are in UTC.');
    const who = candSelect(cs);
    const kind = select([['interview', 'Interview'], ['screening', 'Screening'], ['assessment', 'Assessment']], 'interview');
    const date = input('date', new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10));
    const from = input('time', '09:00');
    const to = input('time', '12:00');
    const dur = select([['30', '30 minutes'], ['45', '45 minutes'], ['60', '60 minutes']], '45');
    const slotsBox = h('div', { class: 'lb-slots' });
    let start = '';
    let end = '';
    const startEl = input('datetime-local');
    const where = input('text', '', 'Video link or address');
    const suggest = button('Suggest slots', 'btn btn-sm');
    suggest.addEventListener('click', async () => {
        clear(slotsBox);
        try {
            const d = await api.post('/api/scheduling/slots', { durationMinutes: Number(dur.value), limit: 8, windows: [{ date: date.value, start: from.value, end: to.value }] });
            if (!d.slots.length)
                slotsBox.append(caption('No slots fit in that window.'));
            for (const iso of d.slots) {
                const b = button(new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC', 'btn btn-sm');
                b.addEventListener('click', () => { start = iso; end = new Date(Date.parse(iso) + Number(dur.value) * 60000).toISOString(); startEl.value = iso.slice(0, 16); slotsBox.querySelectorAll('button').forEach(x => x.classList.toggle('btn-primary', x === b)); });
                slotsBox.append(b);
            }
        }
        catch (e) {
            toast(errorText(e));
        }
    });
    box.append(field('Candidate', who), h('div', { class: 'row gap-3 wrap' }, field('Kind', kind), field('Length', dur)), h('div', { class: 'row gap-3 wrap' }, field('Date', date), field('From (UTC)', from), field('To (UTC)', to)), suggest, slotsBox, field('Or set the start time (UTC)', startEl), field('Location', where, `Meeting timezone: ${timezone}`));
    const go = button('Create meeting', 'btn btn-primary');
    const cancel = button('Cancel', 'btn ml-2');
    cancel.addEventListener('click', close);
    go.addEventListener('click', async () => {
        if (startEl.value) {
            start = new Date(startEl.value + ':00Z').toISOString();
            end = new Date(Date.parse(start) + Number(dur.value) * 60000).toISOString();
        }
        if (!start) {
            toast('Pick a slot or set a start time.');
            return;
        }
        go.setAttribute('disabled', 'true');
        try {
            await api.post('/api/meetings', { candidateId: who.value, kind: kind.value, startsAt: start, endsAt: end, location: where.value, timezone });
            close();
            toast('Meeting created as proposed. Confirm it when the candidate agrees.');
            done();
        }
        catch (e) {
            toast(errorText(e));
            go.removeAttribute('disabled');
        }
    });
    box.append(h('div', { class: 'mt-4' }, go, cancel));
}
