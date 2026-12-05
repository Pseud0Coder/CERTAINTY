/* Candidate: Answers (question library, ADR-0034 to ADR-0036). A library of
   the candidate's own answers: one question, one recording, one transcript,
   one consent each. Private until the candidate publishes; the freshness
   curve shows what each answer is worth in matching. */
import { api } from '../shared/api.js';
import { h, viewHeader, stamp, toast, empty, clear, icon, setWidthPct } from '../shared/dom.js';
import { modal, field, textarea, button, fresh, consentChip, prov, machineClaim, fmtDay, fmtDur, errorText, caption, eyebrow } from '../shared/lib-ui.js';

interface AnswerView {
  id: string; questionId: string; question: string; transcript: string; mediaSha256: string | null; hasMedia: boolean; playable: boolean;
  durationS: number | null; visibility: 'private' | 'role_published'; recordedAt: string; monthsAgo: number; freshnessLabel: string; injectionAttempts: number;
}
interface BankEntry { questionId: string; canonical: string; industry: string; domain: string; topic: string; difficulty: string; answered: boolean; answerId: string | null; freshnessLabel: string | null }
interface HeatRow { kind: string; value: number; confidence: number; answers: number; method: string; selfOnly: boolean }
interface Task { id: string; title: string; body: string; done: boolean }

const SIGNAL_WORD: Record<string, string> = {
  speech_coherence: 'Coherence of the speech', speech_correctness: 'Correctness of the content', speech_verbosity: 'Verbosity',
  eye_movement: 'Eye movement', facial_expression: 'Facial expression', demeanor: 'Demeanor',
};
const MAX_SECONDS = 15 * 60;

export async function renderAnswers(content: HTMLElement): Promise<void> {
  clear(content);
  const record = button('Record an answer', 'btn btn-primary', 'answers');
  const browse = button('Browse questions', 'btn');
  content.append(viewHeader('Your answers',
    'Each answer is one question, one recording and one consent. Everything is private until you publish it, and you can take it back.', [browse, record]));

  let answers: AnswerView[] = []; let bank: BankEntry[] = []; let tasks: Task[] = []; let heat: HeatRow[] = [];
  try {
    [answers, bank, tasks, heat] = await Promise.all([
      api.get('/api/candidate/answers').then((d: { answers: AnswerView[] }) => d.answers),
      api.get('/api/candidate/questions').then((d: { questions: BankEntry[] }) => d.questions),
      api.get('/api/candidate/me').then((d: { tasks: Task[] }) => d.tasks),
      api.get('/api/candidate/heatmap').then((d: { heatmap: HeatRow[] }) => d.heatmap),
    ]);
  } catch (e) { content.append(empty(errorText(e))); return; }
  const refresh = () => renderAnswers(content);
  record.addEventListener('click', () => openRecorder(bank, answers, null, refresh));
  browse.addEventListener('click', () => openBank(bank, q => openRecorder(bank, answers, q, refresh)));

  /* Counts that say what the library is worth right now. */
  const published = answers.filter(a => a.visibility === 'role_published').length;
  const fullWeight = answers.filter(a => a.monthsAgo < 6).length;
  const leaving = answers.filter(a => a.monthsAgo >= 10).length;
  const stats = h('div', { class: 'lb-stats' });
  for (const [l, v] of [['Answers', answers.length], ['Published', published], ['Full weight', fullWeight], ['Leaving matching', leaving]] as Array<[string, number]>) {
    stats.append(h('div', { class: 'lb-stat' }, h('span', { class: 'lb-eyebrow' }, l), h('span', { class: 'lb-statvalue' }, String(v))));
  }
  content.append(stats);

  const asked = tasks.filter(t => !t.done && /^Record video answers/.test(t.title));
  for (const t of asked) {
    const go = button('Answer now', 'btn btn-primary btn-sm');
    go.addEventListener('click', () => openRecorder(bank, answers, null, refresh));
    const lines = t.body.split('\n').filter(l => /^\d+\./.test(l)).map(l => l.replace(/^\d+\.\s*/, ''));
    content.append(h('div', { class: 'lb-ask mt-4' }, icon('arrow'),
      h('div', { class: 'lb-grow' }, h('b', {}, t.title), h('div', { class: 'lb-cap' }, lines.length ? `Asked: ${lines.slice(0, 3).join(' · ')}${lines.length > 3 ? ` and ${lines.length - 3} more` : ''}` : 'Your recruiter asked for fresh answers.')), go));
  }

  /* Filter tabs. */
  type Filter = 'all' | 'published' | 'private' | 'refresh';
  let filter = 'all' as Filter;
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const list = h('div', { class: 'lb-stack mt-4' });
  const paint = () => {
    clear(list);
    const shown = answers.filter(a => filter === 'all' || (filter === 'published' && a.visibility === 'role_published') || (filter === 'private' && a.visibility === 'private') || (filter === 'refresh' && a.monthsAgo >= 6));
    if (!shown.length) list.append(empty(answers.length ? 'Nothing in this view.' : 'You have not recorded any answers yet. Pick a question and answer it in your own time.', answers.length ? undefined : { label: 'Record an answer', fn: () => openRecorder(bank, answers, null, refresh) }));
    for (const a of shown) list.append(answerCard(a, bank, answers, refresh));
  };
  const tabDefs: Array<[Filter, string]> = [['all', `All ${answers.length}`], ['published', `Published ${published}`], ['private', `Private ${answers.length - published}`], ['refresh', `Needs a refresh ${answers.filter(a => a.monthsAgo >= 6).length}`]];
  for (const [id, label] of tabDefs) {
    const t = h('button', { class: 'tab', role: 'tab', 'aria-selected': id === filter ? 'true' : 'false', 'data-filter': id }, label);
    t.addEventListener('click', () => { filter = id; tabs.querySelectorAll('.tab').forEach(x => x.setAttribute('aria-selected', x === t ? 'true' : 'false')); paint(); });
    tabs.append(t);
  }
  paint();

  const aside = h('aside', { class: 'lb-stack' },
    h('section', { class: 'panel' }, h('h2', { class: 't-section' }, 'What happens to an answer'),
      h('div', { class: 'lb-explain' },
        explain('Private by default', 'Only you can see it until you publish it for a role.'),
        explain('Matched by question, not by answer', 'A recruiter’s question finds yours. What you said never changes the match, so a polished answer cannot buy a higher rank.'),
        explain('Fresh for a year', 'Full weight for 6 months, fading to nothing at 12. Your library keeps it after that.'),
        explain('Delete means delete', 'Deleting an answer removes the recording and its transcript.'))));
  const layout = h('div', { class: 'lb-two mt-2' }, h('div', {}, tabs, list), aside);
  content.append(layout);

  content.append(heatSection(heat));
}

