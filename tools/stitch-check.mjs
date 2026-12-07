/* Checks ballboy-site/assets/app/stitch.js (the rallies-only video) on a real video file.
 *
 *   node tools/stitch-check.mjs <video> [--labels file.json | --every N] [--split S] [--out path]
 *        [--co64] [--mdat64] [--no-patch] [--no-roll] [--no-apple] [--cache dir] [--dump file.json]
 *        [--expect format|fragmented|no-video|read]
 *
 * Makes the rallies-only file, writes it to disk (streamed from the Blob, like a phone's download), and
 * checks it WITHOUT trusting the module's own numbers:
 *   1 decode   ffmpeg decodes every frame with no errors or warnings; ffprobe's video and sound
 *              durations agree with each other and with the expected total.
 *   2 picture  every decoded output frame is bit-identical to a source frame, in runs that cover
 *              every asked point, with the source's own frame timing (no holes, no repeats: a frame
 *              shown twice is looked for further on in the source, not found, and counted as a failure).
 *   3 sound    for every run, the output sound lines up with the source sound at the place the
 *              picture came from (cross-correlation; lag must stay within 25 ms, first to last).
 *   4 apple    AVFoundation (what iPhones and Safari use) reads the whole file, and its decoded frames
 *              match its own decode of the source.
 *     apple-sync  check 3 again with AVFoundation's decode and timing (it treats AAC start-up samples
 *              differently from ffmpeg).
 * --expect CODE: the file should be refused with that StitchError code (PASS/FAIL line).
 * --gap BYTES copies byte ranges closer than this as one (default 64 KiB; a huge value makes a >4 GB
 * output from a sparse >4 GB test file). --co64 / --mdat64 force 64-bit chunk offsets / mdat size; --no-patch / --no-roll turn off the HEVC
 * splice mark / the sound pre-roll group, to see what breaks without them.
 * Needs ffmpeg/ffprobe; check 4 needs macOS with swiftc. Source decodes are cached (--cache, default
 * next to --out), so a second run on the same video is fast.
 * --every N makes one short point every N seconds (default 10 when no labels are given).
 * --split S cuts every point in two at its middle, the second half starting S seconds after the first
 * ends (0 = touching, like the editor's ✂️ split; 0.3 = closer than a keyframe apart). Each pair must
 * come out with no frame repeated or lost; with 0 the file has the same frames as without --split.
 *   5 shown    what the app shows (12/7) is what the file holds: the points as the app shows them
 *              (editor.js snapPoints with stitch.js readCuts, as app.js does) joined where they touch,
 *              must be exactly the runs of source frames found in check 2, and their total must be the
 *              file's length. Also: readCuts().startAt agrees with planVideo at every keyframe and
 *              around it.
 * --cases makes the points the way the app would, with editor.js's rules on top of the labels (or the
 * --every points): a point from 0, two points 0.3 s apart, a split, a split whose left half is then
 * deleted, a start moved exactly onto a keyframe and just before / after one, "start here" / "end
 * here" in a point, an end trimmed mid-frame, and a point running to the end of the video.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { stitchRallies, readCuts, StitchError } from "../ballboy-site/assets/app/stitch.js";
import { emptyEdits, applyEdits, snapPoints, addPoint, splitPoint, removePoint, moveStart, moveEnd, trimTarget } from "../ballboy-site/assets/app/editor.js";

const LAG_LIMIT = 0.025;      // seconds
const RATE = 8000;            // sound sample rate for the sync check

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const src = args.find((a, i) => !a.startsWith("--") && (i === 0 || !["--labels", "--every", "--out", "--cache", "--dump", "--expect", "--gap", "--split"].includes(args[i - 1])));
if (!src) {
  console.log("usage: node tools/stitch-check.mjs <video> [--labels file.json | --every N] [--split S] [--out path] [--expect code] [--co64] [--mdat64] [--no-apple]");
  process.exit(2);
}

let failed = false;
const dumps = [];          // per-run sound lags of each sync check, for --dump
const report = (name, ok, text) => {
  if (ok === false) failed = true;
  console.log(`${ok === null ? "SKIP" : ok ? "PASS" : "FAIL"}  ${name.padEnd(8)} ${text}`);
};

/* ---------- run the module ---------- */

