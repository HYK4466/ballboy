/* Reads the sound of a match video inside the browser and turns it into a loudness curve.
 *
 * ffmpeg.wasm reads the picked file in slices (nothing is uploaded and the whole file is never in
 * memory) and returns 8 kHz mono sound with everything below 1 kHz filtered out, 10 minutes at a time.
 * We keep only the loudness of every 10 ms (the "envelope"), which is all the detector needs.
 *
 * If phones turn out too slow (see ballboy-test/), replace this file with an mp4box.js + WebCodecs
 * version that has the same exports. Nothing else needs to change. */
import { FFmpeg } from "../../vendor/ffmpeg/ffmpeg/index.js";

export const ENVELOPE_VERSION = 1;  // bump when the envelope changes, so saved analyses are redone
export const FPS = 100;             // envelope frames per second (10 ms each)
const RATE = 8000;                  // sound samples per second asked from ffmpeg
const FRAME = RATE / FPS;
const PART_SEC = 600;               // read 10 minutes at a time: small memory, steady progress
const HIGHPASS_HZ = 1000;           // keep the "pop" of a hit, drop footsteps and voices
const CORE_SOURCES = [              // tried in order; the CDN is only a fallback
  new URL("../../vendor/ffmpeg/core/", import.meta.url).href,
  "https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/",
];

/** Errors carry a code the page turns into a friendly message. */
export class ExtractError extends Error {
  constructor(code, detail) { super(code + (detail ? ": " + detail : "")); this.code = code; }
}

/* ---------- engine (downloaded once, then cached by the browser) ---------- */
const engine = { ff: null, loading: null, got: 0, total: 0, listeners: new Set() };
const logTail = [];

async function fetchBlobURL(url, type, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !res.body.getReader) {
    const b = await res.blob();
    onBytes(b.size, total);
    return URL.createObjectURL(new Blob([b], { type }));
  }
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.byteLength;
    onBytes(got, total);
  }
  return URL.createObjectURL(new Blob(parts, { type }));
}

async function startEngine() {
  let lastError;
  for (const base of CORE_SOURCES) {
    try {
      const coreURL = await fetchBlobURL(base + "ffmpeg-core.js", "text/javascript", () => {});
      const wasmURL = await fetchBlobURL(base + "ffmpeg-core.wasm", "application/wasm", (got, total) => {
        engine.got = got;
        engine.total = total >= got ? total : 0;  // a compressed download reports a smaller total
        engine.listeners.forEach((fn) => fn(engine.got, engine.total));
      });
      const ff = new FFmpeg();
      ff.on("log", ({ message }) => {
        logTail.push(message);
        if (logTail.length > 40) logTail.shift();
        if (engine.onLog) engine.onLog(message);
      });
      await ff.load({ coreURL, wasmURL });
      engine.ff = ff;
      return ff;
    } catch (e) { lastError = e; }
  }
  throw new ExtractError("engine", lastError && lastError.message);
}

/** Start downloading the engine now (e.g. when the page opens). Safe to call many times. */
export function loadEngine() {
  if (engine.ff) return Promise.resolve(engine.ff);
  if (!engine.loading) engine.loading = startEngine().catch((e) => { engine.loading = null; throw e; });
  return engine.loading;
}

/** Stop whatever ffmpeg is doing. The next analysis restarts the engine (from the browser cache). */
export function cancel() {
  if (engine.ff) engine.ff.terminate();
  engine.ff = null;
  engine.loading = null;
}

/* ---------- analysis ---------- */
let runCount = 0;

/**
 * Read a video file's details and its loudness curve.
 * @param {File} file
 * @param {{onStage?: (stage: "engine"|"probe"|"sound") => void,
 *          onProgress?: (p: {stage: string, fraction: number, got?: number, total?: number}) => void}} [cb]
 * @returns {Promise<{info: object, env: Float32Array, fps: number, envelopeVersion: number, readSeconds: number}>}
 */