function explain(title: string, text: string): HTMLElement {
  return h('div', {}, h('div', { class: 't-body lb-strong' }, title), h('div', { class: 'lb-cap' }, text));
}

function answerCard(a: AnswerView, bank: BankEntry[], answers: AnswerView[], refresh: () => void): HTMLElement {
  const card = h('article', { class: 'panel lb-answer', 'data-answer': a.id });
  const media = h('div', { class: 'lb-video' });
  if (a.playable) {
    const v = h('video', { controls: '', preload: 'metadata', playsinline: '', src: `/api/answers/${a.id}/media`, 'aria-label': `Recording: ${a.question}` }) as HTMLVideoElement;
    v.addEventListener('error', () => { media.replaceChildren(h('div', { class: 'lb-novideo' }, 'No recording on file for this answer. It was added as demo data or the file has been cleared.')); });
    media.append(v);
  } else media.append(h('div', { class: 'lb-novideo' }, a.hasMedia ? 'Recording not available in this demo.' : 'Typed answer. No recording.'));
  const left = h('div', { class: 'lb-answer-media' }, media,
    a.visibility === 'role_published' ? stamp('Published', 'confirmed') : stamp('Private'),
    h('div', { class: 'lb-cap' }, a.visibility === 'role_published' ? 'Recruiters can match it' : 'Only you can see it'));

  const body = h('div', { class: 'lb-answer-body' },
    h('h3', { class: 'lb-serif' }, a.question),
    h('p', { class: 'lb-transcript' }, a.transcript),
    fresh(a.monthsAgo),
    h('div', { class: 'lb-cap' }, `${a.monthsAgo < 6 ? 'Full weight in matching.' : a.monthsAgo < 12 ? 'Fading in matching.' : 'Out of recruiter matching. Kept in your library.'}`),
    prov(
      h('span', {}, icon('answers', 12), document.createTextNode(`Recorded ${fmtDay(a.recordedAt)}${a.durationS ? `, ${fmtDur(a.durationS)}` : ''}`)),
      consentChip('Consent on record: video answer recording and analysis'),
      ...(a.injectionAttempts ? [h('span', {}, `${a.injectionAttempts} instruction-like line${a.injectionAttempts === 1 ? '' : 's'} removed`)] : [])));

  const actions = h('div', { class: 'row gap-2 wrap mt-3' });
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Visibility' });
  const priv = h('button', { class: a.visibility === 'private' ? 'on' : '', 'aria-pressed': String(a.visibility === 'private') }, 'Private');
  const pub = h('button', { class: a.visibility === 'role_published' ? 'on' : '', 'aria-pressed': String(a.visibility === 'role_published') }, 'Published');
  seg.append(priv, pub);
  priv.addEventListener('click', async () => { if (a.visibility === 'private') return; await setVisibility(a, 'private'); refresh(); });
  pub.addEventListener('click', () => { if (a.visibility === 'role_published') return; confirmPublish(a, async () => { await setVisibility(a, 'role_published'); refresh(); }); });
  const rerec = button('Re-record', 'btn btn-sm');
  rerec.addEventListener('click', () => { const q = bank.find(b => b.questionId === a.questionId) ?? null; openRecorder(bank, answers, q, refresh, a.id); });
  const del = button('Delete', 'btn btn-sm btn-ghost danger');
  del.addEventListener('click', async () => {
    if (!confirm('Delete this answer? The recording and its transcript are removed for good.')) return;
    try { await api.del(`/api/candidate/answers/${a.id}`); toast('Answer deleted.'); } catch (e) { toast(errorText(e)); }
    refresh();
  });
  actions.append(seg, rerec, del);
  body.append(actions);
  card.append(left, body);
  return card;
}

