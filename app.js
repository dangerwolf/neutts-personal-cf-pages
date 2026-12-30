// Personal voice-cloning page: record -> clone -> speak, all on-device.
import { MODEL_BASE, CACHE_NAME } from './config.js';
const $ = (id) => document.getElementById(id);
const SAMPLE_RATE = 24000;

const BUILTIN_VOICES = [
  { id: 'wei', name: 'Wei（男声）', lang: 'zh', said: '原子如此微小,以至于这句话末尾的句号处可以' },
  { id: 'mei', name: 'Mei（女声）', lang: 'zh', said: '薄墙不可能长时间抵抗得住一次坚决的' },
  { id: 'hao', name: 'Hao（男声）', lang: 'zh', said: '土耳其三面环海：西面是爱琴海，北面是黑海' },
  { id: 'amelia', name: 'Amelia (female)', lang: 'en', said: 'It is part of the National Underground Railroad Network' },
  { id: 'oscar', name: 'Oscar (male)', lang: 'en', said: 'Bitcoin mining can be done with graphics cards' },
];

const SCRIPTS = {
  zh: [
    '春天，女儿骑着自行车去学校，朋友们在河边吃水果、喝热茶，还唱了几首很好听的歌。',
    '周日早上，爷爷穿着蓝色的旧外套，去市场买了四斤草莓、一条鱼和两把青菜。',
    '昨天下午，我和朋友去图书馆看书，窗外下着小雨，我们喝着热咖啡聊了很久。',
  ],
  en: [
    'Joy usually thought the quiet cheese shop was good, but she found three young goats having lunch by the door.',
    'George enjoys a quiet cup of tea, watching thick white clouds pass over the river while the children sing.',
  ],
};

const WARNING_TEXT = [
  '录音偏短，相似度可能打折，5–8 秒最佳。',
  '录音偏长，合成会变慢。',
  '录音首尾可能有杂音。',
  '',
  '转写文本可能和录音对不上。',
  '录音有背景噪声，克隆声音会带上它。',
  '录音像电话音质，克隆声音也会。',
  '录音有回声，克隆声音会带上它。',
];

let scriptIndex = 0;
let referencePcm = null;   // Float32Array @ 24 kHz, trimmed
let myVoice = null;        // {mtv: ArrayBuffer, transcript, lang, version}
let busy = false;

// ---------- IndexedDB: persist the cloned voice on this device ----------
const idb = {
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('neutts-personal', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('kv').objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('kv', 'readwrite').objectStore('kv').put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },
  async delete(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('kv', 'readwrite').objectStore('kv').delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },
};

// ---------- Worker plumbing ----------
let worker = null;
let jobSeq = 0;
const pending = new Map();
let onAudioChunk = null;
let onPart = null;

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.t === 'audio') onAudioChunk?.(data.a);
    else if (data.t === 'part') onPart?.(data.i, data.n);
    else if (data.t === 'status') setStatus(data.text);
    else if (data.t === 'progress') showProgress(data);
    else if (data.t === 'done' || data.t === 'error') {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      hideProgress();
      if (data.t === 'done') entry.resolve(data.r);
      else entry.reject(new Error(data.message));
    }
  };
  worker.onerror = (e) => {
    for (const entry of pending.values()) {
      entry.reject(new Error('语音引擎在当前浏览器里运行失败：' + (e.message || '未知错误')));
    }
    pending.clear();
    worker.terminate();
    worker = null;
  };
  return worker;
}

function runJob(job, args, transfer = []) {
  const id = ++jobSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ensureWorker().postMessage({ id, job, ...args }, transfer);
  });
}

function stopWorker() {
  // w_speak blocks the worker thread, so cancelling means restarting it.
  // Models come back from Cache Storage, so the restart is cheap.
  worker?.terminate();
  worker = null;
  for (const entry of pending.values()) entry.reject(new Error('已停止'));
  pending.clear();
}

