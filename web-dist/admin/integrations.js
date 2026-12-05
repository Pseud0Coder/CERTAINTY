/* Admin: Integrations (ATS webhooks, ADR-0033). Certainty writes into the
   customer's applicant tracking system. Secrets are write-only: after the
   form closes nobody, including the admin, can read them back. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear, icon } from '../shared/dom.js';
import { modal, field, input, select, button, pill, errorText, fmtDateTime, caption } from '../shared/lib-ui.js';
const EVENT_WORD = {
    stage_advanced: 'Stage moved', session_completed: 'Interview completed', compiled_profile: 'Answer reel compiled', test: 'Test event',
};
const PROVIDER_WORD = { generic: 'Generic webhook', greenhouse: 'Greenhouse', lever: 'Lever' };
export async function renderIntegrations(content) {
    clear(content);
    const add = button('Add an integration', 'btn btn-primary', 'plus');
    add.addEventListener('click', () => showAdd(() => renderIntegrations(content)));
    content.append(viewHeader('Integrations', 'Send stage moves, completed interviews and compiled answer reels into your applicant tracking system, signed so the receiver can check they came from Certainty.', [add]));
    let integrations = [];
    let deliveries = [];
    try {
        integrations = (await api.get('/api/admin/ats')).integrations;
        deliveries = (await api.get('/api/admin/ats/deliveries')).deliveries;
    }
    catch (e) {
        content.append(empty(errorText(e)));
        return;
    }
    const grid = h('div', { class: 'lb-two' });
    const left = h('div', { class: 'lb-stack' });
    if (!integrations.length)
        left.append(empty('No integrations yet. Add one to start sending events.', { label: 'Add an integration', fn: () => showAdd(() => renderIntegrations(content)) }));
    for (const i of integrations) {
        const panel = h('section', { class: 'panel' });
        panel.append(h('div', { class: 'panel-head' }, h('h2', { class: 't-section' }, i.name), i.active ? stamp('Sending', 'confirmed') : stamp('Paused', 'gap')));
        const kv = h('dl', { class: 'kv' }, h('dt', {}, 'Provider'), h('dd', {}, PROVIDER_WORD[i.provider] ?? i.provider), h('dt', {}, 'Address'), h('dd', { class: 'lb-break' }, i.url), h('dt', {}, 'Signing secret'), h('dd', {}, icon('privacy', 13), document.createTextNode(' Write only. It cannot be viewed again.')));
        const last = deliveries.find(d => d.integrationId === i.id);
        kv.append(h('dt', {}, 'Last delivery'), h('dd', {}, last ? `${fmtDateTime(last.lastAttemptAt ?? last.createdAt)}, ${statusWord(last)}` : 'None yet'));
        panel.append(kv);
        const test = button('Send a test', 'btn btn-sm');
        test.addEventListener('click', async () => {
            test.setAttribute('disabled', 'true');
            try {
                const r = await api.post(`/api/admin/ats/${i.id}/test`);
                toast(r.delivery.status === 'delivered' ? 'Test delivered.' : 'The test was sent but the receiver did not accept it. See the log below.');
            }
            catch (e) {
                toast(errorText(e));
            }
            await renderIntegrations(content);
        });
        const toggle = button(i.active ? 'Pause' : 'Resume', 'btn btn-sm');
        toggle.addEventListener('click', async () => { try {
            await api.post(`/api/admin/ats/${i.id}/active`, { active: !i.active });
        }
        catch (e) {
            toast(errorText(e));
        } await renderIntegrations(content); });
        const del = button('Remove', 'btn btn-sm btn-ghost danger');
        del.addEventListener('click', async () => {
            if (!confirm(`Remove ${i.name}? Delivery history for it will no longer be listed.`))
                return;
            try {
                await api.del(`/api/admin/ats/${i.id}`);
                toast('Integration removed.');
            }
            catch (e) {
                toast(errorText(e));
            }
            await renderIntegrations(content);
        });
        panel.append(h('div', { class: 'row gap-2 mt-4' }, test, toggle, del));
        left.append(panel);
    }
    const log = h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', { class: 't-section' }, 'Deliveries'), caption('Every attempt is kept. Three tries at most.')));
    if (!deliveries.length)
        log.append(empty('Nothing has been sent yet.'));
    else {
        const t = h('table', { class: 'lb-table' }, h('thead', {}, h('tr', {}, ...['When', 'Event', 'Result', 'Tries', ''].map(x => h('th', {}, x)))));
        const body = h('tbody', {});
        for (const d of deliveries.slice(0, 40)) {
            const tone = d.status === 'delivered' ? 'ok' : d.status === 'failed' ? 'bad' : 'warn';
            const row = h('tr', {}, h('td', { class: 'num' }, fmtDateTime(d.lastAttemptAt ?? d.createdAt)), h('td', {}, EVENT_WORD[d.event] ?? d.event, d.error ? h('div', { class: 'lb-cap' }, d.error) : ''), h('td', {}, pill(statusWord(d), tone)), h('td', { class: 'num' }, `${d.attempts} of 3`));
            const act = h('td', {});
            if (d.status !== 'delivered' && d.attempts < 3) {
                const retry = button('Retry now', 'btn btn-sm');
                retry.addEventListener('click', async () => { try {
                    await api.post(`/api/admin/ats/deliveries/${d.id}/retry`);
                }
                catch (e) {
                    toast(errorText(e));
                } await renderIntegrations(content); });
                act.append(retry);
            }
            row.append(act);
            body.append(row);
        }
        t.append(body);
        log.append(h('div', { class: 'sheetwrap mt-4' }, h('div', { class: 'table-scroll' }, t)));
    }
    left.append(log);
    const right = h('aside', { class: 'lb-stack' }, h('section', { class: 'panel' }, h('h2', { class: 't-section' }, 'What leaves, exactly'), h('p', { class: 't-secondary' }, 'Each event is a projection, checked against the client-facing contract before it is signed. Compensation and internal fields cannot leave, and an event that fails the check is not sent at all.'), h('ul', { class: 'lb-list' }, ...['Stage moved: the candidate, the new stage, who moved it.', 'Interview completed: the question and answer blocks and the identity verdict.', 'Answer reel compiled: each answer with its recording date and consent.'].map(x => h('li', {}, x)))), h('section', { class: 'panel' }, h('h2', { class: 't-section' }, 'Addresses we refuse'), h('p', { class: 't-secondary' }, 'Private, internal and metadata addresses are never called, and neither are redirects. Use a public https address.')));
    grid.append(left, right);
    content.append(grid);
}
function statusWord(d) {
    if (d.status === 'delivered')
        return `Delivered${d.responseStatus ? ` ${d.responseStatus}` : ''}`;
    if (d.status === 'failed')
        return d.attempts >= 3 ? 'Failed, no tries left' : 'Failed';
    if (d.status === 'skipped')
        return 'Not sent';
    return d.status.charAt(0).toUpperCase() + d.status.slice(1);
}
function showAdd(done) {
    const { box, close } = modal('Add an integration', 'Certainty will POST signed JSON to this address. The secret is stored once and never shown again.');
    const name = input('text', '', 'Greenhouse, production');
    const provider = select([['generic', 'Generic webhook'], ['greenhouse', 'Greenhouse'], ['lever', 'Lever']], 'generic');
    const url = input('url', '', 'https://hooks.example.com/certainty');
    const secret = input('password', '', 'At least 12 characters');
    box.append(field('Name', name), field('Provider', provider, 'A label for your own reference. The payload shape is the same.'), field('Address', url, 'A public https address.'), field('Signing secret', secret, 'Used to sign each delivery. Write only.'));
    const save = button('Save integration', 'btn btn-primary');
    const cancel = button('Cancel', 'btn ml-2');
    cancel.addEventListener('click', close);
    save.addEventListener('click', async () => {
        save.setAttribute('disabled', 'true');
        try {
            await api.post('/api/admin/ats', { name: name.value, provider: provider.value, url: url.value, secret: secret.value });
            close();
            toast('Integration saved.');
            done();
        }
        catch (e) {
            toast(errorText(e));
            save.removeAttribute('disabled');
        }
    });
    box.append(h('div', { class: 'mt-4' }, save, cancel));
    name.focus();
}
