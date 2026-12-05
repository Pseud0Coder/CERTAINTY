/* Interview toolkit: camera and microphone check, dictation, screen share
   preview and a JavaScript sandbox. Everything here runs in the browser.
   Nothing from this panel is uploaded or recorded; it exists so a candidate
   can rehearse the way a technical round actually runs. The panel is a
   singleton so streams survive the interview view re-rendering each turn. */
import { h, setWidthPct } from '../shared/dom.js';
let panel = null;
let setAnswerFn = () => { };
let sendFn = () => { };
let getAnswerFn = () => '';
let camStream = null;
let screenStream = null;
let meterRaf = 0;
let audioCtx = null;
let recognition = null;
let activeTab = 'media';
const STARTER = `// JavaScript sandbox. console.log shows in Output.
// Example: find two numbers that add up to the target.
function twoSum(nums, target) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const need = target - nums[i];
    if (seen.has(need)) return [seen.get(need), i];
    seen.set(nums[i], i);
  }
  return null;
}
console.log(twoSum([2, 7, 11, 15], 9));
`;
export function interviewTools(opts) {
    setAnswerFn = opts.setAnswer;
    getAnswerFn = opts.getAnswer;
    sendFn = opts.send;
    if (panel)
        return panel;
    const wrap = h('section', { class: 'panel mt-4 it-tools', 'aria-label': 'Interview toolkit' });
    const tabs = h('div', { class: 'tabs', role: 'tablist' });
    const body = h('div', { class: 'it-body' });
    const media = mediaTab();
    const screen = screenTab();
    const code = codeTab();
    const defs = [['media', 'Camera and microphone', media], ['screen', 'Share screen', screen], ['code', 'Code', code]];
    const paint = () => {
        for (const [k, , el] of defs)
            el.hidden = k !== activeTab;
        tabs.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', t.getAttribute('data-tab') === activeTab ? 'true' : 'false'));
    };
    for (const [k, label] of defs) {
        const t = h('button', { class: 'tab', role: 'tab', 'data-tab': k }, label);
        t.addEventListener('click', () => { activeTab = k; paint(); });
        tabs.append(t);
    }
    for (const [, , el] of defs)
        body.append(el);
    wrap.append(h('h2', { class: 't-section' }, 'Interview toolkit'), h('p', { class: 'lb-cap' }, 'Rehearse the setup of a technical round. This panel runs in your browser: nothing here is uploaded or recorded.'), tabs, body);
    paint();
    panel = wrap;
    return wrap;
}
/* ---- camera, microphone, dictation ---- */
function mediaTab() {
    const root = h('div', { class: 'lb-stack', 'data-tool': 'media' });
    const video = h('video', { class: 'lb-preview it-video', muted: '', playsinline: '', autoplay: '', 'aria-label': 'Camera preview', hidden: '' });
    video.muted = true;
    const status = h('p', { class: 'lb-cap', role: 'status' }, 'Turn on the camera and microphone to check your setup.');
    const meter = h('div', { class: 'lb-heatbar it-meter', 'aria-label': 'Microphone level', hidden: '' });
    const level = h('i', {});
    meter.append(level);
    const toggle = h('button', { class: 'btn btn-primary btn-sm' }, 'Turn on camera and microphone');
    const dictate = h('button', { class: 'btn btn-sm' }, 'Dictate my answer');
    dictate.setAttribute('disabled', 'true');
    const Rec = window;
    const SRImpl = Rec.SpeechRecognition ?? Rec.webkitSpeechRecognition;
    if (!SRImpl)
        dictate.setAttribute('title', 'This browser has no speech recognition. Type your answer.');
    const off = () => {
        cancelAnimationFrame(meterRaf);
        void audioCtx?.close();
        audioCtx = null;
        camStream?.getTracks().forEach(t => t.stop());
        camStream = null;
        video.srcObject = null;
        video.hidden = true;
        meter.hidden = true;
        try {
            recognition?.stop();
        }
        catch { /* idle */ }
        recognition = null;
        dictate.textContent = 'Dictate my answer';
        dictate.setAttribute('disabled', 'true');
        toggle.textContent = 'Turn on camera and microphone';
        status.textContent = 'Camera and microphone are off.';
    };
    toggle.addEventListener('click', async () => {
        if (camStream) {
            off();
            return;
        }
        if (!navigator.mediaDevices?.getUserMedia) {
            status.textContent = 'This browser cannot access a camera or microphone.';
            return;
        }
        try {
            camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 }, audio: true });
        }
        catch {
            status.textContent = 'Access was blocked. Allow the camera and microphone in your browser, then try again.';
            return;
        }
        video.srcObject = camStream;
        video.hidden = false;
        meter.hidden = false;
        void video.play().catch(() => { });
        toggle.textContent = 'Turn off';
        status.textContent = 'Camera and microphone are on. Speak to see the level move.';
        if (SRImpl)
            dictate.removeAttribute('disabled');
        audioCtx = new AudioContext();
        const an = audioCtx.createAnalyser();
        an.fftSize = 256;
        audioCtx.createMediaStreamSource(camStream).connect(an);
        const buf = new Uint8Array(an.frequencyBinCount);
        const tick = () => { an.getByteFrequencyData(buf); let sum = 0; for (const v of buf)
            sum += v; setWidthPct(level, Math.min(100, Math.round((sum / buf.length) / 128 * 100))); meterRaf = requestAnimationFrame(tick); };
        tick();
    });
    dictate.addEventListener('click', () => {
        if (!SRImpl)
            return;
        if (recognition) {
            try {
                recognition.stop();
            }
            catch { /* idle */ }
            recognition = null;
            dictate.textContent = 'Dictate my answer';
            return;
        }
        const r = new SRImpl();
        r.continuous = true;
        r.interimResults = false;
        r.lang = navigator.language || 'en-GB';
        r.onresult = e => { for (let i = e.resultIndex; i < e.results.length; i++)
            if (e.results[i].isFinal)
                setAnswerFn(`${getAnswerFn()} ${e.results[i][0].transcript}`.trim()); };
        r.onend = () => { recognition = null; dictate.textContent = 'Dictate my answer'; };
        r.onerror = () => { status.textContent = 'Dictation stopped. Type your answer instead.'; };
        try {
            r.start();
            recognition = r;
            dictate.textContent = 'Stop dictation';
            status.textContent = 'Listening. Your words appear in the answer box; edit them before you send.';
        }
        catch {
            status.textContent = 'Dictation could not start.';
        }
    });
    root.append(video, meter, status, h('div', { class: 'row gap-2' }, toggle, dictate));
    return root;
}
/* ---- screen share preview ---- */
function screenTab() {
    const root = h('div', { class: 'lb-stack', 'data-tool': 'screen' });
    const video = h('video', { class: 'lb-preview it-video', muted: '', playsinline: '', autoplay: '', 'aria-label': 'Screen share preview', hidden: '' });
    video.muted = true;
    const status = h('p', { class: 'lb-cap', role: 'status' }, 'Practise sharing your screen the way a technical round asks for it. The preview is only on your device.');
    const btn = h('button', { class: 'btn btn-primary btn-sm' }, 'Share my screen');
    const stop = () => { screenStream?.getTracks().forEach(t => t.stop()); screenStream = null; video.srcObject = null; video.hidden = true; btn.textContent = 'Share my screen'; };
    btn.addEventListener('click', async () => {
        if (screenStream) {
            stop();
            status.textContent = 'Screen share stopped.';
            return;
        }
        if (!navigator.mediaDevices?.getDisplayMedia) {
            status.textContent = 'This browser cannot share a screen.';
            return;
        }
        try {
            screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        }
        catch {
            status.textContent = 'Screen sharing was cancelled or blocked.';
            return;
        }
        video.srcObject = screenStream;
        video.hidden = false;
        void video.play().catch(() => { });
        btn.textContent = 'Stop sharing';
        status.textContent = 'You are sharing your screen. Close any window you would not show an interviewer.';
        screenStream.getVideoTracks()[0]?.addEventListener('ended', () => { stop(); status.textContent = 'Screen share ended.'; });
    });
    root.append(video, status, btn);
    return root;
}
/* ---- JavaScript sandbox ---- */
function codeTab() {
    const root = h('div', { class: 'lb-stack', 'data-tool': 'code' });
    const editor = h('textarea', { class: 'lb-code it-editor', rows: '12', spellcheck: 'false', 'aria-label': 'Code editor' });
    editor.value = STARTER;
    editor.addEventListener('keydown', e => {
        if (e.key === 'Tab') {
            e.preventDefault();
            const s = editor.selectionStart;
            editor.setRangeText('  ', s, editor.selectionEnd, 'end');
        }
    });
    const out = h('pre', { class: 'code it-output', 'aria-label': 'Output', role: 'log' }, 'Output appears here.');
    const run = h('button', { class: 'btn btn-primary btn-sm' }, 'Run');
    const send = h('button', { class: 'btn btn-sm' }, 'Send to interviewer');
    const note = h('p', { class: 'lb-cap' }, 'JavaScript only. Code runs in an isolated worker with no network and a three second limit.');
    let last = '';
    run.addEventListener('click', async () => {
        run.setAttribute('disabled', 'true');
        out.textContent = 'Running…';
        last = await runSandbox(editor.value);
        out.textContent = last || '(no output)';
        run.removeAttribute('disabled');
    });
    send.addEventListener('click', () => {
        const text = `Here is my solution:\n\n${editor.value.trim()}\n\nOutput:\n${last || '(not run yet)'}`;
        sendFn(text);
    });
    root.append(editor, h('div', { class: 'row gap-2' }, run, send), out, note);
    return root;
}
export function runSandbox(code, limitMs = 3000) {
    return new Promise(resolve => {
        const script = `self.fetch=undefined;self.XMLHttpRequest=undefined;self.WebSocket=undefined;self.EventSource=undefined;self.importScripts=undefined;
const __out=[];
const __fmt=a=>a.map(x=>{if(typeof x==='string')return x;try{return JSON.stringify(x)}catch(e){return String(x)}}).join(' ');
const __push=(...a)=>{if(__out.length<200)__out.push(__fmt(a));};
console.log=__push;console.info=__push;console.warn=__push;console.error=__push;
try{
${code}
}catch(e){__push('Error: '+(e&&e.message?e.message:e));}
self.postMessage({out:__out.join('\\n')});`;
        let url = '';
        let worker;
        try {
            url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
            worker = new Worker(url);
        }
        catch {
            resolve('The sandbox could not start in this browser.');
            return;
        }
        const done = (text) => { clearTimeout(timer); worker.terminate(); URL.revokeObjectURL(url); resolve(text); };
        const timer = setTimeout(() => done(`Stopped after ${limitMs / 1000} seconds. Does the code loop forever?`), limitMs);
        worker.onmessage = e => done(String(e.data.out));
        worker.onerror = e => { e.preventDefault(); done(`Error: ${e.message || 'the code could not run'}`); };
    });
}