const probe = ffprobeJson(src);
const srcDuration = +(probe.format && probe.format.duration) || 60;
const blob = await fs.openAsBlob(src);
if (blob.size !== fs.statSync(src).size) {
  console.log("Node can't hold files over 4 GiB in a Blob (fs.openAsBlob wraps the size, slice() refuses 64-bit offsets). " +
    "The module itself handles them; test such a file in a browser.");
  process.exit(2);
}
// the table as the app reads it when a video is opened (a file the export refuses is refused below)
let cuts = null;
try { cuts = await readCuts(blob); } catch (e) { if (!(e instanceof StitchError)) throw e; }
const cases = [];          // --cases: what each awkward case should come out as
const segments = makeSegments();
let res;
const t0 = performance.now();
try {
  res = await stitchRallies(blob, segments, { cuts, co64: flag("--co64"), largeMdat: flag("--mdat64"), patchHevc: !flag("--no-patch"), rollGroups: !flag("--no-roll"),
    gap: opt("--gap") ? +opt("--gap") : undefined });
} catch (e) {
  if (e instanceof StitchError) {
    const want = opt("--expect");
    report("reject", want ? e.code === want : null, `code=${e.code}${want ? ` (expected ${want})` : ""}: ${e.message} (${(performance.now() - t0).toFixed(0)} ms)`);
    process.exit(failed ? 1 : 0);
  }
  throw e;
}
if (opt("--expect")) report("reject", false, `expected code=${opt("--expect")}, but the file was made`);
const ms = performance.now() - t0;
const out = path.resolve(opt("--out", path.join(os.tmpdir(), "stitch-out." + res.ext)));
const cacheDir = path.resolve(opt("--cache", path.join(path.dirname(out), ".stitch-cache")));
fs.mkdirSync(cacheDir, { recursive: true });
const tw = performance.now();
await pipeline(Readable.fromWeb(res.blob.stream()), fs.createWriteStream(out));
console.log(`stitch   ${segments.length} points -> ${res.ext}, ${(res.size / 1e6).toFixed(1)} MB, ${res.duration.toFixed(3)} s` +
  ` in ${ms.toFixed(0)} ms (written in ${((performance.now() - tw) / 1000).toFixed(1)} s) -> ${out}`);
if (fs.statSync(out).size !== res.size) report("write", false, `file is ${fs.statSync(out).size} bytes, blob said ${res.size}`);

const outProbe = ffprobeJson(out);
const vIn = probe.streams.find((s) => s.codec_type === "video");
const aIn = probe.streams.find((s) => s.codec_type === "audio");
const vOut = outProbe.streams.find((s) => s.codec_type === "video");
const aOut = outProbe.streams.find((s) => s.codec_type === "audio");

