/* Runs the app's detector on a match video on this computer, to tune it on real audio.
 *
 *   node tools/eval/look.mjs videos/IMG_1234.MOV                  points, rally candidates, timeline
 *   node tools/eval/look.mjs videos/IMG_1234.MOV --labels videos/labels-IMG_1234.json   + accuracy
 *   node tools/eval/look.mjs videos/IMG_1234.MOV --frames 5       + picture sheets (1 frame / 5 s)
 *   options: --level 1|2|3 (default 2)
 *            --detector old-detector.js   run another copy of detector.js instead (to compare versions)
 *
 * The loudness curve is made the same way as the app (ballboy-site/assets/app/extract.js: sound above
 * 1 kHz, 8 kHz mono, loudness of every 10 ms), but with the ffmpeg command-line tool, and kept in
 * videos/.cache/ so the next run is instant. Labels = the JSON the app exports with ?dev (✏️ 편집 →
 * 정답 파일), or any [{start, end}] list in seconds. A labels file may also have "range": [from, to]
 * (only that part was labelled) and "unsure": [{start, end}] (the labeller couldn't tell; left out of
 * the scores). Needs ffmpeg and ffprobe installed. */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FPS = 100, RATE = 8000, FRAME = RATE / FPS, HIGHPASS_HZ = 1000;   // keep in step with extract.js

/* ---------- arguments ---------- */
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf("--" + name); return i === -1 ? fallback : args[i + 1]; };
const video = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
if (!video || !fs.existsSync(video)) { console.error("usage: node tools/eval/look.mjs <video> [--level 2] [--labels file.json] [--frames 5] [--detector file.js]"); process.exit(1); }
const level = Number(opt("level", 2));
const labelsPath = opt("labels", null);
const frameStep = opt("frames", null);
const detectorPath = opt("detector", null);
const detectorUrl = detectorPath ? pathToFileURL(path.resolve(detectorPath)).href : "../../ballboy-site/assets/app/detector.js";
const { analyze, segmentsFor, SENSITIVITY } = await import(detectorUrl);

const clock = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };

/* ---------- loudness curve (cached) ---------- */
const stat = fs.statSync(video);
const cacheDir = path.join(path.dirname(video), ".cache");
const base = path.basename(video).replace(/\.[^.]+$/, "");
const cacheFile = path.join(cacheDir, `${base}-${stat.size}.f32`);
const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).toString().trim());

async function envelope() {
  if (fs.existsSync(cacheFile)) return new Float32Array(fs.readFileSync(cacheFile).buffer.slice(0));
  const env = new Float32Array(Math.ceil(duration * FPS));
  const t0 = Date.now();
  const ff = spawn("ffmpeg", ["-v", "error", "-i", video, "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1",
    "-af", `highpass=f=${HIGHPASS_HZ}`, "-ar", String(RATE), "-f", "s16le", "-"]);
  let carry = Buffer.alloc(0), frame = 0;
  ff.stdout.on("data", (chunk) => {
    const buf = Buffer.concat([carry, chunk]);
    const usable = buf.length - (buf.length % (FRAME * 2));
    for (let off = 0; off < usable && frame < env.length; off += FRAME * 2, frame++) {
      let sum = 0;
      for (let k = 0; k < FRAME; k++) { const x = buf.readInt16LE(off + k * 2); sum += x * x; }
      env[frame] = Math.sqrt(sum / FRAME) / 32768;
    }
    carry = buf.subarray(usable);
  });
  ff.stderr.pipe(process.stderr);
  await new Promise((resolve, reject) => ff.on("close", (code) => code === 0 ? resolve() : reject(new Error("ffmpeg failed"))));
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, Buffer.from(env.buffer));
  console.log(`(read the sound in ${((Date.now() - t0) / 1000).toFixed(1)} s, cached)`);
  return env;
}

/* ---------- picture sheets: what is happening on court ---------- */
function frameSheets(step) {
  const cols = 6, rows = 5, perSheet = cols * rows, sheets = Math.ceil(duration / step / perSheet);
  fs.mkdirSync(cacheDir, { recursive: true });
  const out = [];
  for (let s = 0; s < sheets; s++) {
    const start = s * perSheet * step;
    const file = path.join(cacheDir, `${base}-frames-${String(s + 1).padStart(2, "0")}.jpg`);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(start), "-t", String(perSheet * step), "-i", video,
      "-vf", `fps=1/${step},scale=320:-2,tile=${cols}x${rows}`, "-frames:v", "1", "-q:v", "4", file]);
    out.push(`${file}  (${clock(start)}–${clock(Math.min(duration, start + perSheet * step))}, one picture per ${step} s, left to right, from the middle of each ${step} s)`);
  }
  return out;
}

/* ---------- report ---------- */
const env = await envelope();
const result = analyze(env, FPS);
const points = segmentsFor(result.rallies, level, duration);
const cut = SENSITIVITY[level];

console.log(`\n${path.basename(video)} · ${clock(duration)} · detector v${result.version}${detectorPath ? ` (${path.basename(detectorPath)})` : ""} · ${result.hits.length} hits · ${result.rallies.length} rally candidates`);
for (const l of [1, 2, 3]) {
  const segs = segmentsFor(result.rallies, l, duration), kept = segs.reduce((s, g) => s + g.end - g.start, 0);
  console.log(`  ${["", "low   ", "medium", "high  "][l]}: ${String(segs.length).padStart(3)} points · ${clock(kept)} kept (${(kept / duration * 100).toFixed(0)}%)`);
}