export async function analyzeFile(file, cb = {}) {
  const stage = (s) => cb.onStage && cb.onStage(s);
  const progress = (p) => cb.onProgress && cb.onProgress(p);

  stage("engine");
  const onBytes = (got, total) => progress({ stage: "engine", fraction: total ? got / total : 0, got, total });
  engine.listeners.add(onBytes);
  let ff;
  try { ff = await loadEngine(); } finally { engine.listeners.delete(onBytes); }

  stage("probe");
  const dir = "/in" + (++runCount);
  await ff.createDir(dir);
  await ff.mount("WORKERFS", { files: [file] }, dir);
  const path = dir + "/" + file.name;
  try {
    const info = await probe(ff, path);
    if (!info.acodec) throw new ExtractError("no-audio");
    if (!isFinite(info.duration) || info.duration <= 0) throw new ExtractError("probe", "unknown length");

    stage("sound");
    const t0 = performance.now();
    const env = await readEnvelope(ff, path, info.duration, (fraction) => progress({ stage: "sound", fraction }));
    return { info, env, fps: FPS, envelopeVersion: ENVELOPE_VERSION, readSeconds: (performance.now() - t0) / 1000 };
  } finally {
    try { await ff.unmount(dir); await ff.deleteDir(dir); } catch (e) {}
  }
}

async function probe(ff, path) {
  await ff.ffprobe(["-v", "error", "-show_format", "-show_streams", "-of", "json", path, "-o", "/probe.json"], 120000);
  let data = null;
  try {
    data = JSON.parse(await ff.readFile("/probe.json", "utf8"));
    await ff.deleteFile("/probe.json");
  } catch (e) {}
  if (!data || !data.format) throw new ExtractError("probe", logTail.slice(-2).join(" | "));
  const streams = data.streams || [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  return {
    duration: Number(data.format.duration),
    container: (data.format.format_name || "").split(",")[0],
    vcodec: v ? v.codec_name : null,
    width: v ? v.width : null,
    height: v ? v.height : null,
    acodec: a ? a.codec_name : null,
  };
}

async function readEnvelope(ff, path, duration, onFraction) {
  const env = new Float32Array(Math.ceil(duration * FPS));
  const parts = Math.ceil(duration / PART_SEC);
  for (let i = 0; i < parts; i++) {
    const start = i * PART_SEC;
    engine.onLog = (msg) => {              // follow ffmpeg's "time=" lines inside a part
      const m = msg.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (m) onFraction(Math.min(1, (start + (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])) / duration));
    };
    try {
      const code = await ff.exec([
        "-hide_banner", "-ss", String(start), "-t", String(PART_SEC), "-i", path,
        "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-af", `highpass=f=${HIGHPASS_HZ}`,
        "-ar", String(RATE), "-f", "s16le", "/part.pcm",
      ], 15 * 60 * 1000);
      if (code !== 0) throw new ExtractError("read", `part ${i + 1}/${parts}: ${logTail.slice(-2).join(" | ")}`);
      const data = await ff.readFile("/part.pcm");
      await ff.deleteFile("/part.pcm");
      addLoudness(env, data, Math.round(start * FPS));
    } catch (e) {
      if (e instanceof ExtractError) throw e;
      throw new ExtractError("read", String(e && e.message || e));  // includes the worker being stopped
    } finally {
      engine.onLog = null;
    }
    onFraction((i + 1) / parts);
  }
  return env;
}

/** RMS loudness (0..1) of every FRAME samples, written into env from index `base`. */
function addLoudness(env, u8, base) {
  const n = u8.byteLength >> 1;
  const pcm = u8.byteOffset % 2 === 0 ? new Int16Array(u8.buffer, u8.byteOffset, n) : new Int16Array(u8.slice(0, n * 2).buffer);
  for (let f = 0, s0 = 0; s0 < n && base + f < env.length; f++, s0 += FRAME) {
    const s1 = Math.min(n, s0 + FRAME);
    let sum = 0;
    for (let s = s0; s < s1; s++) sum += pcm[s] * pcm[s];
    env[base + f] = Math.sqrt(sum / (s1 - s0)) / 32768;
  }
}