async function setVisibility(a: AnswerView, v: 'private' | 'role_published'): Promise<void> {
  try { await api.post(`/api/candidate/answers/${a.id}/visibility`, { visibility: v }); toast(v === 'private' ? 'Answer is private again.' : 'Answer published for recruiters.'); }
  catch (e) { toast(errorText(e)); }
}

function confirmPublish(a: AnswerView, go: () => void): void {
  const { box, close } = modal('Publish this answer?', 'Publishing is your consent to share it. You can switch it back to private at any time.', false);
  box.append(h('ul', { class: 'lb-list' },
    h('li', {}, 'Recruiters at this agency can match the question and play the recording.'),
    h('li', {}, 'They see the transcript and transcript-based reads, labelled as machine claims. Reads of your face and eye movement are never shown to them.'),
    h('li', {}, 'It leaves their matching after 12 months. It stays in your library.')));
  const ok = button('Publish', 'btn btn-primary'); const cancel = button('Not now', 'btn ml-2');
  cancel.addEventListener('click', close); ok.addEventListener('click', () => { close(); go(); });
  box.append(h('div', { class: 'mt-4' }, ok, cancel));
}

function heatSection(heat: HeatRow[]): HTMLElement {
  const sec = h('section', { class: 'lb-selfband mt-8' });
  sec.append(h('div', { class: 'lb-lockline' }, icon('privacy', 14), document.createTextNode('Reads of your answers, for you')),
    h('h3', {}, 'How your answers read'), h('p', { class: 'lb-cap' }, 'Machine signals, computed from your answers. They are claims, not facts, and they never rank you.'));
  if (!heat.length) { sec.append(h('p', {}, 'Record an answer to see how it reads.')); return sec; }
  const grid = h('div', { class: 'lb-heatlist' });
  for (const r of heat) {
    const bar = h('div', { class: 'lb-heatbar' }); const fill = h('i', {}); setWidthPct(fill, Math.round(r.value * 100)); bar.append(fill);
    grid.append(h('div', { class: 'lb-heatrow' },
      h('div', {}, h('div', { class: 'lb-strong' }, SIGNAL_WORD[r.kind] ?? r.kind), h('div', { class: 'lb-cap' }, `${r.answers} answer${r.answers === 1 ? '' : 's'} · ${r.method.split(':')[0]}`)),
      bar, h('b', { class: 'lb-num' }, r.value.toFixed(2)),
      r.selfOnly ? h('span', { class: 'lb-selfonly' }, icon('privacy', 12), document.createTextNode(' Only you can see this')) : h('span', { class: 'lb-cap' }, 'Recruiters see this as a machine claim')));
  }
  sec.append(grid);
  return sec;
}