console.log(`\nrally candidates (conf ≥ ${cut} kept at level ${level}):`);
for (const r of result.rallies) {
  console.log(`  ${clock(r.start).padStart(7)}–${clock(r.end).padEnd(7)} ${String(r.hits).padStart(3)} hits  conf ${r.conf.toFixed(2)} ${r.conf >= cut ? "✓" : "·"}`);
}

// timeline: one character = 5 s. █ inside a point, ▒ hits but no point, · quiet
console.log(`\ntimeline at level ${level} (1 char = 5 s; █ point · ▒ hits, not a point · · quiet):`);
const hitsPerBin = new Map();
for (const h of result.hits) { const b = Math.floor(h.t / 5); hitsPerBin.set(b, (hitsPerBin.get(b) || 0) + 1); }
let line = "";
for (let b = 0; b * 5 < duration; b++) {
  if (b % 60 === 0) { if (line) console.log(line); line = clock(b * 5).padStart(7) + " "; }
  const mid = b * 5 + 2.5;
  line += points.some((p) => mid >= p.start && mid < p.end) ? "█" : hitsPerBin.get(b) ? "▒" : "·";
}
console.log(line);

if (labelsPath) {
  const raw = JSON.parse(fs.readFileSync(labelsPath, "utf8"));
  const truth = (Array.isArray(raw) ? raw : raw.points).map((p) => ({ start: p.start, end: p.end }));
  const [r0, r1] = (!Array.isArray(raw) && raw.range) || [0, duration];   // labels may cover only part of the video
  const unsure = (!Array.isArray(raw) && raw.unsure) || [];
  const ov = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  // the scored time: the labelled range without the unsure parts
  const scored = [];
  let from = r0;
  for (const u of [...unsure].sort((a, b) => a.start - b.start)) {
    if (u.start > from) scored.push({ start: from, end: Math.min(u.start, r1) });
    from = Math.max(from, u.end);
  }
  if (r1 > from) scored.push({ start: from, end: r1 });
  const inScored = (g) => scored.reduce((s, x) => s + ov(g, x), 0);
  const span = scored.reduce((s, x) => s + x.end - x.start, 0);
  const truthTime = truth.reduce((s, p) => s + inScored(p), 0);
  // the breaks: scored time outside every labelled rally
  const breaks = [];
  for (const x of scored) {
    let t = x.start;
    for (const p of truth.filter((p) => p.end > x.start && p.start < x.end).sort((a, b) => a.start - b.start)) {
      if (p.start > t) breaks.push({ start: t, end: p.start });
      t = Math.max(t, p.end);
    }
    if (x.end > t) breaks.push({ start: t, end: x.end });
  }
  const unsureText = unsure.length ? `, ${clock(unsure.reduce((s, u) => s + u.end - u.start, 0))} unsure left out` : "";
  console.log(`\naccuracy against ${path.basename(labelsPath)} (${clock(r0)}–${clock(r1)}${unsureText}: ${truth.length} labelled rallies, ${clock(truthTime)} = ${(truthTime / span * 100).toFixed(0)}% rally):`);
  const segsAt = (l) => segmentsFor(result.rallies, l, duration)
    .map((g) => ({ start: Math.max(r0, g.start), end: Math.min(r1, g.end) })).filter((g) => g.end > g.start);
  for (const l of [1, 2, 3]) {
    const segs = segsAt(l);
    const found = truth.filter((p) => segs.some((g) => ov(p, g) > 0)).length;
    const extra = segs.filter((g) => inScored(g) > 0 && !truth.some((p) => ov(p, g) > 0)).length;
    const split = truth.filter((p) => segs.filter((g) => ov(p, g) > 0).length > 1).length;   // a cut inside the rally
    const rallyKept = truth.reduce((s, p) => s + segs.reduce((x, g) => x + ov(p, g), 0), 0);
    const waitKept = segs.reduce((s, g) => s + inScored(g), 0) - rallyKept;
    const kept = segs.reduce((s, g) => s + inScored(g), 0);
    console.log(`  ${["", "low   ", "medium", "high  "][l]}: ${segs.length} points · ${clock(kept)} of ${clock(span)} kept · found ${found}/${truth.length} · extra ${extra} · split ${split} · rally time kept ${(rallyKept / truthTime * 100).toFixed(0)}% · waiting removed ${((1 - waitKept / (span - truthTime)) * 100).toFixed(0)}%`);
  }
  console.log(`\nbreaks at level ${level} (labelled waiting between rallies; seconds removed of its length):`);
  const segs = segsAt(level);
  for (const b of breaks) {
    const len = b.end - b.start, removed = len - segs.reduce((s, g) => s + ov(b, g), 0);
    console.log(`  ${clock(b.start).padStart(7)}–${clock(b.end).padEnd(7)} ${len.toFixed(1).padStart(5)} s  removed ${removed.toFixed(1).padStart(5)} s`);
  }
}

if (frameStep) {
  console.log(`\npicture sheets:`);
  for (const f of frameSheets(Number(frameStep))) console.log("  " + f);
}