/* ---------- 1: ffmpeg decodes it all, durations agree ---------- */
{
  // the decoded frames keep the file's own timestamps: by default ffmpeg re-times them to 1/30 s for its
  // null output, and on phone video (frames now and then 19 or 21 ticks of 1/600 s apart) two frames of
  // a block that lands half a frame off that grid round to the same tick ("non monotonically increasing
  // dts to muxer"), a message about ffmpeg's own output side, not about the file (found 12/7)
  const r = run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "warning", "-i", out, "-map", "0:v", "-map", "0:a?",
    "-fps_mode", "passthrough", "-enc_time_base:v", "demux", "-f", "null", "-"]);
  // lines about ffmpeg's own output side (dropping metadata it can't re-encode) are not about our file
  const msgs = r.stderr.split("\n").filter((l) => l.trim() && !/^\[[av]ost#/.test(l) && !/Discarding stream metadata/.test(l));
  const vd = endOf(vOut), ad = aOut ? endOf(aOut) : vd;
  const audioFrame = aOut ? 1024 / +aOut.sample_rate : 0;
  const problems = [];
  if (r.status !== 0) problems.push("ffmpeg exit " + r.status);
  if (msgs.length) problems.push(msgs.length + " messages: " + msgs.slice(0, 3).join(" | "));
  const expectVideo = res.points.length ? res.points[res.points.length - 1].outEnd : 0;
  if (Math.abs(vd - expectVideo) > 0.002) problems.push(`video ${vd} s vs expected ${expectVideo} s`);
  if (Math.abs(Math.max(vd, ad) - res.duration) > 0.004) problems.push(`file ${Math.max(vd, ad)} s vs expected ${res.duration} s`);
  if (aOut && Math.abs(vd - ad) > audioFrame + 0.002) problems.push(`video ${vd} s vs audio ${ad} s`);
  if (rotation(vIn) !== rotation(vOut)) problems.push(`rotation ${rotation(vIn)} -> ${rotation(vOut)}`);
  if (vIn.codec_tag_string !== vOut.codec_tag_string) problems.push(`codec tag ${vIn.codec_tag_string} -> ${vOut.codec_tag_string}`);
  if (outProbe.streams.length !== (aIn ? 2 : 1)) problems.push(`${outProbe.streams.length} streams in output`);
  const tags = outProbe.format.tags || {};
  if (Object.keys(tags).some((k) => /location|gps/i.test(k))) problems.push("location metadata still in the file");
  report("1 decode", !problems.length, problems.length ? problems.join("; ")
    : `no ffmpeg errors/warnings; video ${vd.toFixed(3)} s, audio ${aOut ? ad.toFixed(3) + " s" : "none"}, expected ${res.duration.toFixed(3)} s; ${vOut.codec_tag_string}, rotation ${rotation(vOut)}`);
}

/* ---------- 2: picture, frame by frame ---------- */
const srcFrames = await cached("frames", src, () => frameHashes(src));
const outFrames = frameHashes(out);
const match = matchRuns(srcFrames, outFrames);
{
  const problems = [];
  if (match.unmatched) problems.push(`${match.unmatched} output frames not found in the source`);
  if (match.timing) problems.push(`${match.timing} frame steps differ from the source's (holes or repeats)`);
  const uncovered = segments.filter((s) => !covers(match.runs, srcFrames, s));
  if (uncovered.length) problems.push(`${uncovered.length} points not fully kept, e.g. ${uncovered[0].start.toFixed(2)}-${uncovered[0].end.toFixed(2)}`);
  const lead = match.runs.map((r) => r.firstAsked == null ? 0 : r.firstAsked - r.s0);
  const runTotal = match.runs.reduce((s, r) => s + r.len, 0);
  if (Math.abs(runTotal - endOf(vOut)) > 0.002) problems.push(`runs add up to ${runTotal.toFixed(3)} s, video is ${endOf(vOut)} s`);
  report("2 picture", !problems.length, problems.length ? problems.join("; ")
    : `${outFrames.length}/${outFrames.length} frames bit-identical to the source, in ${match.runs.length} runs covering all ${segments.length} points; ` +
      `timing exact; keyframe lead-in up to ${Math.max(...lead).toFixed(2)} s`);
}

/* ---------- 3: sound lines up with the picture ---------- */
if (!aIn) report("3 sound", null, "no sound track in the source");
else if (!aOut) report("3 sound", false, "the sound track is missing from the output");
else {
  const srcPcm = await cached("pcm", src, () => pcm(src));
  const sync = syncCheck(match.runs, pcm(out), srcPcm);
  const audio = res.tracks.find((t) => t.kind === "audio");
  const claimed = audio ? audio.syncError.reduce((a, b) => Math.max(a, Math.abs(b)), 0) : 0;
  report("3 sound", sync.ok, `${sync.text}; module's own estimate up to ${msTxt(claimed)}`);
}

/* ---------- 4: AVFoundation ---------- */
{
  const tool = appleTool();
  if (!tool) report("4 apple", null, "needs macOS with swiftc");
  else if (flag("--no-apple")) report("4 apple", null, "--no-apple");
  else {
    const srcPcmFile = cachePath("applepcm", src);
    if (!fs.existsSync(srcPcmFile)) fs.rmSync(cachePath("apple", src), { force: true });
    const srcA = await cached("apple", src, () => appleRead(tool, src, srcPcmFile));
    const outPcmFile = out + ".apple.f32";
    const outA = appleRead(tool, out, outPcmFile);
    const problems = [];
    if (outA.vstatus !== "completed") problems.push("video read " + outA.vstatus);
    if (aIn && outA.astatus !== "completed") problems.push("sound read " + (outA.astatus || "missing"));
    if (outA.frames.length !== outFrames.length) problems.push(`${outA.frames.length} frames, ffmpeg saw ${outFrames.length}`);
    let order = 0;
    for (let i = 1; i < outA.frames.length; i++) if (!(outA.frames[i].pts > outA.frames[i - 1].pts)) order++;
    if (order) problems.push(order + " frames out of order");
    const am = matchRuns(srcA.frames, outA.frames);
    if (am.unmatched) problems.push(`${am.unmatched} frames differ from Apple's decode of the source`);
    if (am.timing) problems.push(`${am.timing} frame steps differ from the source's`);
    if (am.runs.length !== match.runs.length) problems.push(`${am.runs.length} runs vs ffmpeg's ${match.runs.length}`);
    if (srcA.transform !== outA.transform) problems.push(`rotation ${srcA.transform} -> ${outA.transform}`);
    if (aIn && Math.abs(outA.vdur - outA.adur) > 0.05) problems.push(`video ${outA.vdur} s vs sound ${outA.adur} s`);
    report("4 apple", !problems.length, problems.length ? problems.join("; ")
      : `AVAssetReader decoded all ${outA.frames.length} frames${aIn ? " and the sound" : ""} with no error; ` +
        `frames identical to its decode of the source, in order, same timing; video ${outA.vdur.toFixed(3)} s${aIn ? `, sound ${outA.adur.toFixed(3)} s` : ""}`);
    if (aIn && outA.astatus === "completed") {
      const sync = syncCheck(am.runs, loadPcm(outPcmFile, outA.apts), loadPcm(srcPcmFile, srcA.apts));
      report("4 apple-sync", sync.ok, sync.text + " (AVFoundation's own sound and picture timing)");
    }
    fs.rmSync(outPcmFile, { force: true });
  }
}

/* ---------- 5: what the app shows is what the file holds ---------- */
let shown = [];
if (!cuts) report("5 shown", false, "readCuts refused a file the export accepted");
else {
  const problems = [];
  shown = snapPoints(applyEdits(segments, emptyEdits()), cuts.cut);   // as app.js: applyEdits sorts, snapPoints snaps
  // points that touch play on as one piece; each piece must be one run of copied source frames
  const spans = [];
  for (const p of shown) {
    const last = spans[spans.length - 1];
    if (last && Math.abs(p.start - last.end) < 1e-6) last.end = p.end; else spans.push({ start: p.start, end: p.end });
  }
  const tol = 0.0005;
  if (spans.length !== match.runs.length) problems.push(`${spans.length} pieces shown, ${match.runs.length} runs in the file`);
  let worst = 0;
  spans.forEach((s, i) => {
    const r = match.runs[i];
    if (!r) return;
    worst = Math.max(worst, Math.abs(s.start - r.s0), Math.abs(s.end - r.sEnd));
    if (Math.abs(s.start - r.s0) > tol || Math.abs(s.end - r.sEnd) > tol) {
      if (problems.length < 4) problems.push(`piece ${i + 1}: shown ${s.start.toFixed(3)}-${s.end.toFixed(3)}, file ${r.s0.toFixed(3)}-${r.sEnd.toFixed(3)}`);
    }
  });
  const total = shown.reduce((sum, p) => sum + p.end - p.start, 0);
  const video = endOf(vOut), fileLen = res.duration;
  if (Math.abs(total - video) > 0.002) problems.push(`shown total ${total.toFixed(3)} s, video ${video.toFixed(3)} s`);
  if (Math.abs(total - fileLen) > cuts.frame + 0.001) problems.push(`shown total ${total.toFixed(3)} s, file ${fileLen.toFixed(3)} s`);
  // startAt (what the strip and "start here" store) is planVideo's own start, at every keyframe and around it
  let disagree = 0, checked = 0;
  for (const k of cuts.keyTimes) {
    for (const t of [k, k - 0.0005, k + 0.0005, k + cuts.frame * 3.5]) {
      if (t < 0 || t > srcDuration - 1) continue;
      checked++;
      const a = cuts.startAt(t), b = cuts.cut([{ start: t, end: t + 0.5 }])[0].start;
      if (Math.abs(a - b) > 1e-9 || Math.abs(cuts.cut([{ start: a, end: a + 0.5 }])[0].start - b) > 1e-9) disagree++;
    }
  }
  if (disagree) problems.push(`startAt disagrees with planVideo at ${disagree}/${checked} times`);
  for (const c of cases) {
    const why = c.test(shown);
    if (why) problems.push(`${c.name}: ${why}`);
  }
  report("5 shown", !problems.length, problems.length ? problems.join("; ")
    : `${shown.length} points as the app shows them = the file's ${match.runs.length} runs of source frames (within ${(worst * 1000).toFixed(2)} ms); ` +
      `shown total ${total.toFixed(3)} s = video ${video.toFixed(3)} s, file ${fileLen.toFixed(3)} s; ` +
      `startAt = planVideo at ${checked} times` + (cases.length ? `; ${cases.length} awkward cases as expected` : ""));
  for (const c of cases) console.log(`      ${c.name}: ${c.say(shown)}`);
}

if (opt("--dump")) fs.writeFileSync(opt("--dump"), JSON.stringify({ points: res.points, tracks: res.tracks, runs: match.runs, lags: dumps, shown }));
process.exit(failed ? 1 : 0);

/* ---------- helpers ---------- */

function makeSegments() {
  const segs = baseSegments(), split = opt("--split");
  if (flag("--cases")) return caseSegments(segs);
  if (split == null) return segs;
  const gap = +split;
  return segs.flatMap((s) => {
    const mid = +((s.start + s.end - gap) / 2).toFixed(3);
    return [{ start: s.start, end: mid }, { start: +(mid + gap).toFixed(3), end: s.end }];
  });
}

/**
 * --cases: the base points as the detector's, then hand fixes made with editor.js on the points as the
 * app shows them (snapPoints + readCuts), like the app does. Returns the raw points (what the app
 * hands to the export); each case also says what the app should show for it, checked in check 5.
 */
function caseSegments(base) {
  if (!cuts) return base;
  base = base.slice().sort((a, b) => a.start - b.start);
  if (base.length < 9) throw new Error("--cases needs at least 9 base points");
  let e = emptyEdits();
  const now = () => snapPoints(applyEdits(base, e), cuts.cut);
  const at = (list, t) => list.find((p) => p.start <= t && t < p.end);
  const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
  const f3 = (x) => x.toFixed(3);
  const add = (name, test, say) => cases.push({ name, test, say });

  // a point from 0
  if (base[0].start > 6) {
    e = addPoint(e, 0, 4);
    add("from 0", (s) => (at(s, 1) && near(at(s, 1).start, 0) ? "" : "doesn't start at 0"), (s) => `shown ${f3(at(s, 1).start)}-${f3(at(s, 1).end)}`);
  }
  // two points 0.3 s apart, in the widest gap
  let g = 1;
  for (let i = 1; i < base.length - 1; i++) if (base[i + 1].start - base[i].end > base[g + 1].start - base[g].end) g = i;
  const a = base[g].end + 1;
  e = addPoint(e, a, a + 1.5);
  e = addPoint(e, a + 1.8, a + 3.3);
  add("0.3 s apart", (s) => (at(s, a + 0.75) && at(s, a + 2.5) ? "" : "a point is missing"), (s) => {
    const p = at(s, a + 0.75), q = at(s, a + 2.5);
    return `asked ${f3(a)}-${f3(a + 1.5)} and ${f3(a + 1.8)}-${f3(a + 3.3)}; shown ${f3(p.start)}-${f3(p.end)} and ${f3(q.start)}-${f3(q.end)}` +
      (near(p.end, q.start) ? " (touching: one piece, the gap is kept)" : ` (gap ${f3(q.start - p.end)} s)`);
  });
  // a split: two points that touch at the split time
  const sp = at(now(), (base[1].start + base[1].end) / 2), mid1 = +((sp.start + sp.end) / 2).toFixed(3);
  e = splitPoint(e, sp, mid1);
  add("split", (s) => {
    const p = at(s, mid1 - 0.1), q = at(s, mid1);
    return p && q && p !== q && near(p.end, mid1) && near(q.start, mid1) ? "" : "the halves don't touch at the split";
  }, (s) => `at ${f3(mid1)}: ${f3(at(s, mid1 - 0.1).start)}-${f3(at(s, mid1 - 0.1).end)} + ${f3(at(s, mid1).start)}-${f3(at(s, mid1).end)}`);
  // a split, then its left half deleted: the right half starts at its own keyframe
  const sq = at(now(), (base[2].start + base[2].end) / 2), mid2 = +((sq.start + sq.end) / 2 + 0.37).toFixed(3);
  e = splitPoint(e, sq, mid2);
  e = removePoint(e, at(now(), mid2 - 0.5));
  const key2 = cuts.startAt(mid2);
  add("split, left deleted", (s) => {
    const q = at(s, mid2);
    return q && near(q.start, key2, 1e-9) && !at(s, mid2 - 1.2) ? "" : "the right half doesn't start at its keyframe";
  }, (s) => `split at ${f3(mid2)}, left half deleted: right half shown from ${f3(at(s, mid2).start)} (its keyframe, ${f3(mid2 - key2)} s earlier)`);
  // a start moved exactly onto a keyframe, and just before / after one
  const k4 = cuts.startAt(base[3].start + 2.2);
  e = moveStart(e, at(now(), base[3].start + 2.5), k4);
  add("start on a keyframe", (s) => (near(at(s, k4 + 0.5).start, k4, 1e-9) ? "" : "doesn't start on that keyframe"),
    (s) => `asked ${f3(k4)} (a keyframe), shown from ${f3(at(s, k4 + 0.5).start)}`);
  const k5 = cuts.startAt(base[4].start + 2.2), b5 = k5 - 0.01, kb5 = cuts.startAt(b5);
  e = moveStart(e, at(now(), base[4].start + 2.5), b5);
  add("start just before a keyframe", (s) => (near(at(s, k5).start, kb5, 1e-9) && kb5 < k5 ? "" : "not on the keyframe before"),
    (s) => `asked ${f3(b5)}, shown from ${f3(at(s, k5).start)} (the keyframe before)`);
  const k6 = cuts.startAt(base[5].start + 2.2), a6 = k6 + 0.01;
  e = moveStart(e, at(now(), base[5].start + 2.5), a6);
  add("start just after a keyframe", (s) => (near(at(s, a6).start, k6, 1e-9) ? "" : "not on that keyframe"),
    (s) => `asked ${f3(a6)}, shown from ${f3(at(s, a6).start)}`);
  // "start here" and "end here" (Q / W) in a point
  const q7 = base[6].start + 3.4;
  const s7 = trimTarget(now(), q7, "start", { startAt: cuts.startAt, endAt: cuts.endAt, duration: srcDuration });
  e = moveStart(e, now()[s7.index], s7.ask);
  const p7 = at(now(), q7), w7 = p7.end - 2.55;
  const e7 = trimTarget(now(), w7, "end", { startAt: cuts.startAt, endAt: cuts.endAt, duration: srcDuration });
  e = moveEnd(e, now()[e7.index], e7.ask, srcDuration);
  add("start here + end here", (s) => {
    const p = at(s, q7);
    return p && near(p.start, s7.start, 1e-9) && near(p.end, e7.end, 1e-9) ? "" : `shown ${p && f3(p.start)}-${p && f3(p.end)}, wanted ${f3(s7.start)}-${f3(e7.end)}`;
  }, (s) => `playhead ${f3(q7)} / ${f3(w7)}: shown ${f3(at(s, q7).start)}-${f3(at(s, q7).end)} (end ${((e7.end - w7) * 1000).toFixed(0)} ms after the playhead)`);
  // an end trimmed in the middle of a frame
  const w8 = base[7].end - 1.017;
  e = moveEnd(e, at(now(), base[7].start + 1), w8, srcDuration);
  add("end mid-frame", (s) => (near(at(s, w8 - 0.5).end, cuts.endAt(w8), 1e-9) ? "" : "not at the next clean cut"),
    (s) => `asked ${f3(w8)}, shown to ${f3(at(s, w8 - 0.5).end)}`);
  // a point to the end of the video
  if (srcDuration - base[base.length - 1].end > 6) {
    e = addPoint(e, srcDuration - 4, srcDuration);
    add("to the end", (s) => {
      const p = at(s, srcDuration - 2);
      return p && Math.abs(p.end - srcDuration) < 0.05 ? "" : "doesn't reach the end of the video";
    }, (s) => `asked ${f3(srcDuration - 4)}-${f3(srcDuration)}, shown ${f3(at(s, srcDuration - 2).start)}-${f3(at(s, srcDuration - 2).end)}`);
  }
  return applyEdits(base, e).map((p) => ({ start: p.start, end: p.end }));
}

function baseSegments() {
  const labels = opt("--labels");
  if (labels) {
    const j = JSON.parse(fs.readFileSync(labels, "utf8"));
    return (j.points || j).map((p) => ({ start: +p.start, end: +p.end }));
  }
  const every = +opt("--every", 10);
  const segs = [];
  for (let k = 0; ; k++) {
    const jitter = ((k * 7919) % 97) / 97;             // fixed pseudo-random, so runs are repeatable
    const start = k * every + every * (0.25 + 0.1 * jitter);
    const end = start + every * (0.4 + 0.15 * (1 - jitter));
    if (end > srcDuration - 0.5) break;
    segs.push({ start: +start.toFixed(3), end: +end.toFixed(3) });
  }
  return segs;
}

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: opts.binary ? "buffer" : "utf8", maxBuffer: 1 << 30, ...opts });
  if (r.error) throw r.error;
  return r;
}

