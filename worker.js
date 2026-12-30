// NeuTTS Mini 1 engine worker. All synthesis and voice cloning happen here,
// in the visitor's browser; nothing is uploaded anywhere.
import { MODEL_BASE, CACHE_NAME } from './config.js';

let engine = null;          // Emscripten module instance
let currentVoiceKey = '';   // voice currently loaded via w_voice
const loadedFiles = new Set(); // small files already written into engine FS

const post = (msg, transfer = []) => self.postMessage(msg, transfer);
const status = (text) => post({ t: 'status', text });

function engineError() {
  return new Error(
    engine.ccall('w_error', 'string', [], []) || '语音引擎出错');
}
const call = (fn, types, args) => engine.ccall(fn, 'number', types, args);

// Fetch a model file with progress, using Cache Storage when available so
// repeat visits do not re-download ~130 MB.
async function fetchModel(file) {
  const url = MODEL_BASE + file;
  let cache = null;
  try { cache = await caches.open(CACHE_NAME); } catch { /* private mode */ }
  const hit = cache && await cache.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());

  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`下载 ${file} 失败（HTTP ${res.status}）`);
  }
  const total = Number(res.headers.get('content-length') || 0);
  const reader = res.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    post({ t: 'progress', file, loaded, total });
  }
  const bytes = new Uint8Array(loaded);
  let off = 0;
  for (const p of parts) { bytes.set(p, off); off += p.length; }
  if (cache) {
    try {
      await cache.put(url, new Response(bytes.slice(), {
        headers: { 'content-type': 'application/octet-stream' },
      }));
    } catch { /* quota exceeded: continue without caching */ }
  }
  return bytes;
}

async function loadIntoFs(file, path) {
  engine.FS.writeFile(path, await fetchModel(file), { canOwn: true });
}
function unlink(path) {
  try { engine.FS.unlink(path); } catch { /* already gone */ }
}

async function ensureEngine() {
  if (engine) return;
  status('正在加载语音引擎…');
  const { default: createEngine } = await import('./vendor/neutts/neutts-web.mjs');
  engine = await createEngine({
    onAudio: (pcm) => post({ t: 'audio', a: pcm }, [pcm.buffer]),
  });
  try {
    await loadIntoFs('neutts-backbone-q8_0.gguf', '/b.gguf');
    await loadIntoFs('neutts-decoder-q8_0.gguf', '/d.gguf');
    status('正在启动语音引擎…');
    if (call('w_open', ['string', 'string'], ['/b.gguf', '/d.gguf'])) {
      throw engineError();
    }
  } catch (err) {
    engine = null;
    throw err;
  }
  unlink('/b.gguf');
  unlink('/d.gguf');
}

// Chinese synthesis needs the pronunciation data unpacked into the engine FS.
async function ensureLanguageData(lang) {
  if (lang !== 'zh' || loadedFiles.has('zh')) return;
  const gz = await fetchModel('zh_g2p.bin.gz');
  const raw = await new Response(
    new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer();
  try { engine.FS.mkdir('/data'); } catch { /* already present */ }
  engine.FS.writeFile('/data/zh_g2p.bin', new Uint8Array(raw), { canOwn: true });
  loadedFiles.add('zh');
}

const jobs = {
  // Preload engine + backbone/decoder so the first real job starts faster.
  async warmup({ lang }) {
    await ensureEngine();
    await ensureLanguageData(lang);
    return {};
  },

  // Clone a voice from reference PCM. Returns the .mtv voice file bytes so
  // the page can persist them (IndexedDB) and reuse them on later visits.
  async clone({ pcm, rate, transcript, lang }) {
    await ensureEngine();
    await ensureLanguageData(lang);
    await loadIntoFs('neutts-voice-encoder-q8_0.gguf', '/e.gguf');
    status('正在学习这个声音…（首次克隆要多下载约 49 MB 编码器）');
    const ptr = call('malloc', ['number'], [pcm.length * 4]);
    if (!ptr) throw new Error('内存不足，无法克隆');
    engine.HEAPF32.set(pcm, ptr >> 2);
    let warnings;
    try {
      warnings = call('w_clone',
        ['string', 'number', 'number', 'number', 'string', 'string', 'string'],
        ['/e.gguf', ptr, pcm.length, rate, transcript, lang, '/mine.mtv']);
    } finally {
      call('free', ['number'], [ptr]);
      unlink('/e.gguf');
    }
    if (warnings < 0) throw engineError();
    currentVoiceKey = ''; // force w_voice reload on next speak
    const mtv = engine.FS.readFile('/mine.mtv');
    return { warnings, mtv };
  },

  // Speak `parts` (pre-split by the page) in the given voice.
  // voice: {key, said, lang, mtv?} — mtv bytes for a cloned voice, otherwise
  // the built-in voice file voices/<key>.mtv is fetched.
  async speak({ voice, parts, lang, seed }) {
    await ensureEngine();
    await ensureLanguageData(lang);
    await ensureLanguageData(voice.lang);
    if (currentVoiceKey !== voice.key) {
      const path = '/voice.mtv';
      if (voice.mtv) {
        engine.FS.writeFile(path, new Uint8Array(voice.mtv), { canOwn: true });
      } else if (!loadedFiles.has(voice.key)) {
        await loadIntoFs(`voices/${voice.key}.mtv`, `/${voice.key}.mtv`);
        loadedFiles.add(voice.key);
      }
      const voicePath = voice.mtv ? path : `/${voice.key}.mtv`;
      if (call('w_voice', ['string', 'string', 'string'],
        [voicePath, voice.said, voice.lang])) {
        throw engineError();
      }
      currentVoiceKey = voice.key;
    }
    let cut = 0;
    for (let i = 0; i < parts.length; i++) {
      post({ t: 'part', i, n: parts.length });
      const r = call('w_speak', ['string', 'string', 'number'],
        [parts[i], lang, seed]);
      if (r < 0) throw engineError();
      cut += r;
    }
    return { cut };
  },
};

self.onmessage = async (e) => {
  const { id, job, ...args } = e.data;
  try {
    const result = await jobs[job](args);
    const transfer = result.mtv ? [result.mtv.buffer] : [];
    post({ t: 'done', id, r: result }, transfer);
  } catch (err) {
    post({ t: 'error', id, message: err?.message || String(err) });
  }
};
