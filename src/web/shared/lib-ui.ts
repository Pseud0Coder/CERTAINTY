/* Shared pieces for the question library, trust layer and communications
   screens: modal, fields, status pills, the freshness curve, the consent chip,
   provenance lines and plain-language error text. */
import { h, icon, stamp, type IconName, type MarkState } from './dom.js';

export function modal(title: string, lede: string, wide = true): { scrim: HTMLElement; box: HTMLElement; close: () => void } {
  const scrim = h('div', { class: 'scrim' });
  const box = h('div', { class: wide ? 'modal modal-wide' : 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('h2', { class: 't-view' }, title), lede ? h('p', { class: 't-secondary' }, lede) : '');
  scrim.append(box);
  const close = () => scrim.remove();
  scrim.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Escape') close(); });
  scrim.addEventListener('click', e => { if (e.target === scrim) close(); });
  document.body.append(scrim);
  return { scrim, box, close };
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('div', { class: 'field' }, h('label', {}, label), hint ? h('span', { class: 't-caption' }, hint) : '', control);
}
export function input(type: string, value = '', placeholder = ''): HTMLInputElement {
  return h('input', { type, value, placeholder }) as HTMLInputElement;
}
export function textarea(rows: number, value = '', placeholder = ''): HTMLTextAreaElement {
  const t = h('textarea', { rows: String(rows), placeholder }) as HTMLTextAreaElement;
  t.value = value;
  return t;
}
export function select(options: Array<[string, string]>, value = ''): HTMLSelectElement {
  const s = h('select', {}, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement;
  s.value = value;
  return s;
}
export function button(label: string, cls = 'btn', ico?: IconName): HTMLButtonElement {
  const b = h('button', { class: cls }) as HTMLButtonElement;
  if (ico) b.append(icon(ico));
  b.append(document.createTextNode(label));
  return b;
}

export function pill(text: string, tone: 'ok' | 'warn' | 'bad' | 'plain' = 'plain'): HTMLElement {
  return h('span', { class: `pill-status ${tone === 'plain' ? '' : tone}`.trim() }, h('span', { class: 'dot' }), text);
}

export function chip(text: string): HTMLElement { return h('span', { class: 'chip' }, text); }

/* Weight an answer carries in matching, month by month: full to six months,
   a straight decay to nothing at twelve. Computed from the recording date. */
const WEIGHT = [1, 1, 1, 1, 1, 1, 0.83, 0.67, 0.5, 0.33, 0.17, 0.04];
export function fresh(months: number, opts: { axis?: boolean; small?: boolean } = {}): HTMLElement {
  const bars = h('div', { class: 'fresh-bars', role: 'img', 'aria-label': `${months} months old. Full weight to 6 months, none at 12.` });
  WEIGHT.forEach((w, i) => {
    const m = i + 1;
    const cls = m < Math.ceil(months) ? 'on' : m === Math.ceil(months) ? 'now' : '';
    const bar = h('i', { class: cls });
    bar.style.height = `${Math.max(10, w * 100)}%`;
    bars.append(bar);
  });
  const el = h('div', { class: opts.small ? 'fresh sm' : 'fresh' }, bars);
  if (opts.axis !== false && !opts.small) el.append(h('div', { class: 'fresh-axis' }, h('span', {}, 'now'), h('span', {}, '6 mo'), h('span', {}, '12 mo, out')));
  return el;
}

export function consentChip(label: string): HTMLElement {
  return h('span', { class: 'consent' }, icon('audit', 12), document.createTextNode(label));
}

export function prov(...parts: Array<string | Node>): HTMLElement {
  return h('div', { class: 'prov' }, ...parts.map(p => typeof p === 'string' ? h('span', {}, p) : p));
}

export function machineClaim(label = 'Machine claim'): HTMLElement {
  const t = h('span', { class: 'claim-tag' });
  t.append(document.createTextNode(label));
  return t;
}

export function gate(title: string, text: string, action: HTMLElement): HTMLElement {
  return h('div', { class: 'gate' }, icon('audit', 20), h('div', { class: 'gate-text' }, h('b', {}, title), h('span', {}, text)), action);
}

export function fmtDay(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function fmtDur(s: number | null | undefined): string {
  if (!s && s !== 0) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}
export function word(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' '); }

const ERRORS: Record<string, string> = {
  forbidden: 'Your role cannot do that.', not_found: 'That record was not found.',
  module_not_entitled: 'That module is switched off for your agency.',
  question_not_found: 'That question is no longer in the bank.', transcript_required: 'Add the words of your answer: type or edit the transcript.',
  duration_invalid: 'An answer can be at most 15 minutes.', media_not_uploaded: 'The recording did not upload. Record it again.',
  media_type_unsupported: 'This browser recorded a format we cannot store. Type the answer instead.', media_too_large: 'The recording is over 25 MB. Record a shorter answer.',
  media_storage_unavailable: 'Recording storage is not available right now. You can type the answer instead.',
  pool_not_pending: 'This pool is not waiting for review.', pool_not_active: 'Approve the pool before running it.',
  no_matched_answers: 'That candidate has no published answer close to these questions.',
  name_required: 'Give it a name.', questions_required: 'Add at least one question.', title_required: 'Give it a title.',
  candidate_required: 'Choose a candidate.', url_invalid: 'That address is not allowed. Use a public https address.',
  secret_invalid: 'The signing secret must be at least 12 characters.', name_invalid: 'Give the integration a name of up to 80 characters.',
  provider_invalid: 'Choose a provider from the list.', integration_not_found: 'That integration no longer exists.', integration_disabled: 'That integration is paused.',
  attempts_exhausted: 'That delivery has used all three attempts.',
  invalid_times: 'The end must be after the start.', not_sent: 'The offer has not been sent.',
  password_too_short: 'Use at least 10 characters.', wrong_password: 'The current password is not right.',
  too_large: 'That is too large to send.', bad_json: 'That could not be read.',
};
export function errorText(e: unknown): string {
  const code = String((e as Error)?.message ?? e).split(':')[0] ?? '';
  return ERRORS[code] ?? 'That did not work. Try again.';
}

export function sectionTitle(text: string): HTMLElement { return h('h2', { class: 't-section' }, text); }
export function eyebrow(text: string): HTMLElement { return h('div', { class: 'lb-eyebrow' }, text); }
export function caption(text: string): HTMLElement { return h('div', { class: 'lb-cap' }, text); }
export { stamp };
export type { MarkState };