// ---------- Status / progress ----------
function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}
function setCloneStatus(text, isError = false) {
  const el = $('cloneStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
}
function showProgress({ file, loaded, total }) {
  const bar = $('progress');
  bar.classList.remove('hidden');
  if (total > 0) {
    bar.value = Math.round((loaded / total) * 100);
    setStatus(`正在下载 ${file}：${(loaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB（只下一次，之后走缓存）`);
  } else {
    bar.removeAttribute('value');
    setStatus(`正在下载 ${file}：${(loaded / 1048576).toFixed(0)} MB`);
  }
}
function hideProgress() { $('progress').classList.add('hidden'); }

function setBusy(value) {
  busy = value;
  for (const id of ['record', 'uploadBtn', 'otherScript', 'makeVoice', 'speak', 'lang', 'voice']) {
    $(id).disabled = value;
  }
  $('stop').disabled = !value;
  if (!value) refreshCloneButton();
}

// ---------- Audio helpers ----------
function pcmToWavBlob(pcm, rate = SAMPLE_RATE) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const str = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// Trim leading/trailing silence (20 ms windows, keep 100 ms padding).
function trimSilence(pcm, rate) {
  const win = Math.round(rate * 0.02);
  const rms = [];
  for (let i = 0; i + win <= pcm.length; i += win) {
    let s = 0;
    for (let j = i; j < i + win; j++) s += pcm[j] * pcm[j];
    rms.push(Math.sqrt(s / win));
  }
  const peak = Math.max(...rms, 0);
  const threshold = Math.max(0.008, peak * 0.08);
  let first = rms.findIndex((r) => r > threshold);
  let last = rms.length - 1;
  while (last > first && rms[last] <= threshold) last--;
  if (first < 0) return pcm;
  const pad = Math.round(rate * 0.1);
  const start = Math.max(0, first * win - pad);
  const end = Math.min(pcm.length, (last + 1) * win + pad);
  return pcm.slice(start, end);
}

async function decodeToReference(blob, transcriptGuess) {
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    ctx.close();
  }
  const mono = new Float32Array(decoded.length);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }
  const trimmed = trimSilence(mono, SAMPLE_RATE);
  const seconds = trimmed.length / SAMPLE_RATE;
  if (seconds < 2) throw new Error('太短了：请录 5–8 秒清晰语音。');
  if (seconds > 20) throw new Error('超过 20 秒了：请用更短的片段，5–8 秒最佳。');
  referencePcm = trimmed;
  $('clip').src = URL.createObjectURL(pcmToWavBlob(trimmed));
  $('clipBox').classList.remove('hidden');
  if (transcriptGuess) $('transcript').value = transcriptGuess;
  $('clipInfo').textContent =
    `${seconds.toFixed(1)} 秒。回放确认一遍：如果读错了字，改上面的文本或重录。`;
  refreshCloneButton();
}

function refreshCloneButton() {
  $('makeVoice').disabled =
    busy || !referencePcm || !$('consent').checked || !$('transcript').value.trim();
}

// ---------- Voice list ----------
function refreshVoices(selectMine = false) {
  const lang = $('lang').value;
  const options = [];
  if (myVoice) options.push(new Option('我的克隆声音', 'mine'));
  for (const v of BUILTIN_VOICES.filter((v) => v.lang === lang)) {
    options.push(new Option(v.name, v.id));
  }
  $('voice').replaceChildren(...options);
  if (selectMine && myVoice) $('voice').value = 'mine';
  $('exportVoice').disabled = !myVoice;
  $('deleteVoice').disabled = !myVoice;
}

function refreshScript() {
  const lang = $('lang').value;
  $('script').textContent = SCRIPTS[lang][scriptIndex % SCRIPTS[lang].length];
}

// ---------- Recording ----------
let recorder = null;
$('record').onclick = async () => {
  if (recorder) { recorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, channelCount: 1 },
    });
    const chunks = [];
    const scriptAtStart = $('script').textContent;
    recorder = new MediaRecorder(stream);
    const started = Date.now();
    const timer = setInterval(() => {
      $('record').textContent = `■ 停止（${((Date.now() - started) / 1000).toFixed(0)} 秒）`;
    }, 250);
    const autoStop = setTimeout(() => recorder?.state === 'recording' && recorder.stop(), 19000);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      clearInterval(timer);
      clearTimeout(autoStop);
      stream.getTracks().forEach((t) => t.stop());
      const mimeType = recorder.mimeType;
      recorder = null;
      $('record').classList.remove('recording');
      $('record').textContent = '● 重新录音';
      try {
        await decodeToReference(
          new Blob(chunks, { type: mimeType || 'audio/webm' }), scriptAtStart);
        setCloneStatus('');
      } catch (err) {
        setCloneStatus(err.message, true);
      }
    };
    recorder.start();
    $('record').classList.add('recording');
    $('record').textContent = '■ 停止（0 秒）';
  } catch (err) {
    setCloneStatus('无法使用麦克风：' + err.message + '。可以改用上传音频。', true);
  }
};

