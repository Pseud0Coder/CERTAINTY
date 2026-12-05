/* Admin: Settings. Hiring model and timezone for the agency, and the data
   retention sweep. */
import { api } from '../shared/api.js';
import { h, viewHeader, toast, clear } from '../shared/dom.js';
import { field, select, button, errorText } from '../shared/lib-ui.js';

const TIMEZONES = ['UTC', 'Asia/Kolkata', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Singapore', 'Asia/Dubai', 'Australia/Sydney'];

export async function renderSettings(content: HTMLElement, onChange: () => void): Promise<void> {
  clear(content);
  content.append(viewHeader('Settings', 'How this agency hires, and how long records are kept.'));
  const { settings } = await api.get('/api/admin/settings') as { settings: { hiringModel: string; timezone: string; locale: string } };

  const model = select([['agency', 'Agency: submissions to clients'], ['in_house', 'In-house: requisitions and approvals']], settings.hiringModel);
  const tzOptions: Array<[string, string]> = (TIMEZONES.includes(settings.timezone) ? TIMEZONES : [settings.timezone, ...TIMEZONES]).map(t => [t, t]);
  const tz = select(tzOptions, settings.timezone);
  const save = button('Save settings', 'btn btn-primary');
  save.addEventListener('click', async () => {
    save.setAttribute('disabled', 'true');
    try { await api.post('/api/admin/settings', { hiringModel: model.value, timezone: tz.value }); toast('Settings saved.'); onChange(); }
    catch (e) { toast(errorText(e)); }
    save.removeAttribute('disabled');
  });
  content.append(h('section', { class: 'panel w-560 mt-6' }, h('h2', { class: 't-section' }, 'Hiring'),
    field('Hiring model', model, 'Changes the recruiter navigation and the stages candidates move through.'),
    field('Timezone', tz, 'Used for interview scheduling.'), h('div', { class: 'mt-4' }, save)));

  const run = button('Run retention now', 'btn');
  const result = h('p', { class: 't-caption mt-3', role: 'status' });
  run.addEventListener('click', async () => {
    run.setAttribute('disabled', 'true');
    try {
      const r = await api.post('/api/admin/retention/run') as { affected: number; blobsRemoved: number };
      result.textContent = `Done. ${r.affected} expired record${r.affected === 1 ? '' : 's'} removed, ${r.blobsRemoved} orphaned recording${r.blobsRemoved === 1 ? '' : 's'} cleared.`;
    } catch (e) { result.textContent = errorText(e); }
    run.removeAttribute('disabled');
  });
  content.append(h('section', { class: 'panel w-560 mt-6' }, h('h2', { class: 't-section' }, 'Retention'),
    h('p', { class: 't-secondary' }, 'Expired consents and their data are removed on a daily schedule. Run the sweep now to see its effect straight away.'), run, result));
}