function ffprobeJson(file) {
  const r = run("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]);
  try { return JSON.parse(r.stdout); } catch (e) { return { format: {}, streams: [] }; }
}

/** When the stream stops on the file's clock (a sound track may start late). */
function endOf(st) { return +(st.start_time || 0) + +st.duration; }

function rotation(s) {
  const d = (s.side_data_list || []).find((x) => x.rotation !== undefined);
  return d ? d.rotation : 0;
}

function msTxt(x) { return (x * 1000).toFixed(1) + " ms"; }

/** Lines up the sound of each run of copied frames with the source's; all lags must be within 25 ms. */
function syncCheck(runs, outPcm, srcPcm) {
  const lags = [];
  let skipped = 0, minPeak = 1;
  for (const r of runs) {
    const margin = 0.12, w = Math.min(1.0, r.len - 2 * margin);
    const m = w >= 0.3 ? measureLag(outPcm, srcPcm, r.o0 + margin, r.s0 + margin, w) : null;
    if (!m) { skipped++; continue; }
    lags.push(m.lag);
    minPeak = Math.min(minPeak, m.peak);
  }
  const worst = lags.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  dumps.push(lags);
  return {
    ok: lags.length > 0 && worst <= LAG_LIMIT && minPeak > 0.8,
    text: `${lags.length}/${runs.length} runs measured${skipped ? ` (${skipped} too short/silent)` : ""}; ` +
      `worst lag ${msTxt(worst)} (limit 25), first ${lags.length ? msTxt(lags[0]) : "-"}, last ${lags.length ? msTxt(lags[lags.length - 1]) : "-"}; ` +
      `min correlation ${minPeak.toFixed(3)}`,
  };
}

function cachePath(kind, file) {
  const st = fs.statSync(file);
  const key = crypto.createHash("sha1").update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}|${kind}|v5`).digest("hex").slice(0, 16);
  return path.join(cacheDir, `${path.basename(file)}.${kind}.${key}`);
}

/** 8 kHz float sound written by the Apple reader; padded so sample i is time i/8000. */
function loadPcm(file, firstPts) {
  const b = fs.readFileSync(file);
  const x = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  const pad = Math.max(0, Math.round(firstPts * RATE));
  if (!pad) return x;
  const y = new Float32Array(pad + x.length);
  y.set(x, pad);
  return y;
}

/** Cache of slow source decodes, keyed by file name, size and date. */
async function cached(kind, file, make) {
  const f = cachePath(kind, file);
  if (kind === "pcm") {
    if (fs.existsSync(f)) { const b = fs.readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); }
    const data = await make();
    fs.writeFileSync(f, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    return data;
  }
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
  const data = await make();
  fs.writeFileSync(f, JSON.stringify(data));
  return data;
}

/** Every decoded video frame (presentation order): {pts seconds, hash of the raw picture}. */
function frameHashes(file) {
  const r = run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-noautorotate", "-copyts", "-i", file, "-map", "0:v:0",
    "-fps_mode", "passthrough", "-enc_time_base:v", "demux", "-f", "framehash", "-hash", "murmur3", "-"]);
  if (r.status !== 0) throw new Error("ffmpeg framehash failed: " + r.stderr);
  let tb = 1;
  const frames = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^#tb 0: (\d+)\/(\d+)/.exec(line);
    if (m) { tb = +m[1] / +m[2]; continue; }
    if (!line || line[0] === "#") continue;
    const p = line.split(",").map((x) => x.trim());
    frames.push({ pts: +p[2] * tb, hash: p[5] });
  }
  return frames;
}

/**
 * Finds the output frames in the source, in order: runs of output frames that are consecutive
 * source frames. Also counts frame steps that differ from the source's (a hole or a repeat).
 */
function matchRuns(srcF, outF) {
  const where = new Map();
  srcF.forEach((f, i) => { const l = where.get(f.hash); if (l) l.push(i); else where.set(f.hash, [i]); });
  const runs = [];
  let unmatched = 0, timing = 0, from = 0;
  // the source's last frame has no next one to measure against: it lasts as long as the one before
  // (before 12/7 it counted as 0 s, so a point running to the end of the video looked a frame short)
  const step = (i) => (i + 1 < srcF.length ? srcF[i + 1].pts - srcF[i].pts : i > 0 ? srcF[i].pts - srcF[i - 1].pts : null);
  for (let j = 0; j < outF.length;) {
    const list = where.get(outF[j].hash) || [];
    const i0 = list.find((i) => i >= from);
    if (i0 === undefined) { unmatched++; j++; continue; }
    let i = i0;
    const j0 = j;
    while (j + 1 < outF.length && i + 1 < srcF.length && outF[j + 1].hash === srcF[i + 1].hash) {
      if (Math.abs((outF[j + 1].pts - outF[j].pts) - (srcF[i + 1].pts - srcF[i].pts)) > 1e-6) timing++;
      i++; j++;
    }
    const last = step(i);
    if (j + 1 < outF.length && last != null && Math.abs((outF[j + 1].pts - outF[j].pts) - last) > 1e-6) timing++;   // into the next run
    const len = outF[j].pts - outF[j0].pts + (last ?? 0);
    runs.push({ o0: outF[j0].pts, s0: srcF[i0].pts, i0, i1: i, len, sEnd: srcF[i].pts + (last ?? 0) });
    from = i + 1;
    j++;
  }
  return { runs, unmatched, timing };
}

/** Is the asked point inside one run of copied frames? (clamped to the source's length) */
function covers(runs, srcF, seg) {
  const tol = 0.002, first = srcF[0].pts, end = srcF[srcF.length - 1].pts;
  const s = Math.max(seg.start, first), e = Math.min(seg.end, end);
  const r = runs.find((r) => r.s0 <= s + tol && r.sEnd >= e - tol);
  if (r && r.firstAsked == null) r.firstAsked = s;
  return !!r;
}

/** Sound as 8 kHz mono floats, sample i = time i/8000 on the file's presentation timeline. */
function pcm(file) {
  const r = run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0:a:0",
    "-af", `aresample=${RATE}:async=1:first_pts=0`, "-ac", "1", "-f", "f32le", "-"], { binary: true });
  if (r.status !== 0) throw new Error("ffmpeg pcm failed: " + r.stderr);
  const b = r.stdout;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** Lag (seconds) of output sound at outT against source sound at srcT; + = output is ahead. */
function measureLag(outP, srcP, outT, srcT, w) {
  const n = Math.round(w * RATE), o = Math.round(outT * RATE), s = Math.round(srcT * RATE), max = Math.round(0.15 * RATE);
  const lo = Math.max(-max, -s), hi = Math.min(max, srcP.length - s - n);
  if (o + n > outP.length || hi < lo) return null;
  let ex = 0;
  for (let i = 0; i < n; i++) ex += outP[o + i] * outP[o + i];
  if (ex < 1e-7 * n) return null;                       // silence: nothing to line up
  let best = -Infinity, bestLag = 0;
  for (let lag = lo; lag <= hi; lag++) {
    let xy = 0, yy = 0;
    const base = s + lag;
    for (let i = 0; i < n; i++) { const y = srcP[base + i]; xy += outP[o + i] * y; yy += y * y; }
    const c = yy > 0 ? xy / Math.sqrt(ex * yy) : 0;
    if (c > best) { best = c; bestLag = lag; }
  }
  return { lag: bestLag / RATE, peak: best };
}

/* ---------- AVFoundation reader (compiled once into the temp folder) ---------- */

function appleTool() {
  if (process.platform !== "darwin") return null;
  const dir = path.join(os.tmpdir(), "ballboy-stitch-check");
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash("sha1").update(swiftSource()).digest("hex").slice(0, 10);
  const bin = path.join(dir, "avread-" + hash);
  if (fs.existsSync(bin)) return bin;
  const srcFile = path.join(dir, "avread.swift");
  fs.writeFileSync(srcFile, swiftSource());
  const r = spawnSync("xcrun", ["swiftc", "-O", "-suppress-warnings", "-o", bin, srcFile], { encoding: "utf8" });
  if (r.status !== 0) { console.log(r.stderr); return null; }
  return bin;
}

function appleRead(tool, file, pcmFile) {
  const r = run(tool, [file, pcmFile]);
  const res = { frames: [], vstatus: "missing", astatus: null, vdur: 0, adur: 0, asamples: 0, transform: "" };
  for (const line of r.stdout.split("\n")) {
    const p = line.split(" ");
    if (p[0] === "f") res.frames.push({ pts: +p[1], hash: p[2] });
    else if (p[0] === "vtrack") { res.vdur = +p[3]; res.transform = p.slice(5, 9).join(","); }
    else if (p[0] === "atrack") res.adur = +p[3];
    else if (p[0] === "vstatus") res.vstatus = p[1] === "completed" ? "completed" : p.slice(1).join(" ");
    else if (p[0] === "astatus") { res.astatus = p[1] === "completed" ? "completed" : p.slice(1).join(" "); res.asamples = +p[2]; res.apts = +p[3] || 0; }
  }
  if (r.status !== 0) res.vstatus = "crashed: " + r.stderr.slice(0, 200);
  return res;
}

function swiftSource() {
  return String.raw`
import AVFoundation
import CoreMedia
import CoreVideo
import Foundation

setvbuf(stdout, nil, _IOFBF, 1 << 16)
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
func secs(_ t: CMTime) -> Double { CMTimeGetSeconds(t) }
let vtracks = asset.tracks(withMediaType: .video)
let atracks = asset.tracks(withMediaType: .audio)
print("asset \(secs(asset.duration))")
for t in vtracks {
  let f = t.preferredTransform
  print("vtrack \(t.trackID) \(secs(t.timeRange.start)) \(secs(t.timeRange.duration)) \(Int(t.naturalSize.width))x\(Int(t.naturalSize.height)) \(f.a) \(f.b) \(f.c) \(f.d)")
}
for t in atracks { print("atrack \(t.trackID) \(secs(t.timeRange.start)) \(secs(t.timeRange.duration))") }

func hashPlane(_ pb: CVPixelBuffer, _ plane: Int, _ seed: UInt64) -> UInt64 {
  var h = seed
  guard let base = CVPixelBufferGetBaseAddressOfPlane(pb, plane) else { return h }
  let bpr = CVPixelBufferGetBytesPerRowOfPlane(pb, plane)
  let rows = CVPixelBufferGetHeightOfPlane(pb, plane)
  let width = CVPixelBufferGetWidthOfPlane(pb, plane) * (plane == 0 ? 1 : 2)
  let words = width / 8
  for r in 0..<rows {
    let row = UnsafeRawPointer(base.advanced(by: r * bpr))
    for w in 0..<words {
      h = (h ^ row.loadUnaligned(fromByteOffset: w * 8, as: UInt64.self)) &* 0x100000001b3
      h ^= h >> 29
    }
    if words * 8 < width { for b in (words * 8)..<width { h = (h ^ UInt64(row.load(fromByteOffset: b, as: UInt8.self))) &* 0x100000001b3 } }
  }
  return h
}

if let vt = vtracks.first {
  do {
    let reader = try AVAssetReader(asset: asset)
    let out = AVAssetReaderTrackOutput(track: vt, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
    out.alwaysCopiesSampleData = false
    reader.add(out)
    reader.startReading()
    var n = 0
    while true {
      let more: Bool = autoreleasepool {
        guard let sb = out.copyNextSampleBuffer() else { return false }
        if let pb = CMSampleBufferGetImageBuffer(sb) {
          CVPixelBufferLockBaseAddress(pb, .readOnly)
          var h: UInt64 = 0xcbf29ce484222325
          h = hashPlane(pb, 0, h)
          h = hashPlane(pb, 1, h)
          CVPixelBufferUnlockBaseAddress(pb, .readOnly)
          print("f \(secs(CMSampleBufferGetPresentationTimeStamp(sb))) \(String(h, radix: 16))")
          n += 1
        }
        return true
      }
      if !more { break }
    }
    print("vstatus \(reader.status == .completed ? "completed" : "failed:\(reader.error?.localizedDescription ?? "?")") \(n)")
  } catch { print("vstatus failed:\(error)") }
}
if let at = atracks.first, CommandLine.arguments.count > 2 {
  // decoded at its own rate, then taken down to 8 kHz here at exact positions (AVAssetReader's own
  // rate conversion adds ~40 ppm, which would look like drift)
  do {
    let reader = try AVAssetReader(asset: asset)
    let out = AVAssetReaderTrackOutput(track: at, outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM,
      AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false, AVNumberOfChannelsKey: 1])
    reader.add(out)
    reader.startReading()
    FileManager.default.createFile(atPath: CommandLine.arguments[2], contents: nil)
    let fh = FileHandle(forWritingAtPath: CommandLine.arguments[2])!
    var n = 0, k = 0, consumed = 0
    var first = -1.0, step = 0.0
    var native: [Float] = []
    while true {
      let more: Bool = autoreleasepool {
        guard let sb = out.copyNextSampleBuffer() else { return false }
        if first < 0 {
          first = secs(CMSampleBufferGetPresentationTimeStamp(sb))
          let fd = CMSampleBufferGetFormatDescription(sb)!
          step = CMAudioFormatDescriptionGetStreamBasicDescription(fd)!.pointee.mSampleRate / 8000.0
        }
        let count = CMSampleBufferGetNumSamples(sb)
        n += count
        if let bb = CMSampleBufferGetDataBuffer(sb) {
          var len = 0
          var ptr: UnsafeMutablePointer<Int8>? = nil
          CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr)
          if let ptr = ptr {
            UnsafeRawPointer(ptr).withMemoryRebound(to: Float.self, capacity: len / 4) { native.append(contentsOf: UnsafeBufferPointer(start: $0, count: len / 4)) }
          }
        }
        var outBuf: [Float] = []
        while true {
          let pos = Double(k) * step
          let a = Int((pos - step / 2).rounded(.up)), b = Int((pos + step / 2).rounded(.down))
          if b >= consumed + native.count { break }
          var sum: Float = 0
          var cnt: Float = 0
          for i in max(a, consumed)...max(b, max(a, consumed)) { sum += native[i - consumed]; cnt += 1 }
          outBuf.append(sum / cnt)
          k += 1
        }
        let drop = min(max(0, Int((Double(k) * step - step / 2).rounded(.up)) - consumed), native.count)
        if drop > 0 { native.removeFirst(drop); consumed += drop }
        outBuf.withUnsafeBufferPointer { fh.write(Data(buffer: $0)) }
        return true
      }
      if !more { break }
    }
    fh.closeFile()
    print("astatus \(reader.status == .completed ? "completed" : "failed:\(reader.error?.localizedDescription ?? "?")") \(n) \(max(first, 0))")
  } catch { print("astatus failed:\(error)") }
}
`;
}