$('uploadBtn').onclick = () => $('upload').click();
$('upload').onchange = async () => {
  const file = $('upload').files[0];
  if (!file || busy) return;
  try {
    await decodeToReference(file, '');
    setCloneStatus('已读取上传的音频，请在上面填它实际说的话。');
  } catch (err) {
    setCloneStatus('读不了这个音频文件：' + err.message, true);
  }
  $('upload').value = '';
};

$('otherScript').onclick = () => { scriptIndex++; refreshScript(); };
$('consent').onchange = refreshCloneButton;
$('transcript').oninput = refreshCloneButton;
$('lang').onchange = () => { scriptIndex = 0; refreshScript(); refreshVoices(); };

// ---------- Clone ----------
$('makeVoice').onclick = async () => {
  const transcript = $('transcript').value.trim();
  const lang = $('lang').value;
  setBusy(true);
  setCloneStatus('准备中…');
  try {
    const pcmCopy = referencePcm.slice();
    const { warnings, mtv } = await runJob('clone',
      { pcm: pcmCopy, rate: SAMPLE_RATE, transcript, lang }, [pcmCopy.buffer]);
    myVoice = {
      mtv: mtv.buffer.slice(mtv.byteOffset, mtv.byteOffset + mtv.byteLength),
      transcript, lang, version: Date.now(),
    };
    await idb.set('myVoice', myVoice);
    refreshVoices(true);
    const notes = WARNING_TEXT.filter((t, i) => t && (warnings & (1 << i))).join('');
    setCloneStatus('克隆完成，已保存在这台设备上，下次打开直接可用。' + notes);
    setStatus('');
  } catch (err) {
    if (err.message !== '已停止') setCloneStatus('克隆失败：' + err.message, true);
  } finally {
    setBusy(false);
  }
};