/* ---------------- choosing a question ---------------- */
function openBank(bank: BankEntry[], pick: (q: BankEntry) => void): void {
  const { box, close } = modal('Question bank', 'Questions for your field. Answer the ones you want recruiters to find you by.');
  const q = h('input', { type: 'search', placeholder: 'Search questions', 'aria-label': 'Search questions' }) as HTMLInputElement;
  const list = h('div', { class: 'lb-banklist' });
  const paint = () => {
    clear(list);
    const needle = q.value.trim().toLowerCase();
    for (const e of bank.filter(x => !needle || x.canonical.toLowerCase().includes(needle) || x.topic.includes(needle) || x.domain.includes(needle))) {
      const row = h('button', { class: 'lb-bankrow', 'data-question': e.questionId },
        h('div', {}, h('div', { class: 't-body' }, e.canonical), h('div', { class: 'lb-cap' }, `${e.industry} · ${e.domain} · ${e.topic} · ${e.difficulty}`)),
        e.answered ? stamp(e.freshnessLabel ?? 'Answered', 'confirmed') : stamp('Not answered yet', 'gap'));
      row.addEventListener('click', () => { close(); pick(e); });
      list.append(row);
    }
    if (!list.childElementCount) list.append(empty('No question matches that search.'));
  };
  q.addEventListener('input', paint); paint();
  box.append(q, list);
  const done = button('Close', 'btn mt-3'); done.addEventListener('click', close); box.append(done);
}

/* ---------------- recording ---------------- */
type Phase = 'choose' | 'record' | 'review';

