/* Candidate: Privacy. The consents they have given and can withdraw, a copy
   of their data, and erasure. GDPR rights are first-class, not buried. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear } from '../shared/dom.js';
import { modal, button, pill, fmtDay, errorText, caption } from '../shared/lib-ui.js';
export async function renderPrivacy(content) {
    clear(content);
    content.append(viewHeader('Privacy', 'What you have agreed to, a copy of your data, and the right to be erased.'));
    let consents = [];
    try {
        consents = (await api.get('/api/candidate/consents')).consents;
    }
    catch (e) {
        content.append(empty(errorText(e)));
        return;
    }
    const panel = h('section', { class: 'panel mt-6', 'aria-label': 'Consents' }, h('h2', { class: 't-section' }, 'Your consents'), h('p', { class: 't-secondary' }, 'Each recording and interview is captured under a consent you gave. Withdraw one and what it covers stops being used.'));
    if (!consents.length)
        panel.append(empty('You have not given any consents.'));
    for (const c of consents) {
        const row = h('div', { class: 'srow', 'data-consent': c.id }, h('div', {}, h('div', { class: 't-body' }, c.scope), caption(`Given ${fmtDay(c.grantedAt)} · kept ${c.retention}${c.withdrawnAt ? ` · withdrawn ${fmtDay(c.withdrawnAt)}` : ''}`)));
        if (c.active) {
            const w = button('Withdraw', 'btn btn-sm');
            w.addEventListener('click', async () => {
                if (!confirm('Withdraw this consent? The recordings and sessions it covers stop being shared.'))
                    return;
                try {
                    await api.post(`/api/consents/${c.id}/withdraw`);
                    toast('Consent withdrawn.');
                }
                catch (e) {
                    toast(errorText(e));
                }
                await renderPrivacy(content);
            });
            row.append(h('div', { class: 'row gap-2' }, pill('Active', 'ok'), w));
        }
        else
            row.append(pill('Withdrawn', 'bad'));
        panel.append(row);
    }
    content.append(panel);
    const exportBtn = button('Download my data', 'btn');
    exportBtn.addEventListener('click', async () => {
        try {
            const data = await api.get('/api/gdpr/export');
            const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
            const a = h('a', { href: url, download: 'my-certainty-data.json' });
            document.body.append(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            toast('Your data was downloaded.');
        }
        catch (e) {
            toast(errorText(e));
        }
    });
    content.append(h('section', { class: 'panel mt-6' }, h('h2', { class: 't-section' }, 'Your data'), h('p', { class: 't-secondary' }, 'A JSON file with your profile, documents, sessions, answers and consents.'), exportBtn));
    const erase = button('Erase my account and data', 'btn danger');
    erase.addEventListener('click', () => {
        const { box, close } = modal('Erase everything?', 'This removes your profile, CV, answers, recordings, sessions and login. It cannot be undone.', false);
        const typed = h('input', { type: 'text', placeholder: 'Type ERASE to confirm', 'aria-label': 'Type ERASE to confirm' });
        const go = button('Erase permanently', 'btn btn-primary');
        go.setAttribute('disabled', 'true');
        typed.addEventListener('input', () => { if (typed.value.trim() === 'ERASE')
            go.removeAttribute('disabled');
        else
            go.setAttribute('disabled', 'true'); });
        const cancel = button('Cancel', 'btn ml-2');
        cancel.addEventListener('click', close);
        go.addEventListener('click', async () => {
            go.setAttribute('disabled', 'true');
            try {
                await api.post('/api/gdpr/erase', {});
                await api.post('/api/auth/logout');
                location.href = '/login';
            }
            catch (e) {
                toast(errorText(e));
                go.removeAttribute('disabled');
            }
        });
        box.append(typed, h('div', { class: 'mt-4' }, go, cancel));
    });
    content.append(h('section', { class: 'panel mt-6' }, h('h2', { class: 't-section' }, 'Erase my account'), h('p', { class: 't-secondary' }, 'You can ask for everything Certainty holds about you to be deleted.'), erase));
    void stamp;
}