$('exportVoice').onclick = () => {
  if (!myVoice) return;
  const blob = new Blob([myVoice.mtv], { type: 'application/octet-stream' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'my-voice.mtv';
  a.click();
  // The transcript travels with the voice; remind the user to keep both.
  setCloneStatus(`已导出声音文件。它的转写文本是「${myVoice.transcript}」（${myVoice.lang}），导入时需要一并填写，请记下来。`);
};

$('importVoiceBtn').onclick = () => $('importVoice').click();
$('importVoice').onchange = async () => {
  const file = $('importVoice').files[0];
  if (!file) return;
  const transcript = prompt('这个声音文件对应的转写文本（录音里实际说的话）：', myVoice?.transcript || '');
  if (!transcript?.trim()) { $('importVoice').value = ''; return; }
  myVoice = {
    mtv: await file.arrayBuffer(),
    transcript: transcript.trim(),
    lang: $('lang').value,
    version: Date.now(),
  };
  await idb.set('myVoice', myVoice);
  refreshVoices(true);
  setCloneStatus('已导入并保存这个声音。');
  $('importVoice').value = '';
};

$('deleteVoice').onclick = async () => {
  if (!confirm('删除保存在这台设备上的克隆声音？')) return;
  myVoice = null;
  await idb.delete('myVoice');
  refreshVoices();
  setCloneStatus('已删除。');
};

// ---------- Speak ----------
function splitText(text, lang) {
  const limit = lang === 'zh' ? 50 : 220;
  const parts = [];
  const push = (piece) => {
    const last = parts.length - 1;
    if (last >= 0 && (parts[last] + piece).length <= limit) parts[last] += piece;
    else parts.push(piece);
  };
  const splitBy = (piece, patterns) => {
    if (piece.length <= limit) return push(piece);
    if (!patterns.length) {
      for (let i = 0; i < piece.length; i += limit) push(piece.slice(i, i + limit));
      return;
    }
    for (const sub of piece.match(patterns[0]) ?? [piece]) {
      splitBy(sub, patterns.slice(1));
    }
  };
  for (const para of text.split(/\n+/)) {
    if (!/[\p{L}\p{N}]/u.test(para)) continue;
    splitBy(para.trim() + ' ', [
      /.+?(?:[.!?…]+["'”’)\]]*\s+|[。！？]+[”’」』）]*|$)/gu,
      /.+?(?:[,;:]\s+|[，、；：]|$)/gu,
      /\S+\s*/gu,
    ]);
  }
  return parts.map((p) => p.trim()).filter((p) => /[\p{L}\p{N}]/u.test(p));
}

let audioCtx = null;
let scheduledSources = [];
let nextStartTime = 0;

function playChunk(pcm) {
  audioCtx ??= new AudioContext({ sampleRate: SAMPLE_RATE });
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const buffer = audioCtx.createBuffer(1, pcm.length, SAMPLE_RATE);
  buffer.copyToChannel(pcm, 0);
  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(audioCtx.destination);
  const startAt = Math.max(audioCtx.currentTime + 0.05, nextStartTime);
  source.start(startAt);
  nextStartTime = startAt + buffer.duration;
  scheduledSources.push(source);
}

function stopPlayback() {
  for (const s of scheduledSources) { try { s.stop(); } catch { /* done */ } }
  scheduledSources = [];
  nextStartTime = 0;
}

$('stop').onclick = () => {
  stopPlayback();
  stopWorker();
  setStatus('已停止。');
};

$('speak').onclick = async () => {
  const text = $('text').value.trim();
  if (!text) { setStatus('先输入要合成的文本。', true); return; }
  const lang = $('lang').value;
  const voiceId = $('voice').value;
  const voice = voiceId === 'mine'
    ? { key: `mine-${myVoice.version}`, said: myVoice.transcript, lang: myVoice.lang, mtv: myVoice.mtv }
    : (() => {
        const v = BUILTIN_VOICES.find((v) => v.id === voiceId);
        return { key: v.id, said: v.said, lang: v.lang };
      })();
  const parts = splitText(text, lang);
  const collected = [];
  let audioSeconds = 0;
  onAudioChunk = (pcm) => {
    collected.push(pcm);
    audioSeconds += pcm.length / SAMPLE_RATE;
    playChunk(pcm);
    setStatus(`合成中… 已生成 ${audioSeconds.toFixed(1)} 秒音频`);
  };
  onPart = (i, n) => { if (n > 1) setStatus(`合成中：第 ${i + 1} / ${n} 段…`); };
  setBusy(true);
  $('download').classList.add('hidden');
  try {
    const { cut } = await runJob('speak', { voice, parts, lang, seed: 42 });
    const total = collected.reduce((s, c) => s + c.length, 0);
    const all = new Float32Array(total);
    let off = 0;
    for (const c of collected) { all.set(c, off); off += c.length; }
    const url = URL.createObjectURL(pcmToWavBlob(all));
    $('player').src = url;
    $('player').classList.remove('hidden');
    const dl = $('download');
    dl.href = url;
    dl.classList.remove('hidden');
    setStatus(`完成，共 ${(total / SAMPLE_RATE).toFixed(1)} 秒。` +
      (cut ? '有片段达到时长上限被截断，建议把长句拆短。' : ''));
  } catch (err) {
    if (err.message !== '已停止') setStatus('合成失败：' + err.message, true);
  } finally {
    onAudioChunk = null;
    onPart = null;
    setBusy(false);
  }
};

// ---------- Init ----------
(async () => {
  refreshScript();
  try {
    myVoice = (await idb.get('myVoice')) || null;
  } catch { myVoice = null; }
  refreshVoices(!!myVoice);
  if (myVoice) {
    setCloneStatus('已载入保存在这台设备上的克隆声音，可以直接在下面合成，或重新克隆覆盖它。');
  }
  // Warm the engine in the background only if the model is already cached;
  // never start an ~80 MB download without a click.
  let cached = false;
  try {
    const cache = await caches.open(CACHE_NAME);
    cached = !!(await cache.match(MODEL_BASE + 'neutts-backbone-q8_0.gguf'));
  } catch { /* Cache Storage unavailable */ }
  if (cached) {
    runJob('warmup', { lang: $('lang').value })
      .then(() => setStatus('引擎就绪。'))
      .catch((err) => setStatus('引擎预加载失败：' + err.message, true));
  } else {
    setStatus('首次合成或克隆时会下载模型（约 80 MB，克隆再加约 49 MB），之后走浏览器缓存。');
  }
})();