function openRecorder(bank: BankEntry[], answers: AnswerView[], preset: BankEntry | null, done: () => void, replaces: string | null = null): void {
  const { box, close } = modal('Record an answer', 'One question, in your own time. You review it before anything is saved.');
  let question: BankEntry | null = preset;
  let phase: Phase = preset ? 'record' : 'choose';
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let blob: Blob | null = null;
  let mime = '';
  let seconds = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let recognition: { stop: () => void } | null = null;
  const transcript = textarea(5, '', 'The words of your answer. Speech is transcribed as you talk; edit it before saving.');
  const stop = () => { clearInterval(timer); try { recognition?.stop(); } catch { /* already stopped */ } if (recorder && recorder.state !== 'inactive') try { recorder.stop(); } catch { /* ignore */ } stream?.getTracks().forEach(t => t.stop()); stream = null; };
  const closeAll = () => { stop(); close(); };
  box.querySelector('h2')?.after(h('div', { class: 'lb-steps', 'aria-hidden': 'true' }, 'Question · Record · Review'));
  const body = h('div', { class: 'lb-recbody' });
  box.append(body);

  const draw = () => {
    clear(body);
    if (phase === 'choose') drawChoose(); else if (phase === 'record') drawRecord(); else drawReview();
  };

  function drawChoose(): void {
    const q = h('input', { type: 'search', placeholder: 'Search the question bank', 'aria-label': 'Search questions' }) as HTMLInputElement;
    const list = h('div', { class: 'lb-banklist' });
    const paint = () => {
      clear(list);
      const needle = q.value.trim().toLowerCase();
      for (const e of bank.filter(x => !needle || x.canonical.toLowerCase().includes(needle))) {
        const row = h('button', { class: 'lb-bankrow', 'data-question': e.questionId },
          h('div', {}, h('div', { class: 't-body' }, e.canonical), h('div', { class: 'lb-cap' }, `${e.domain} · ${e.topic}`)), e.answered ? stamp('Answered', 'confirmed') : stamp('New', 'gap'));
        row.addEventListener('click', () => { question = e; phase = 'record'; draw(); });
        list.append(row);
      }
    };
    q.addEventListener('input', paint); paint();
    body.append(q, list);
  }

  function drawRecord(): void {
    body.append(h('div', { class: 'lb-question' }, eyebrow('Your question'), h('p', { class: 'lb-serif' }, question?.canonical ?? '')),
      h('p', { class: 'lb-consent-note' }, icon('privacy', 13),
        document.createTextNode(' By recording you consent to this answer being stored, analysed and, only if you publish it, shown to recruiters. It is private until you publish it.')));
    const preview = h('video', { class: 'lb-preview', muted: '', playsinline: '', autoplay: '', 'aria-label': 'Camera preview' }) as HTMLVideoElement;
    preview.muted = true;
    const status = h('div', { class: 'lb-cap', role: 'status' }, 'Allow the camera and microphone to record, or type your answer instead.');
    const clock = h('span', { class: 'lb-clock' }, '0:00');
    const live = h('span', { class: 'rec', hidden: '' }, 'Recording');
    const start = button('Start recording', 'btn btn-primary', 'answers');
    const finish = button('Stop', 'btn'); finish.setAttribute('hidden', '');
    const typed = button('Type my answer instead', 'btn btn-ghost');
    const cancel = button('Cancel', 'btn btn-ghost ml-2');
    cancel.addEventListener('click', closeAll);
    typed.addEventListener('click', () => { stop(); blob = null; phase = 'review'; draw(); });

    const canRecord = !!(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined';
    if (!canRecord) { start.setAttribute('disabled', 'true'); status.textContent = 'This browser cannot record video. Type your answer instead.'; }

    const finishRecording = () => {
      clearInterval(timer); try { recognition?.stop(); } catch { /* done */ }
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    };
    start.addEventListener('click', async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
      } catch {
        status.textContent = 'The camera or microphone was blocked. Allow access in your browser, or type your answer.'; return;
      }
      preview.srcObject = stream;
      mime = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(m => MediaRecorder.isTypeSupported(m)) ?? '';
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 1_200_000 } : undefined);
      chunks = [];
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = () => {
        blob = new Blob(chunks, { type: (recorder?.mimeType || mime || 'video/webm').split(';')[0] });
        stream?.getTracks().forEach(t => t.stop()); stream = null;
        phase = 'review'; draw();
      };
      recorder.start(1000);
      seconds = 0; start.setAttribute('hidden', ''); finish.removeAttribute('hidden'); live.removeAttribute('hidden'); typed.setAttribute('hidden', '');
      status.textContent = 'Recording. Speak naturally; your words are transcribed as you go.';
      timer = setInterval(() => { seconds++; clock.textContent = fmtDur(seconds); if (seconds >= MAX_SECONDS) finishRecording(); }, 1000);
      const SR = (window as unknown as { SpeechRecognition?: new () => any; webkitSpeechRecognition?: new () => any });
      const Rec = SR.SpeechRecognition ?? SR.webkitSpeechRecognition;
      if (Rec) {
        const r = new Rec(); r.continuous = true; r.interimResults = false; r.lang = navigator.language || 'en-GB';
        r.onresult = (ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => {
          for (let i = ev.resultIndex; i < ev.results.length; i++) { const res = ev.results[i]!; if (res.isFinal) transcript.value = `${transcript.value} ${res[0].transcript}`.trim(); }
        };
        r.onerror = () => { /* the transcript can still be typed in review */ };
        try { r.start(); recognition = r; } catch { recognition = null; }
      }
    });
    finish.addEventListener('click', finishRecording);
    body.append(h('div', { class: 'lb-stage' }, preview, h('div', { class: 'lb-stagebar' }, live, clock)), status, h('div', { class: 'row gap-2 wrap mt-3' }, start, finish, typed, cancel));
  }

  function drawReview(): void {
    body.append(h('div', { class: 'lb-question' }, eyebrow('Your question'), h('p', { class: 'lb-serif' }, question?.canonical ?? '')));
    let url: string | null = null;
    if (blob) {
      url = URL.createObjectURL(blob);
      body.append(h('video', { class: 'lb-preview', controls: '', src: url, playsinline: '', 'aria-label': 'Your recording' }));
    } else body.append(h('p', { class: 'lb-cap' }, 'No recording: this answer is text only.'));
    body.append(field('Transcript', transcript, 'This is what recruiters read and what the reads are computed from. Correct anything the transcription got wrong.'),
      h('p', { class: 'lb-cap' }, replaces ? 'Saving replaces your earlier answer to this question.' : 'Saved as private. You choose when to publish it.'));
    const save = button('Save answer', 'btn btn-primary');
    const again = button('Record again', 'btn ml-2');
    const cancel = button('Discard', 'btn btn-ghost ml-2');
    again.addEventListener('click', () => { if (url) URL.revokeObjectURL(url); blob = null; phase = 'record'; draw(); });
    cancel.addEventListener('click', () => { if (url) URL.revokeObjectURL(url); closeAll(); });
    save.addEventListener('click', async () => {
      if (!transcript.value.trim()) { toast(errorText(new Error('transcript_required'))); return; }
      save.setAttribute('disabled', 'true'); save.textContent = 'Saving…';
      try {
        let mediaRef: { sha256: string; bytes: number; storageRef: string } | undefined;
        if (blob) {
          const dataBase64 = await blobToBase64(blob);
          mediaRef = await api.post('/api/candidate/answers/media', { mime: blob.type || 'video/webm', dataBase64 });
        }
        await api.post('/api/candidate/answers', { questionId: question!.questionId, transcript: transcript.value, durationS: Math.max(1, seconds), ...(mediaRef ? { media: mediaRef } : {}) });
        if (replaces) { try { await api.del(`/api/candidate/answers/${replaces}`); } catch { /* the new answer is saved */ } }
        if (url) URL.revokeObjectURL(url);
        toast('Answer saved. It is private until you publish it.');
        closeAll(); done();
      } catch (e) { toast(errorText(e)); save.removeAttribute('disabled'); save.textContent = 'Save answer'; }
    });
    body.append(h('div', { class: 'mt-4' }, save, again, cancel));
  }

  draw();
  void answers;
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
    fr.onerror = () => reject(new Error('bad_json'));
    fr.readAsDataURL(b);
  });
}
void machineClaim; void caption;
