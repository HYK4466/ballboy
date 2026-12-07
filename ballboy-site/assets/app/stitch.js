/* Rallies-only export: makes ONE ordinary video file (.mp4 or .mov) of the whole match with only the
 * points in it. Nothing is re-encoded and the video is never loaded into memory.
 *
 * An MP4/MOV file is a table of contents (the "moov" box: where every frame is and when it plays)
 * plus the frames themselves. We read only the table (a few MB, even for 2 hours), pick the frames
 * that belong to the points, and write a NEW table for them. The new file is a Blob made of
 * [new table, slice of the original, slice of the original, ...]. Blob slices are references to the
 * picked file, so a 6 GB match becomes a 1-2 GB file without the phone holding it in memory.
 *
 * Rules for each point:
 *   - Picture starts at the keyframe at or before the point's start (a cut without re-encoding must
 *     start on a keyframe) and ends at the first clean place at or after its end.
 *   - Sound is taken to line up with the picture. Sound frames are ~23 ms long and never line up with
 *     picture frames exactly, so each point's sound edges are chosen to cancel the error so far:
 *     the sound stays within half a sound frame of the picture, for 5 points or 150.
 *   - iPhone keyframes are HEVC "CRA" pictures. After a cut each one gets a 1-byte mark change to "BLA",
 *     the standard's splice mark, so a strict decoder starts fresh there instead of continuing the
 *     frame order of the far-away frames before the cut.
 *   - H.264 keyframes must be IDR pictures (phones write those). A cut at any other H.264 keyframe
 *     ("open GOP", from some desktop encoders) would not decode cleanly, so such files are refused.
 *
 * Also dropped: data tracks (iPhones carry several), and the movie's metadata (it holds the GPS place).
 * Used by app.js ("rallies-only video" button). Runs in Node too, for tools/stitch-check.mjs.
 *
 * Fragmented files (a moov with an "mvex" box, then "moof" + "mdat" pairs: written in pieces so an
 * unfinished recording still plays; ffmpeg, OBS and streaming tools write them) are read the same way.
 * Each moof lists its samples; they are added after the moov's own (often empty) list, so everything
 * after the reading is the same as for an ordinary file, and the new file is an ordinary one. A
 * recording cut off in its last fragment loses only that fragment.
 *
 * readCuts(file) gives the app the same rules before anything is saved: where a saved point can start
 * (the keyframes) and the exact part of the original each point will get (planVideo itself), so the
 * player, the editing strip and the totals show what the saved video will really contain.
 */

export class StitchError extends Error {
  /** @param {"format"|"fragmented"|"no-video"|"read"} code  @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "StitchError";
    this.code = code;
  }
}

const TOP_LEVEL = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip", "uuid", "pnot", "junk", "PICT",
  "meta", "udta", "styp", "sidx", "prfl", "pdin"]);
const HEVC = new Set(["hvc1", "hev1", "dvh1", "dvhe"]);
const AVC = new Set(["avc1", "avc2", "avc3", "avc4"]);
const MERGE_GAP = 64 * 1024;       // byte ranges closer than this are copied as one (the gap stays unused)
const MAX_SAMPLES = 20e6;          // per track; more means one sample per sound value (raw PCM), not handled
const U32 = 0x100000000;
const ROLL = ["roll", "prol"];     // the sample groups kept for sound (see rollGroups)
const UNMAPPED = 0xffffffff;       // a fragment sample no sbgp box mentions (it gets the sgpd's default)

const format = (msg) => new StitchError("format", msg);
const fragmented = (msg) => new StitchError("fragmented", msg);

/**
 * Builds the rallies-only video.
 * @param {Blob} file      the original video (a File in the browser)
 * @param {{start:number, end:number}[]} segments  seconds on the video's presentation timeline, sorted, not overlapping
 * @param {{cuts?: object, co64?: boolean, largeMdat?: boolean, patchHevc?: boolean, rollGroups?: boolean}} [opts]
 *        cuts: what readCuts(file) returned for this same file, so the table isn't read again.
 *        The rest is for testing only: force 64-bit chunk offsets / a 64-bit mdat header, or turn off the
 *        CRA->BLA mark change or the sound pre-roll group (to show what the checker catches without them)
 * @returns {Promise<{blob: Blob, type: string, ext: "mp4"|"mov", size: number, duration: number,
 *   points: {start:number, end:number, srcStart:number, srcEnd:number, outStart:number, outEnd:number}[],
 *   tracks: object[]}>}
 */
export async function stitchRallies(file, segments, opts = {}) {
  const src = opts.cuts && opts.cuts.file === file && opts.cuts.source ? opts.cuts.source : await openMovie(file);
  const { top, movie, video, others } = src;

  const plan = planVideo(video, cleanSegments(segments), movie.timescale, src.line);
  if (!plan.blocks.length) throw new RangeError("none of the points are inside the video");
  const patches = await keyframeMarks(file, video, plan, opts.patchHevc !== false);

  const outs = [videoOutput(video, plan, movie.timescale),
    ...others.map((t) => alignedOutput(t, video, plan, movie.timescale)).filter((o) => o.keep.length)];
  for (const o of outs) { o.chunks = chunkList(o.track, o.keep); o.keepRoll = opts.rollGroups !== false; }
  const spans = layoutSpans(outs, file.size, opts.gap ?? MERGE_GAP);
  const header = writeHeader(top, movie, outs, spans, opts);
  const parts = [header.bytes, ...spanParts(file, spans.list, patches)];
  const ext = top.isMov ? "mov" : "mp4", type = ext === "mov" ? "video/quicktime" : "video/mp4";
  const blob = new Blob(parts, { type });
  return {
    blob, type, ext,
    size: blob.size,
    duration: header.duration,
    points: plan.points,
    tracks: outs.map((o) => o.info),
  };
}

/**
 * For the app, read once when a video is opened (a few MB of table, never the video itself):
 *   keyTimes  Float64Array, seconds: where a point of the saved video can start (the keyframes, plus
 *             the start of the video). A point asked to start at one of these exact numbers starts there.
 *   frame     seconds: the video's usual frame length
 *   cut(segments)  [{start, end}] for each point (sorted, not overlapping): the part of the original
 *             it really gets in the saved video. This is planVideo itself, so it can't drift from it:
 *             a start moves back to its keyframe, an end forward to the next clean cut, and a point
 *             closer than a keyframe to the one before shares its piece (the gap goes to one of them).
 *   startAt(t), endAt(t)  where a lone point asked to start / end at t really starts / ends. Ends
 *             move later by up to a few frames: with B-frames a cut is only clean between groups of
 *             frames (every 4 frames, 0.13 s, on iPhone video).
 * Throws a StitchError for files that can't be saved as one file, like stitchRallies.
 * Pass the result back as stitchRallies(file, segments, {cuts}) to skip reading the table again.
 */
export async function readCuts(file) {
  const source = await openMovie(file);
  const { video: v, movie, line } = source;
  const { cts, keys, toMedia, toSec, winStart, winEnd } = line;

  const times = [toSec(winStart)];
  for (let k = 0; k < keys.length; k++) {
    const c = cts(keys[k]);
    if (c <= winStart || c >= winEnd) continue;
    // seconds -> media ticks -> seconds can come back a hair early, which would pick the keyframe
    // before; nudge each time up to the first number that maps onto its keyframe
    let sec = toSec(c);
    for (let guard = 0; toMedia(sec) < c && guard < 8; guard++) sec += Math.max(Math.abs(sec), 1) * Number.EPSILON;
    times.push(sec);
  }
  const keyTimes = Float64Array.from(times).sort();

  // the usual frame length: the median decode step
  const step = new Float64Array(Math.min(v.n - 1, 4000));
  for (let i = 0; i < step.length; i++) {
    const j = Math.floor((i * (v.n - 1)) / step.length);
    step[i] = v.dts[j + 1] - v.dts[j];
  }
  step.sort();
  const frame = step.length ? step[step.length >> 1] / v.timescale : 1 / 30;

  const cut = (segments) => planVideo(v, cleanSegments(segments), movie.timescale, line).points
    .map((p) => ({ start: p.srcStart, end: p.srcEnd }));
  return {
    file, source, keyTimes, frame, cut,
    // planVideo's own rule (the keyframe at or before t), but answered with the keyTimes number, so
    // it can be stored as a start and still mean that keyframe (tools/stitch-check.mjs compares both)
    startAt(t) {
      let lo = 0, hi = keyTimes.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (keyTimes[mid] <= t) lo = mid; else hi = mid - 1; }
      return keyTimes[lo];
    },
    endAt: (t) => cut([{ start: Math.max(0, t - 0.5), end: t }])[0].end,
  };
}

/** Reads and checks the table: the movie, its main picture track, and the tracks that go with it. */
async function openMovie(file) {
  const top = await readTop(file);
  const movie = parseMovie(top.moov, top.moovHeader);
  const video = pickVideo(movie.tracks);
  if (!video) throw new StitchError("no-video", "this file has no video track");
  if (movie.trex) {
    checkPlayable(video);                 // before reading every fragment for nothing
    await readFragments(file, top.moovEnd, movie);
    // an ordinary file with an empty track is refused while its table is read (parseSamples)
    if (movie.tracks.some((t) => !t.n)) throw format("a track has no samples (no complete fragment yet?)");
  }
  const others = movie.tracks.filter((t) => t !== video && (t.kind === "audio" || (t.kind === "video" && !t.sync && !t.ctts)));
  for (const t of [video, ...others]) checkPlayable(t);
  return { top, movie, video, others, line: videoLine(video) };
}

/* ---------- reading ---------- */

async function readBytes(file, start, end) {
  try {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  } catch (e) {
    throw new StitchError("read", "could not read the video file (" + ((e && e.message) || e) + ")");
  }
}

function fourcc(dv, p) {
  return String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));
}

/** Walks the top-level boxes (reading 16 bytes each) until the moov box, then reads the moov. */
async function readTop(file) {
  const size = file.size;
  let pos = 0, ftyp = null, first = true;
  while (pos + 8 <= size) {
    const h = await readBytes(file, pos, Math.min(size, pos + 16));
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let boxSize = dv.getUint32(0), header = 8;
    const type = fourcc(dv, 4);
    if (first && !TOP_LEVEL.has(type)) throw format("not an MP4 or MOV video");
    first = false;
    if (boxSize === 1) {
      if (h.length < 16) break;
      boxSize = dv.getUint32(8) * U32 + dv.getUint32(12);
      header = 16;
    } else if (boxSize === 0) boxSize = size - pos;
    if (boxSize < header) throw format("broken box at byte " + pos);
    // a fragmented file has its moov first; fragments before it are a stream's pieces without their
    // start, or a layout we don't know
    if (type === "moof") throw fragmented("movie fragments before the moov box");
    if (type === "ftyp" && !ftyp) {
      if (boxSize > 4096) throw format("broken ftyp box");
      ftyp = await readBytes(file, pos, pos + boxSize);
    }
    if (type === "moov") {
      if (pos + boxSize > size) throw format("the moov box is cut off (unfinished recording?)");
      const moov = await readBytes(file, pos, pos + boxSize);
      const brand = ftyp ? String.fromCharCode(ftyp[8], ftyp[9], ftyp[10], ftyp[11]) : "qt  ";
      return { ftyp, moov, moovHeader: header, moovEnd: pos + boxSize, isMov: brand === "qt  " };
    }
    pos += boxSize;
  }
  throw format("no moov box (not an MP4/MOV file, or an unfinished recording)");
}

/** Child boxes of [start, end) in an in-memory buffer: {type, start, body, end}. */
function boxes(dv, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), body = p + 8;
    const type = fourcc(dv, p + 4);
    if (size === 1) { size = dv.getUint32(p + 8) * U32 + dv.getUint32(p + 12); body = p + 16; }
    else if (size === 0) size = end - p;
    if (size < body - p || p + size > end) throw format(`broken ${type} box`);
    out.push({ type, start: p, body, end: p + size });
    p += size;
  }
  return out;
}

const pick = (list, type) => list.find((b) => b.type === type);

function parseMovie(buf, moovHeader) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const kids = boxes(dv, moovHeader, buf.length);
  if (pick(kids, "cmov")) throw format("compressed moov (old QuickTime)");
  const mvhd = pick(kids, "mvhd");
  if (!mvhd) throw format("no mvhd box");
  const timescale = dv.getUint8(mvhd.body) === 1 ? dv.getUint32(mvhd.body + 20) : dv.getUint32(mvhd.body + 12);
  if (!timescale) throw format("movie timescale is 0");
  // mvex: the file may go on in fragments after the moov (trex = each track's defaults for them)
  const mvex = pick(kids, "mvex");
  const trex = mvex ? parseTrex(dv, mvex) : null;
  const tracks = [];
  for (const b of kids) if (b.type === "trak") {
    const t = parseTrack(dv, buf, b, timescale, !!trex);
    if (t) tracks.push(t);
  }
  return { buf, dv, kids, mvhd, timescale, tracks, trex };
}

/** One trak box -> its timing, codec and sample tables. Returns null for tracks we drop. */
function parseTrack(dv, buf, trak, movieTs, fragments) {
  const kids = boxes(dv, trak.body, trak.end);
  const tkhd = pick(kids, "tkhd"), mdia = pick(kids, "mdia");
  if (!tkhd || !mdia) throw format("broken trak box");
  const mdiaKids = boxes(dv, mdia.body, mdia.end);
  const mdhd = pick(mdiaKids, "mdhd"), hdlr = pick(mdiaKids, "hdlr"), minf = pick(mdiaKids, "minf");
  if (!mdhd || !hdlr || !minf) throw format("broken mdia box");
  const handler = fourcc(dv, hdlr.body + 8);
  const kind = handler === "vide" ? "video" : handler === "soun" ? "audio" : null;
  if (!kind) return null;
  const minfKids = boxes(dv, minf.body, minf.end);
  const stbl = pick(minfKids, "stbl");
  if (!stbl) throw format("no sample table");
  const stblKids = boxes(dv, stbl.body, stbl.end);
  const timescale = dv.getUint8(mdhd.body) === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
  if (!timescale) throw format("track timescale is 0");
  const stsd = pick(stblKids, "stsd");
  if (!stsd) throw format("no sample description");
  const entries = sampleEntries(dv, stsd);
  const t = {
    kind, timescale, trak, kids, mdia, mdiaKids, minf, minfKids, stblKids, stsd, entries,
    id: dv.getUint32(tkhd.body + (dv.getUint8(tkhd.body) === 1 ? 20 : 12)),
    enabled: (dv.getUint32(tkhd.body) & 1) === 1,
    codec: entries.length ? entries[0].type : "????",
    nalLength: nalLengthSize(dv, entries[0]),
    selfContained: selfContained(dv, minfKids, entries),
    edit: parseEdit(dv, pick(kids, "edts"), movieTs, timescale),
    ...parseSamples(dv, stblKids, fragments),
  };
  return t;
}

function sampleEntries(dv, stsd) {
  const count = dv.getUint32(stsd.body + 4), out = [];
  let p = stsd.body + 8;
  for (let i = 0; i < count && p + 16 <= stsd.end; i++) {
    const size = dv.getUint32(p);
    if (size < 16 || p + size > stsd.end) throw format("broken sample description");
    out.push({ type: fourcc(dv, p + 4), dref: dv.getUint16(p + 14), start: p, end: p + size });
    p += size;
  }
  return out;
}

/** H.264/HEVC samples are NAL units with a 1-4 byte length in front; the size is in the avcC/hvcC box. */
function nalLengthSize(dv, entry) {
  const hevc = entry && HEVC.has(entry.type);
  if (!entry || !(hevc || AVC.has(entry.type))) return 0;
  try {
    const cfg = pick(boxes(dv, entry.start + 86, entry.end), hevc ? "hvcC" : "avcC");
    return cfg ? (dv.getUint8(cfg.body + (hevc ? 21 : 4)) & 3) + 1 : 4;
  } catch (e) {
    return 4;
  }
}

/** False when the samples live in another file (a dref entry without the "self-contained" flag). */
function selfContained(dv, minfKids, entries) {
  const dinf = pick(minfKids, "dinf");
  if (!dinf) return true;
  const dref = pick(boxes(dv, dinf.body, dinf.end), "dref");
  if (!dref) return true;
  const refs = boxes(dv, dref.body + 8, dref.end);
  return entries.every((e) => {
    const r = refs[Math.max(1, e.dref) - 1];
    return r && (dv.getUint32(r.body) & 1) === 1;
  });
}

/**
 * The edit list says when the track's media plays on the movie's clock. Phones write one edit,
 * sometimes after an empty one (a start delay). Returns {delaySec, media, lengthSec}: media time
 * `media` plays at movie second `delaySec`, for `lengthSec` seconds.
 */
function parseEdit(dv, edts, movieTs, mediaTs) {
  const none = { delaySec: 0, media: 0, lengthSec: Infinity };
  const elst = edts && pick(boxes(dv, edts.body, edts.end), "elst");
  if (!elst) return none;
  const v = dv.getUint8(elst.body), n = dv.getUint32(elst.body + 4), step = v === 1 ? 20 : 12;
  if (elst.body + 8 + n * step > elst.end) throw format("broken edit list");
  let delay = 0, media = null, length = 0;
  for (let i = 0; i < n; i++) {
    const p = elst.body + 8 + i * step;
    const dur = v === 1 ? dv.getUint32(p) * U32 + dv.getUint32(p + 4) : dv.getUint32(p);
    const mt = v === 1 ? dv.getInt32(p + 8) * U32 + dv.getUint32(p + 12) : dv.getInt32(p + 4);
    const rate = dv.getInt32(p + (v === 1 ? 16 : 8));
    if (mt === -1) {
      if (media !== null) break;               // empty time after the media: the track simply ends
      delay += dur;
      continue;
    }
    if (rate !== 0x10000) throw format("edit list changes speed (slow motion edit?)");
    if (media === null) { media = mt; length = dur; continue; }
    const expected = media + (length * mediaTs) / movieTs;
    if (Math.abs(mt - expected) > mediaTs / movieTs + 1) throw format("edit list with cuts in it");
    length += dur;
  }
  if (media === null) return none;
  return { delaySec: delay / movieTs, media, lengthSec: length ? length / movieTs : Infinity };
}

/**
 * Sample tables -> typed arrays, one entry per sample (decode order). With `fragments` (the movie has
 * an mvex box) the table may be empty: the samples are then all in the fragments (readFragments).
 */
function parseSamples(dv, kids, fragments) {
  const need = (b, what) => { if (!b) throw format("missing " + what + " box"); return b; };
  const fits = (b, bytes) => { if (b.body + bytes > b.end) throw format(`broken ${b.type} box`); };

  // sizes
  let n, sizes, fixedSize = 0;
  const stsz = pick(kids, "stsz"), stz2 = pick(kids, "stz2");
  if (fragments) {
    const box = stsz || stz2;
    if (!box || box.body + 12 > box.end || !dv.getUint32(box.body + 8)) return noSamples();
  }
  if (stsz) {
    fixedSize = dv.getUint32(stsz.body + 4);
    n = dv.getUint32(stsz.body + 8);
    checkCount(n);
    sizes = new Uint32Array(n);
    if (fixedSize) sizes.fill(fixedSize);
    else {
      fits(stsz, 12 + 4 * n);
      for (let i = 0; i < n; i++) sizes[i] = dv.getUint32(stsz.body + 12 + 4 * i);
    }
  } else {
    need(stz2, "stsz");
    const field = dv.getUint8(stz2.body + 7);
    n = dv.getUint32(stz2.body + 8);
    checkCount(n);
    fits(stz2, 12 + Math.ceil((n * field) / 8));
    sizes = new Uint32Array(n);
    const p0 = stz2.body + 12;
    for (let i = 0; i < n; i++) {
      if (field === 16) sizes[i] = dv.getUint16(p0 + 2 * i);
      else if (field === 8) sizes[i] = dv.getUint8(p0 + i);
      else if (field === 4) { const b = dv.getUint8(p0 + (i >> 1)); sizes[i] = i & 1 ? b & 15 : b >> 4; }
      else throw format("broken stz2 box");
    }
  }
  if (!n) throw format("a track has no samples");

  // decode times
  const stts = need(pick(kids, "stts"), "stts");
  const dts = new Float64Array(n + 1);
  {
    const e = dv.getUint32(stts.body + 4);
    fits(stts, 8 + 8 * e);
    let i = 0, t = 0, delta = 0;
    for (let k = 0; k < e && i < n; k++) {
      const count = dv.getUint32(stts.body + 8 + 8 * k);
      delta = dv.getUint32(stts.body + 12 + 8 * k);
      for (let j = 0; j < count && i < n; j++) { dts[i++] = t; t += delta; }
    }
    while (i < n) { dts[i++] = t; t += delta; }
    dts[n] = t;
  }

  // composition offsets (B-frames). Read as signed for both versions: Apple writes negative v0 values.
  let ctts = null, cttsVersion = 0;
  const cttsBox = pick(kids, "ctts");
  if (cttsBox) {
    cttsVersion = dv.getUint8(cttsBox.body);
    const e = dv.getUint32(cttsBox.body + 4);
    fits(cttsBox, 8 + 8 * e);
    ctts = new Int32Array(n);
    let i = 0;
    for (let k = 0; k < e && i < n; k++) {
      const count = dv.getUint32(cttsBox.body + 8 + 8 * k), off = dv.getInt32(cttsBox.body + 12 + 8 * k);
      for (let j = 0; j < count && i < n; j++) ctts[i++] = off;
    }
  }

  // keyframes (no stss = every sample is one)
  let sync = null;
  const stss = pick(kids, "stss");
  if (stss) {
    const e = dv.getUint32(stss.body + 4);
    fits(stss, 8 + 4 * e);
    if (e) {
      sync = new Uint8Array(n);
      for (let k = 0; k < e; k++) {
        const s = dv.getUint32(stss.body + 8 + 4 * k) - 1;
        if (s < n) sync[s] = 1;
      }
      if (e >= n && sync.every((x) => x)) sync = null;
    }
  }

  // chunks -> byte offset of every sample
  const stco = pick(kids, "stco"), co64 = pick(kids, "co64");
  const co = need(stco || co64, "stco");
  const nChunks = dv.getUint32(co.body + 4);
  fits(co, 8 + (co64 && !stco ? 8 : 4) * nChunks);
  const chunkOffset = new Float64Array(nChunks);
  for (let c = 0; c < nChunks; c++) {
    chunkOffset[c] = stco ? dv.getUint32(stco.body + 8 + 4 * c)
      : dv.getUint32(co64.body + 8 + 8 * c) * U32 + dv.getUint32(co64.body + 12 + 8 * c);
  }
  const stsc = need(pick(kids, "stsc"), "stsc");
  const e = dv.getUint32(stsc.body + 4);
  fits(stsc, 8 + 12 * e);
  const offsets = new Float64Array(n), chunkOf = new Uint32Array(n), chunkSdi = new Uint32Array(nChunks);
  let s = 0;
  for (let k = 0; k < e; k++) {
    const p = stsc.body + 8 + 12 * k;
    const firstChunk = dv.getUint32(p) - 1, perChunk = dv.getUint32(p + 4), sdi = dv.getUint32(p + 8);
    const next = k + 1 < e ? dv.getUint32(p + 12) - 1 : nChunks;
    for (let c = firstChunk; c < next && c < nChunks; c++) {
      chunkSdi[c] = sdi;
      let off = chunkOffset[c];
      for (let j = 0; j < perChunk && s < n; j++) {
        offsets[s] = off;
        chunkOf[s] = c;
        off += sizes[s++];
      }
    }
  }
  if (s < n) throw format("sample table does not place every sample");
  return { n, sizes, fixedSize, dts, ctts, cttsVersion, sync, offsets, chunkOf, chunkSdi, groups: rollGroups(dv, kids, n) };
}

/** What parseSamples gives for a fragmented file's empty table. */
function noSamples() {
  return { n: 0, sizes: new Uint32Array(0), fixedSize: 0, dts: new Float64Array(1), ctts: null, cttsVersion: 0, sync: null,
    offsets: new Float64Array(0), chunkOf: new Uint32Array(0), chunkSdi: new Uint32Array(0), groups: [] };
}

/**
 * Sound "roll" / "prol" sample groups (pre-roll: how many earlier packets a decoder needs). Apple
 * writes one for AAC, and AVFoundation needs it: without it, it assumes 2112 samples of encoder delay
 * ON TOP of the edit list and plays the sound 48 ms early. Returns [{type, sgpd (the box's bytes),
 * group index per sample}]. Other groups are dropped (the HEVC "sync" group would name the NAL type
 * we change).
 */
function rollGroups(dv, kids, n) {
  const out = [];
  for (const sbgp of kids.filter((b) => b.type === "sbgp")) {
    const type = fourcc(dv, sbgp.body + 4);
    if (!ROLL.includes(type)) continue;
    const sgpd = kids.find((b) => b.type === "sgpd" && fourcc(dv, b.body + 4) === type);
    if (!sgpd) continue;
    out.push({ type, sgpd: boxBytes(dv, sgpd), index: sbgpIndex(dv, sbgp, n, 0) });
  }
  return out;
}

/** An sbgp box -> the group index of each of n samples (`fill` for samples past its end). */
function sbgpIndex(dv, sbgp, n, fill) {
  const v = dv.getUint8(sbgp.body);
  let p = sbgp.body + 8 + (v === 1 ? 4 : 0);
  const e = dv.getUint32(p);
  p += 4;
  if (p + 8 * e > sbgp.end) throw format("broken sbgp box");
  const index = new Uint32Array(n);
  let i = 0;
  for (let k = 0; k < e && i < n; k++) {
    const count = dv.getUint32(p + 8 * k), g = dv.getUint32(p + 8 * k + 4);
    for (let j = 0; j < count && i < n; j++) index[i++] = g;
  }
  if (fill) index.fill(fill, i);
  return index;
}

const boxBytes = (dv, b) => new Uint8Array(dv.buffer, dv.byteOffset + b.start, b.end - b.start);

function checkCount(n) {
  if (n > MAX_SAMPLES) throw format("too many samples in one track (uncompressed sound?)");
}

function checkPlayable(t) {
  for (const e of t.entries) {
    if (["encv", "enca", "drmi", "drms"].includes(e.type)) throw format("the video is encrypted");
  }
  if (!t.selfContained) throw format("the samples are in another file");
}

/** The main picture track: the first enabled video track. */
function pickVideo(tracks) {
  const videos = tracks.filter((t) => t.kind === "video");
  return videos.find((t) => t.enabled) || videos[0] || null;
}

function cleanSegments(segments) {
  return (segments || [])
    .map((s) => ({ start: +s.start, end: +s.end }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end))
    .sort((a, b) => a.start - b.start);
}

/* ---------- fragmented files ---------- */

/** mvex/trex boxes: per track id, the defaults its fragments' samples take. */
function parseTrex(dv, mvex) {
  const out = new Map();
  for (const b of boxes(dv, mvex.body, mvex.end)) {
    if (b.type !== "trex") continue;
    if (b.body + 24 > b.end) throw format("broken trex box");
    out.set(dv.getUint32(b.body + 4), { sdi: dv.getUint32(b.body + 8), duration: dv.getUint32(b.body + 12),
      size: dv.getUint32(b.body + 16), flags: dv.getUint32(b.body + 20) });
  }
  return out;
}

/**
 * Reads every moof after the moov and adds its samples to the tracks, after the moov's own. A 2-hour
 * match can have thousands of fragments and each read of a File is a separate trip in the browser, so
 * there is one read per moof: it starts at the moof, is a little longer than the moofs so far, and so
 * also takes in the header of the mdat after it (whose size says where the next moof is). The video
 * itself is never read (a read may take a little of the mdat after a moof: the slack for its size).
 * Stops at the first moof whose samples run past the end of the file, or at bytes that are not a box:
 * an unfinished recording keeps every complete fragment.
 */
async function readFragments(file, from, movie) {
  const size = file.size;
  const tracks = new Map();         // track id -> {t: our track (null: dropped), trex, next decode time, runs}
  for (const [id, trex] of movie.trex) {
    const t = movie.tracks.find((x) => x.id === id) || null;
    tracks.set(id, { t, trex, next: t ? t.dts[t.n] : 0, runs: [] });
  }
  let buf = new Uint8Array(0), bufAt = 0, dv = new DataView(buf.buffer), ahead = 1024, last = 0;
  const load = async (p, n) => {     // [p, p + n) into buf (cut at the end of the file); returns p's place in it
    n = Math.min(n, size - p);
    if (p < bufAt || p + n > bufAt + buf.length) {
      buf = await readBytes(file, p, Math.min(size, p + Math.max(n, ahead)));
      bufAt = p;
      dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    return p - bufAt;
  };
  for (let pos = from; pos + 8 <= size;) {
    const q = await load(pos, 16);
    let boxSize = dv.getUint32(q), header = 8;
    const type = fourcc(dv, q + 4);
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;                     // zeros or garbage after an unfinished recording
    if (boxSize === 1) {
      if (size - pos < 16) break;
      boxSize = dv.getUint32(q + 8) * U32 + dv.getUint32(q + 12);
      header = 16;
    } else if (boxSize === 0) boxSize = size - pos;
    if (boxSize < header) break;
    if (type === "moof") {
      if (pos + boxSize > size) break;                               // cut off inside the moof
      const m = await load(pos, boxSize + 16);
      const frag = parseMoof(dv, m + header, m + boxSize, pos, tracks);
      if (frag.end > size) break;                                    // its samples are cut off
      for (const r of frag.runs) if (r.s.t) r.s.runs.push(r);
      // the next read: as long as the larger of the last two moofs, and some (files with one moof
      // per track alternate two sizes)
      ahead = Math.ceil(Math.max(boxSize, last) * 1.25) + 16 + 256;
      last = boxSize;
    }
    pos += boxSize;
  }
  for (const s of tracks.values()) if (s.t && s.runs.length) addRuns(s.t, s.runs, movie.dv);
}

/**
 * One moof -> its sample runs (one per trun), not yet added to the tracks, and where its sample data
 * ends. Where a run's samples are follows the standard: a traf's data starts at its base-data-offset,
 * else at the moof (default-base-is-moof, or the first traf), else where the previous traf's data
 * ended; a trun's data-offset counts from there, and a trun without one follows the run before it.
 * Decode times start at the traf's tfdt, else where the track's previous run ended.
 */
function parseMoof(dv, start, end, moofPos, tracks) {
  const runs = [];
  let prevEnd = moofPos, dataEnd = 0, first = true;
  for (const traf of boxes(dv, start, end)) {
    if (traf.type !== "traf") continue;
    const kids = boxes(dv, traf.body, traf.end), tfhd = pick(kids, "tfhd");
    if (!tfhd || tfhd.body + 8 > tfhd.end) throw format("broken traf box");
    const tf = dv.getUint32(tfhd.body) & 0xffffff, id = dv.getUint32(tfhd.body + 4);
    const s = tracks.get(id);
    if (!s) throw format(`broken fragment (no trex box for track ${id})`);
    let p = tfhd.body + 8;
    const field = (wide) => {
      if (p + (wide ? 8 : 4) > tfhd.end) throw format("broken tfhd box");
      const x = wide ? dv.getUint32(p) * U32 + dv.getUint32(p + 4) : dv.getUint32(p);
      p += wide ? 8 : 4;
      return x;
    };
    const base = tf & 1 ? field(true) : tf & 0x20000 || first ? moofPos : prevEnd;
    const d = {
      sdi: tf & 2 ? field() : s.trex.sdi,
      duration: tf & 8 ? field() : s.trex.duration,
      size: tf & 0x10 ? field() : s.trex.size,
      flags: tf & 0x20 ? field() : s.trex.flags,
    };
    first = false;
    const tfdt = pick(kids, "tfdt");
    if (tfdt) {
      if (tfdt.body + 8 > tfdt.end) throw format("broken tfdt box");
      s.next = dv.getUint8(tfdt.body) === 1 ? dv.getUint32(tfdt.body + 4) * U32 + dv.getUint32(tfdt.body + 8) : dv.getUint32(tfdt.body + 4);
    }
    if (tf & 0x10000) {                                    // duration-is-empty: a gap in the track, no samples
      s.next += d.duration;
      prevEnd = base;
      continue;
    }
    const own = [];
    let at = base;
    for (const b of kids) {
      if (b.type !== "trun") continue;
      const r = parseTrun(dv, b, d, base, at, s.next);
      at = r.offset + r.bytes;
      s.next = r.dts0 + r.ticks;
      dataEnd = Math.max(dataEnd, at);
      if (r.n) { r.s = s; r.sdi = d.sdi; own.push(r); }
    }
    prevEnd = at;
    trafGroups(dv, kids, own);
    runs.push(...own);
  }
  return { runs, end: dataEnd };
}

/** One trun box: its samples' durations, sizes, flags and composition offsets, and where they are. */
function parseTrun(dv, b, d, base, at, time) {
  if (b.body + 8 > b.end) throw format("broken trun box");
  const version = dv.getUint8(b.body), f = dv.getUint32(b.body) & 0xffffff, n = dv.getUint32(b.body + 4);
  checkCount(n);
  const hasDur = f & 0x100, hasSize = f & 0x200, hasFlags = f & 0x400, hasCto = f & 0x800;
  let p = b.body + 8;
  const need = (f & 1 ? 4 : 0) + (f & 4 ? 4 : 0) + 4 * n * (!!hasDur + !!hasSize + !!hasFlags + !!hasCto);
  if (p + need > b.end) throw format("broken trun box");
  let offset = at, firstFlags = null;
  if (f & 1) { offset = base + dv.getInt32(p); p += 4; }
  if (f & 4) { firstFlags = dv.getUint32(p); p += 4; }
  if (offset < 0) throw format("broken trun box");
  const dur = new Uint32Array(n), size = new Uint32Array(n), flags = new Uint32Array(n);
  const cto = hasCto ? new Int32Array(n) : null;
  let bytes = 0, ticks = 0;
  for (let i = 0; i < n; i++) {
    if (hasDur) { dur[i] = dv.getUint32(p); p += 4; } else dur[i] = d.duration;
    if (hasSize) { size[i] = dv.getUint32(p); p += 4; } else size[i] = d.size;
    if (hasFlags) { flags[i] = dv.getUint32(p); p += 4; } else flags[i] = i === 0 && firstFlags !== null ? firstFlags : d.flags;
    // read as signed in both versions, like the moov's ctts: version 0 means unsigned, but a value past
    // 2^31 can only be a negative offset written under the wrong version, and ffmpeg reads it signed too
    if (cto) { cto[i] = dv.getInt32(p); p += 4; }
    bytes += size[i];
    ticks += dur[i];
  }
  return { n, offset, bytes, dts0: time, ticks, dur, size, flags, cto, version, groups: [] };
}

/**
 * A traf's roll/prol sbgp boxes, split over its runs: per run, the group index of each sample
 * (UNMAPPED past the sbgp's end) and the traf's own sgpd entries (see fragmentGroups).
 */
function trafGroups(dv, kids, own) {
  let n = 0;
  for (const r of own) n += r.n;
  for (const sbgp of kids) {
    if (sbgp.type !== "sbgp" || !ROLL.includes(fourcc(dv, sbgp.body + 4))) continue;
    const type = fourcc(dv, sbgp.body + 4);
    const sgpd = kids.find((b) => b.type === "sgpd" && fourcc(dv, b.body + 4) === type);
    const local = sgpd ? sgpdEntries(dv, sgpd) : [];
    const index = sbgpIndex(dv, sbgp, n, UNMAPPED);
    let k = 0;
    for (const r of own) { r.groups.push({ type, index: index.subarray(k, k + r.n), local }); k += r.n; }
  }
}

/**
 * Adds a track's fragment runs (file order) after its moov samples. Each run is one chunk; a sample is
 * a keyframe when its flags don't have sample_is_non_sync_sample (0x10000). A run's decode times
 * follow its tfdt, as ffmpeg and so Chrome and Edge show them: a gap before a fragment lengthens the
 * sample before it, and a first tfdt above 0 starts the track that much later. AVFoundation (Safari)
 * starts the track at 0 whatever the first tfdt says, so for such a file (a piece cut out of a live
 * stream; recorders start at 0) Safari shows other times than the app reads.
 */
function addRuns(t, runs, dv) {
  const n0 = t.n, c0 = t.chunkSdi.length;
  let n = n0;
  for (const r of runs) n += r.n;
  checkCount(n);
  const sizes = new Uint32Array(n), offsets = new Float64Array(n), dts = new Float64Array(n + 1);
  const chunkOf = new Uint32Array(n), chunkSdi = new Uint32Array(c0 + runs.length), sync = new Uint8Array(n);
  const ctts = t.ctts || runs.some((r) => r.cto) ? new Int32Array(n) : null;
  sizes.set(t.sizes);
  offsets.set(t.offsets);
  dts.set(t.dts.subarray(0, n0));
  chunkOf.set(t.chunkOf);
  chunkSdi.set(t.chunkSdi);
  if (t.ctts) ctts.set(t.ctts);
  if (t.sync) sync.set(t.sync); else sync.fill(1, 0, n0);
  let i = n0;
  runs.forEach((r, c) => {
    if (i && !(r.dts0 > dts[i - 1])) throw fragmented("fragment decode times go backwards");
    chunkSdi[c0 + c] = r.sdi;
    for (let j = 0, d = r.dts0, off = r.offset; j < r.n; j++, i++) {
      sizes[i] = r.size[j];
      offsets[i] = off;
      off += r.size[j];
      dts[i] = d;
      d += r.dur[j];
      chunkOf[i] = c0 + c;
      if (r.cto) ctts[i] = r.cto[j];
      sync[i] = r.flags[j] & 0x10000 ? 0 : 1;
    }
  });
  const lastRun = runs[runs.length - 1];
  dts[n] = lastRun.dts0 + lastRun.ticks;
  let lowest = 0;
  if (ctts) for (let k = 0; k < n; k++) if (ctts[k] < lowest) lowest = ctts[k];
  const groups = fragmentGroups(dv, t, runs, n);
  Object.assign(t, {
    n, sizes, fixedSize: 0, dts, ctts, sync: sync.every((x) => x) ? null : sync, offsets, chunkOf, chunkSdi, groups,
    // signed offsets (version 1 truns) need a version 1 ctts in the new file
    cttsVersion: runs.some((r) => r.cto && r.version === 1) ? 1 : t.cttsVersion,
    // the moov was written before the fragments, so its edit can only cover the samples it had then
    // (Apple's unfinished recordings: the first 2 s); ffmpeg and AVFoundation play the edit's media
    // on through the fragments, and so do we
    edit: { ...t.edit, lengthSec: Infinity },
    // ffmpeg, and so Chrome, shows fragment samples this much later than the file says (see videoLine)
    late: lowest < 0 ? -lowest : 0,
  });
}

/**
 * Sound pre-roll groups (see rollGroups) of a track with fragments, as the new file's one sgpd + sbgp.
 * The moov's sgpd lists the entries and each traf's sbgp maps its samples to them, or (index 0x10001
 * on) to entries of the traf's own sgpd: those are added after the moov's, as one sgpd must hold them
 * all in the new file. A sample no sbgp mentions gets the moov sgpd's default entry (version 2), else
 * none. The moov's sgpd is kept even if no sample maps to it (ffmpeg's fragments map none), so the new
 * file says what the source says.
 */
function fragmentGroups(dv, t, runs, n) {
  const out = [];
  for (const type of ROLL) {
    const box = t.stblKids.find((b) => b.type === "sgpd" && fourcc(dv, b.body + 4) === type);
    if (!box && !runs.some((r) => r.groups.some((g) => g.type === type && g.local.length))) continue;
    const entries = box ? sgpdEntries(dv, box) : [], inMoov = entries.length;
    const dflt = box && dv.getUint8(box.body) >= 2 ? dv.getUint32(box.body + 12) : 0;
    const sbgp = t.stblKids.find((b) => b.type === "sbgp" && fourcc(dv, b.body + 4) === type);
    const index = new Uint32Array(n);
    if (sbgp) index.set(sbgpIndex(dv, sbgp, t.n, dflt)); else index.fill(dflt, 0, t.n);
    let i = t.n, added = false;
    for (const r of runs) {
      const g = r.groups.find((x) => x.type === type);
      for (let j = 0; j < r.n; j++, i++) {
        let x = g ? g.index[j] : UNMAPPED;
        if (x === UNMAPPED) x = dflt;
        else if (x > 0x10000) {                       // the traf's own entry: the same entry in the new sgpd
          const roll = g.local[x - 0x10001];
          x = roll === undefined ? 0 : entries.indexOf(roll) + 1;
          if (roll !== undefined && !x) { entries.push(roll); x = entries.length; added = true; }
        } else if (x > inMoov) x = 0;                 // names an entry the moov doesn't have
        index[i] = x;
      }
    }
    if (entries.length) out.push({ type, sgpd: box && !added ? boxBytes(dv, box) : sgpdBox(type, entries), index });
  }
  return out;
}

/** The roll distances (int16) a roll/prol sgpd box lists. */
function sgpdEntries(dv, b) {
  const v = dv.getUint8(b.body), out = [];
  const len = v >= 1 ? dv.getUint32(b.body + 8) : 2;
  let p = b.body + (v >= 2 ? 16 : v === 1 ? 12 : 8);
  if (p + 4 > b.end) throw format("broken sgpd box");
  const count = dv.getUint32(p);
  p += 4;
  for (let k = 0; k < count; k++) {
    let l = len;
    if (!l) { if (p + 4 > b.end) throw format("broken sgpd box"); l = dv.getUint32(p); p += 4; }
    if (l < 2 || p + l > b.end) throw format("broken sgpd box");
    out.push(dv.getInt16(p));
    p += l;
  }
  return out;
}

function sgpdBox(type, entries) {
  return fullBox("sgpd", 1, 0, 12 + 2 * entries.length, (dv, p) => {
    for (let i = 0; i < 4; i++) dv.setUint8(p + i, type.charCodeAt(i));
    dv.setUint32(p + 4, 2);                          // default_length: every entry is one int16
    dv.setUint32(p + 8, entries.length);
    entries.forEach((roll, k) => dv.setInt16(p + 12 + 2 * k, roll));
  });
}

/* ---------- choosing the frames ---------- */

/**
 * The main video track's clock, worked out once per file (planVideo runs again on every edit in the
 * app): presentation times, where a cut is clean, the keyframes, and the part the edit list shows.
 */
function videoLine(v) {
  const { n, dts, ctts } = v, ts = v.timescale;
  const cts = (i) => dts[i] + (ctts ? ctts[i] : 0);

  // sufMin[i] = the earliest presentation time of samples i.. (decode order): a cut before sample i
  // is clean when everything kept presents before sufMin[i].
  const sufMin = new Float64Array(n + 1);
  let maxC = -Infinity, maxI = 0;
  for (let i = 0; i < n; i++) { const c = cts(i); if (c > maxC) { maxC = c; maxI = i; } }
  sufMin[n] = maxC + Math.max(1, dts[maxI + 1] - dts[maxI]);
  for (let i = n - 1; i >= 0; i--) { const c = cts(i); sufMin[i] = c < sufMin[i + 1] ? c : sufMin[i + 1]; }

  // the presented part of the media, through the edit list. Points are times on the app's player.
  // For a fragmented file whose composition offsets go negative (ffmpeg's cmaf output, Apple's
  // unfinished recordings), Chrome and Edge (ffmpeg's demuxer) show every frame `late` ticks later
  // than the file says, the largest negative offset (2 frames on those files), while Safari shows it
  // where the file says. Cut points follow Chrome; the sound is still lined up with the picture as the
  // file says (alignedOutput), as Safari plays it and as every player plays the new, ordinary file.
  const late = v.late || 0;
  const toMedia = (sec) => v.edit.media - late + (sec - v.edit.delaySec) * ts;
  const toSec = (m) => v.edit.delaySec + (m - v.edit.media + late) / ts;
  const winStart = Math.max(sufMin[0], v.edit.media);
  const winEnd = Math.min(sufMin[n], v.edit.media + v.edit.lengthSec * ts);

  const keys = syncList(v);
  const keyAtOrBefore = (m) => {
    let lo = 0, hi = keys.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cts(keys[mid]) <= m) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return keys[ans];
  };
  return { cts, sufMin, toMedia, toSec, winStart, winEnd, keys, keyAtOrBefore, lateSec: late / ts };
}

/**
 * Picks the video frames for every point. Works in the track's own clock ("media ticks").
 * A block is a run of frames copied as one piece: usually one point, or several points whose
 * keyframes overlap (long GOPs). Returns the blocks, the output position of each, and `points`.
 */
function planVideo(v, segs, movieTs, line = videoLine(v)) {
  const { n } = v, ts = v.timescale;
  const { cts, sufMin, toMedia, toSec, winStart, winEnd, keyAtOrBefore } = line;

  const blocks = [], items = [];
  for (const seg of segs) {
    const s = Math.min(Math.max(toMedia(seg.start), winStart), winEnd);
    const e = Math.min(Math.max(toMedia(seg.end), winStart), winEnd);
    const item = { seg, s, e, block: null, kc: 0 };
    items.push(item);
    if (!(e > s)) continue;
    const K = keyAtOrBefore(s);
    let b = blocks[blocks.length - 1];
    if (!b || K > b.L + 1) {
      b = { K, L: K, max: cts(K), items: [] };
      blocks.push(b);
    }
    item.block = b;
    item.kc = Math.max(cts(K), winStart);
    b.items.push(item);
    // extend to the first clean cut at or after e
    let L = b.L, mx = b.max;
    while (L < n - 1 && !(mx < sufMin[L + 1] && sufMin[L + 1] >= e)) {
      L++;
      const c = cts(L);
      if (c > mx) mx = c;
    }
    b.L = L;
    b.max = mx;
  }

  // output positions (video ticks) and the points. The first block may start on a keyframe the
  // source's edit list hides (a trimmed file): those frames are decoded but not shown.
  let out = 0;
  for (const b of blocks) {
    b.keyCts = cts(b.K);
    b.presStart = b === blocks[0] ? Math.max(b.keyCts, winStart) : b.keyCts;
    b.presEnd = sufMin[b.L + 1];
    b.out = out;
    out += b.presEnd - b.presStart;
  }
  const points = [];
  let lastOut = 0, lastSrc = segs.length ? segs[0].start : 0;
  for (const it of items) {
    const b = it.block;
    if (!b) {
      points.push({ start: it.seg.start, end: it.seg.end, srcStart: lastSrc, srcEnd: lastSrc, outStart: lastOut, outEnd: lastOut });
      continue;
    }
    // inside a block, a point starts where the previous one ended (or at the keyframe), ends at its end
    const j = b.items.indexOf(it), next = b.items[j + 1];
    const from = j === 0 ? b.presStart : b.items[j - 1].to;
    const to = next ? Math.min(b.presEnd, Math.max(from, it.e, next.kc)) : b.presEnd;
    it.to = to;
    lastOut = (b.out + to - b.presStart) / ts;
    lastSrc = toSec(to);
    points.push({
      start: it.seg.start, end: it.seg.end,
      srcStart: toSec(from), srcEnd: lastSrc,
      outStart: (b.out + from - b.presStart) / ts, outEnd: lastOut,
    });
  }
  return { blocks, points, total: out, cts, toSec, movieTs, lateSec: line.lateSec };
}

function syncList(t) {
  if (!t.sync) { const all = new Uint32Array(t.n); for (let i = 0; i < t.n; i++) all[i] = i; return all; }
  let count = 0;
  for (let i = 0; i < t.n; i++) count += t.sync[i];
  const list = new Uint32Array(count);
  for (let i = 0, k = 0; i < t.n; i++) if (t.sync[i]) list[k++] = i;
  return list;
}

/**
 * The main video track in the new file: the block's frames minus "leading" frames (they follow the
 * keyframe in decode order but show before it, and need frames we don't copy). Presentation times
 * are moved so blocks follow each other. Decode times keep the source's steps, minus the dropped
 * frames' steps, so each block starts where the previous one's decoding ended and the composition
 * offsets stay what the encoder wrote (an iPhone CRA without its leading frames behaves like an IDR).
 */
function videoOutput(v, plan, movieTs) {
  const { blocks, cts, total } = plan, { dts, ctts } = v, ts = v.timescale;
  const kept = (b, i) => i === b.K || cts(i) >= b.keyCts;
  const step = (i) => dts[i + 1] - dts[i];
  let m = 0;
  for (const b of blocks) {
    b.drop = 0;                                   // decode time of the dropped leading frames
    for (let i = b.K; i <= b.L; i++) if (kept(b, i)) m++; else b.drop += step(i);
  }
  const keep = new Uint32Array(m), dOut = new Float64Array(m + 1), cOut = ctts ? new Int32Array(m) : null;
  const offsetOf = (b) => (ctts ? ctts[b.K] : 0) - b.drop;      // the keyframe's offset once leading frames are gone
  const C = Math.max(0, offsetOf(blocks[0]));                   // the first frame's presentation time
  const hide = blocks[0].presStart - blocks[0].keyCts;          // frames before the source's edit start
  let k = 0, lastDts = -Infinity;
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    const shiftC = b.out + C + hide - b.presStart;              // new presentation time = cts + shiftC
    let d = bi === 0 ? 0 : Math.max(b.keyCts + shiftC - offsetOf(b), lastDts + 1);
    for (let i = b.K; i <= b.L; i++) {
      if (!kept(b, i)) continue;
      keep[k] = i;
      dOut[k] = d;
      if (cOut) cOut[k] = cts(i) + shiftC - d;
      d += step(i);
      k++;
    }
    lastDts = dOut[k - 1];
  }
  const endWanted = total + C + hide;    // media ends where the presentation does
  const last = keep[m - 1];
  dOut[m] = endWanted > lastDts ? endWanted : lastDts + Math.max(1, dts[last + 1] - dts[last]);
  const starts = plan.points.map((p) => p.outStart);
  return {
    track: v, keep, dOut, cOut,
    edit: { emptyTicks: 0, mediaTime: C + hide, length: total },
    info: {
      id: v.id, kind: "video", codec: v.codec, timescale: ts, samples: m,
      keyframes: v.sync ? countSync(v, keep) : m,
      starts, syncError: starts.map(() => 0),
    },
    movieDuration: Math.round((total * movieTs) / ts),
  };
}

function countSync(t, keep) {
  let c = 0;
  for (let k = 0; k < keep.length; k++) c += t.sync[keep[k]];
  return c;
}

/**
 * A sound track (or an all-keyframe extra video track) lined up with the main video, block by block.
 * Each block's first and last sound frame is the one nearest to where the picture needs it, counting
 * the error left by earlier blocks, so the error never grows past half a frame.
 */
function alignedOutput(a, video, plan, movieTs) {
  const { n, dts, ctts } = a, ts = a.timescale, vts = video.timescale;
  const T = (i) => (i >= n ? dts[n] : dts[i] + (ctts ? ctts[i] : 0));
  const toMedia = (sec) => a.edit.media + (sec - a.edit.delaySec) * ts;
  const toSec = (m) => a.edit.delaySec + (m - a.edit.media) / ts;
  const nearest = (t, lo) => {
    let x = lo, y = n;
    while (x < y) { const mid = (x + y) >> 1; if (T(mid) < t) x = mid + 1; else y = mid; }
    if (x > lo && Math.abs(T(x - 1) - t) <= Math.abs(T(x) - t)) return x - 1;
    return x;
  };
  const half = (T(Math.min(1, n)) - T(0)) / 2 || 0;
  const fileSec = (m) => plan.toSec(m) - plan.lateSec;    // the picture's time as the file says (see videoLine)
  const runs = [];
  let A = 0, gapSec = 0, gapTicks = 0, prev = 0, m = 0;
  const shift = [];               // per block: output second - source second, for this track
  for (let bi = 0; bi < plan.blocks.length; bi++) {
    const b = plan.blocks[bi];
    const srcSec = fileSec(b.presStart), vOut = b.out / vts, vEnd = (b.out + b.presEnd - b.presStart) / vts;
    let now = gapSec + A / ts;      // where this block's sound will start in the new file
    const tgt = toMedia(srcSec + (now - vOut));
    let first;
    if (bi === 0 && tgt < T(0) - half) {          // sound starts later than the picture: empty edit
      gapTicks = Math.round(((T(0) - tgt) / ts) * movieTs);
      gapSec = gapTicks / movieTs;
      now = gapSec;
      first = 0;
    } else first = nearest(tgt, prev);
    const last = nearest(T(first) + (vEnd - now) * ts, first);
    runs.push([first, last]);
    shift.push(now - toSec(T(first)));
    A += T(last) - T(first);
    m += last - first;
    prev = last;
  }
  const keep = new Uint32Array(m), dOut = new Float64Array(m + 1), cOut = ctts ? new Int32Array(m) : null;
  let k = 0, pos = 0;
  for (const [first, last] of runs) {
    for (let i = first; i < last; i++) {
      keep[k] = i;
      dOut[k] = pos + dts[i] - dts[first];
      if (cOut) cOut[k] = ctts[i];
      k++;
    }
    pos += dts[last] - dts[first];
  }
  dOut[m] = pos;
  const mediaTime = cOut && m ? Math.max(0, cOut[0]) : 0;
  // per point: where its start plays on this track, and the error against the picture
  const vShift = plan.blocks.map((b) => b.out / vts - fileSec(b.presStart));
  const blockOf = plan.points.map((p) => {
    let i = plan.blocks.findIndex((b) => p.outStart < (b.out + b.presEnd - b.presStart) / vts);
    return i === -1 ? plan.blocks.length - 1 : i;
  });
  return {
    track: a, keep, dOut, cOut,
    edit: { emptyTicks: gapTicks, mediaTime, length: pos },
    info: {
      id: a.id, kind: a.kind === "video" ? "video" : "audio", codec: a.codec, timescale: ts, samples: m,
      starts: plan.points.map((p, i) => p.srcStart - plan.lateSec + shift[blockOf[i]]),
      syncError: plan.points.map((p, i) => shift[blockOf[i]] - vShift[blockOf[i]]),
    },
    movieDuration: gapTicks + Math.round((pos * movieTs) / ts),
  };
}

/* ---------- the keyframe at each cut ---------- */

/**
 * Reads the NAL headers of each block's first keyframe.
 * HEVC: iPhones start each GOP with a CRA picture. Right after a cut, a strict decoder would still
 * number the CRA's frames on from the far-away frames before the cut. Marking it BLA (a broken link:
 * "start fresh here") is the standard's own fix for splices: 6 bits in each slice's NAL header.
 * H.264: the keyframe must be an IDR; any other keyframe still depends on the frames before it.
 * Returns the bytes to replace: [{pos, byte}] (file offsets).
 */
async function keyframeMarks(file, v, plan, patchHevc) {
  const L = v.nalLength, hevc = HEVC.has(v.codec);
  if (!L || (hevc && !patchHevc)) return [];
  const one = async (b) => {
    const out = [];
    let p = v.offsets[b.K];
    const end = p + v.sizes[b.K];
    let buf = null, bufAt = 0;
    for (let guard = 0; guard < 200 && p + L + 3 <= end; guard++) {
      if (!buf || p < bufAt || p + L + 3 > bufAt + buf.length) {
        bufAt = p;
        buf = await readBytes(file, p, Math.min(end, p + 4096));
      }
      const q = p - bufAt;
      let len = 0;
      for (let j = 0; j < L; j++) len = len * 256 + buf[q + j];
      const b0 = buf[q + L], b1 = buf[q + L + 1], b2 = buf[q + L + 2];
      if (!hevc) {
        const type = b0 & 0x1f;
        if (type === 5) break;                                  // IDR: fine
        if (type >= 1 && type <= 4) {
          if (b.K === 0) break;                                 // the file itself starts here
          throw format("H.264 with open GOPs (keyframes that are not IDR) can't be cut without re-encoding");
        }
        if (!len) break;
        p += L + len;
        continue;
      }
      const type = (b0 >> 1) & 0x3f, layer = ((b0 & 1) << 5) | (b1 >> 3);
      if (type === 21 && layer === 0) {                         // CRA_NUT -> BLA_N_LP (leading frames are dropped)
        out.push({ pos: p + L, byte: (b0 & 0x81) | (18 << 1) });
        if ((b2 & 0xc0) === 0xc0) out.push({ pos: p + L + 2, byte: b2 & ~0x40 });   // keep showing earlier frames
      }
      if (!len) break;
      p += L + len;
    }
    return out;
  };
  const lists = await Promise.all(plan.blocks.map(one));
  return lists.flat().sort((x, y) => x.pos - y.pos);
}

/* ---------- new sample tables ---------- */

/** Chunks of the new file: runs of kept samples that sit next to each other in one source chunk. */
function chunkList(t, keep) {
  const m = keep.length;
  let count = 0;
  for (let k = 0; k < m; k++) if (k === 0 || keep[k] !== keep[k - 1] + 1 || t.chunkOf[keep[k]] !== t.chunkOf[keep[k - 1]]) count++;
  const first = new Uint32Array(count + 1), src = new Float64Array(count), srcEnd = new Float64Array(count);
  for (let k = 0, c = -1; k < m; k++) {
    const i = keep[k];
    if (k === 0 || i !== keep[k - 1] + 1 || t.chunkOf[i] !== t.chunkOf[keep[k - 1]]) {
      c++;
      first[c] = k;
      src[c] = t.offsets[i];
    }
    srcEnd[c] = t.offsets[i] + t.sizes[i];
  }
  first[count] = m;
  return { count, first, src, srcEnd, rel: new Float64Array(count) };
}

/**
 * Byte ranges of the original to copy: every kept chunk, merged when they touch or nearly touch.
 * Fills each chunk's position inside the new mdat (chunks.rel).
 */
function layoutSpans(outs, fileSize, gap) {
  const refs = [];
  outs.forEach((o, ti) => { for (let c = 0; c < o.chunks.count; c++) refs.push(ti, c); });
  const order = new Uint32Array(refs.length / 2);
  for (let i = 0; i < order.length; i++) order[i] = i;
  const srcOf = (i) => outs[refs[2 * i]].chunks.src[refs[2 * i + 1]];
  order.sort((x, y) => srcOf(x) - srcOf(y));
  const list = [];
  let cur = null, outPos = 0;
  for (const i of order) {
    const ch = outs[refs[2 * i]].chunks, c = refs[2 * i + 1];
    const a = ch.src[c], z = ch.srcEnd[c];
    if (z > fileSize) throw format("sample data is outside the file (cut off?)");
    if (!cur || a > cur.end + gap) {
      if (cur) outPos += cur.end - cur.start;
      cur = { start: a, end: z, out: outPos };
      list.push(cur);
    } else if (z > cur.end) cur.end = z;
    ch.rel[c] = cur.out + (a - cur.start);
  }
  if (cur) outPos += cur.end - cur.start;
  return { list, length: outPos };
}

/** Blob parts for the copied ranges, with the patched bytes swapped in. */
function spanParts(file, list, patches) {
  const parts = [];
  let pi = 0;
  for (const s of list) {
    let at = s.start;
    while (pi < patches.length && patches[pi].pos < s.end) {
      const p = patches[pi++];
      if (p.pos < at) continue;
      if (p.pos > at) parts.push(file.slice(at, p.pos));
      parts.push(new Uint8Array([p.byte]));
      at = p.pos + 1;
    }
    if (s.end > at) parts.push(file.slice(at, s.end));
  }
  return parts;
}

/* ---------- writing boxes ---------- */

/** A box we build: raw bytes (Uint8Array, a whole box) or {type, kids}. */
const node = (type, kids) => ({ type, kids, size: 8 + kids.reduce((s, k) => s + (k.size ?? k.length), 0) });

function writeNode(out, dv, pos, n) {
  if (n instanceof Uint8Array) { out.set(n, pos); return pos + n.length; }
  dv.setUint32(pos, n.size);
  setType(out, pos + 4, n.type);
  let p = pos + 8;
  for (const k of n.kids) p = writeNode(out, dv, p, k);
  return p;
}

function setType(out, p, type) { for (let i = 0; i < 4; i++) out[p + i] = type.charCodeAt(i); }

function fullBox(type, version, flags, payload, fill) {
  const b = new Uint8Array(12 + payload), dv = new DataView(b.buffer);
  dv.setUint32(0, b.length);
  setType(b, 4, type);
  dv.setUint32(8, version * 0x1000000 + flags);
  fill(dv, 12);
  return b;
}

const setU64 = (dv, p, x) => { dv.setUint32(p, Math.floor(x / U32)); dv.setUint32(p + 4, x % U32); };

/** Run-length pairs of a per-sample value: [count, value, count, value, ...]. */
function runs(m, valueAt) {
  const out = [];
  for (let k = 0; k < m; k++) {
    const v = valueAt(k);
    if (out.length && out[out.length - 1] === v) out[out.length - 2]++;
    else out.push(1, v);
  }
  return out;
}

function tablesFor(o) {
  const t = o.track, { keep, dOut, cOut } = o, m = keep.length;
  const boxesOut = [];
  if (t.kind === "audio" && o.keepRoll) {
    for (const g of t.groups) {                                  // sgpd as it was, sbgp for the kept samples
      const r = runs(m, (k) => g.index[keep[k]]);
      boxesOut.push(g.sgpd, fullBox("sbgp", 0, 0, 8 + 4 * r.length, (dv, p) => {
        for (let i = 0; i < 4; i++) dv.setUint8(p + i, g.type.charCodeAt(i));
        dv.setUint32(p + 4, r.length / 2);
        for (let i = 0; i < r.length; i++) dv.setUint32(p + 8 + 4 * i, r[i]);
      }));
    }
  }
  const stts = runs(m, (k) => Math.max(0, dOut[k + 1] - dOut[k]));
  boxesOut.push(fullBox("stts", 0, 0, 4 + 4 * stts.length, (dv, p) => {
    dv.setUint32(p, stts.length / 2);
    for (let i = 0; i < stts.length; i++) dv.setUint32(p + 4 + 4 * i, stts[i]);
  }));
  if (cOut) {
    const ct = runs(m, (k) => cOut[k]);
    boxesOut.push(fullBox("ctts", t.cttsVersion, 0, 4 + 4 * ct.length, (dv, p) => {
      dv.setUint32(p, ct.length / 2);
      for (let i = 0; i < ct.length; i += 2) { dv.setUint32(p + 4 + 4 * i, ct[i]); dv.setInt32(p + 8 + 4 * i, ct[i + 1]); }
    }));
  }
  if (t.sync) {
    const keys = [];
    for (let k = 0; k < m; k++) if (t.sync[keep[k]]) keys.push(k + 1);
    if (keys.length < m) {
      boxesOut.push(fullBox("stss", 0, 0, 4 + 4 * keys.length, (dv, p) => {
        dv.setUint32(p, keys.length);
        for (let i = 0; i < keys.length; i++) dv.setUint32(p + 4 + 4 * i, keys[i]);
      }));
    }
  }
  const ch = o.chunks, sc = [];
  for (let c = 0; c < ch.count; c++) {
    const per = ch.first[c + 1] - ch.first[c], sdi = t.chunkSdi[t.chunkOf[keep[ch.first[c]]]];
    if (!sc.length || sc[sc.length - 2] !== per || sc[sc.length - 1] !== sdi) sc.push(c + 1, per, sdi);
  }
  boxesOut.push(fullBox("stsc", 0, 0, 4 + 4 * sc.length, (dv, p) => {
    dv.setUint32(p, sc.length / 3);
    for (let i = 0; i < sc.length; i++) dv.setUint32(p + 4 + 4 * i, sc[i]);
  }));
  if (t.fixedSize) {
    boxesOut.push(fullBox("stsz", 0, 0, 8, (dv, p) => { dv.setUint32(p, t.fixedSize); dv.setUint32(p + 4, m); }));
  } else {
    boxesOut.push(fullBox("stsz", 0, 0, 8 + 4 * m, (dv, p) => {
      dv.setUint32(p, 0);
      dv.setUint32(p + 4, m);
      for (let k = 0; k < m; k++) dv.setUint32(p + 8 + 4 * k, t.sizes[keep[k]]);
    }));
  }
  return boxesOut;
}

function offsetsBox(ch, base, wide) {
  return fullBox(wide ? "co64" : "stco", 0, 0, 4 + (wide ? 8 : 4) * ch.count, (dv, p) => {
    dv.setUint32(p, ch.count);
    for (let c = 0; c < ch.count; c++) {
      if (wide) setU64(dv, p + 4 + 8 * c, base + ch.rel[c]);
      else dv.setUint32(p + 4 + 4 * c, base + ch.rel[c]);
    }
  });
}

function elstBox(e, movieTs, ts) {
  const entries = [];
  if (e.emptyTicks) entries.push([e.emptyTicks, -1]);
  entries.push([Math.round((e.length * movieTs) / ts), e.mediaTime]);
  const v = entries.some(([d, mt]) => d >= U32 || mt >= 0x80000000) ? 1 : 0;
  const elst = fullBox("elst", v, 0, 4 + entries.length * (v ? 20 : 12), (dv, p) => {
    dv.setUint32(p, entries.length);
    entries.forEach(([d, mt], i) => {
      const q = p + 4 + i * (v ? 20 : 12);
      if (v) { setU64(dv, q, d); dv.setInt32(q + 8, mt < 0 ? -1 : Math.floor(mt / U32)); dv.setUint32(q + 12, mt < 0 ? 0xffffffff : mt % U32); dv.setInt32(q + 16, 0x10000); }
      else { dv.setUint32(q, d); dv.setInt32(q + 4, mt); dv.setInt32(q + 8, 0x10000); }
    });
  });
  return node("edts", [elst]);
}

/** Copy of a version-0/1 box with its duration field replaced. */
function withDuration(buf, b, v0Offset, v1Offset, duration) {
  const out = buf.slice(b.start, b.end), dv = new DataView(out.buffer);
  const body = b.body - b.start, v = out[body];
  if (v === 1) setU64(dv, body + v1Offset, duration);
  else dv.setUint32(body + v0Offset, Math.min(duration, 0xffffffff));
  return out;
}

function trakNode(movie, o, stco) {
  const { buf, timescale: movieTs } = movie, t = o.track;
  const raw = (b) => buf.subarray(b.start, b.end);
  o.tables ??= tablesFor(o);  // built once; only the chunk offsets change between rounds
  const stblKids = [raw(t.stsd), ...o.tables, stco];
  const minfKids = t.minfKids.map((b) => (b.type === "stbl" ? node("stbl", stblKids) : raw(b)));
  const mediaDur = o.dOut[o.keep.length];
  const mdiaKids = t.mdiaKids.filter((b) => b.type !== "udta" && b.type !== "meta").map((b) =>
    b.type === "mdhd" ? withDuration(buf, b, 16, 24, mediaDur)
      : b.type === "minf" ? node("minf", minfKids) : raw(b));
  const edts = elstBox(o.edit, movieTs, t.timescale);
  const kids = [];
  let edtsDone = false;
  for (const b of t.kids) {
    if (b.type === "tkhd") kids.push(withDuration(buf, b, 20, 28, o.movieDuration));
    else if (b.type === "edts") { kids.push(edts); edtsDone = true; }
    else if (b.type === "mdia") { if (!edtsDone) kids.push(edts); edtsDone = true; kids.push(node("mdia", mdiaKids)); }
    else if (!["tref", "udta", "meta"].includes(b.type)) kids.push(raw(b));
  }
  return node("trak", kids);
}

/**
 * ftyp (copied) + moov (new) + mdat header. Chunk offsets depend on the moov's own size, which depends
 * on whether any track needs 64-bit offsets, so that is settled first.
 */
function writeHeader(top, movie, outs, spans, opts) {
  const { buf, timescale: movieTs } = movie;
  const ftypLen = top.ftyp ? top.ftyp.length : 0;
  const mdatHdr = opts.largeMdat || spans.length + 8 >= U32 ? 16 : 8;
  const wide = outs.map(() => !!opts.co64);
  const maxRel = outs.map((o) => { let mx = 0; for (let c = 0; c < o.chunks.count; c++) mx = Math.max(mx, o.chunks.rel[c]); return mx; });

  const duration = Math.max(...outs.map((o) => o.movieDuration));
  const mvhd = withDuration(buf, movie.mvhd, 16, 24, duration);
  { // QuickTime preview/poster/selection/current times would point past the new end: zero them
    const dvm = new DataView(mvhd.buffer), body = movie.mvhd.body - movie.mvhd.start, extra = mvhd[body] === 1 ? 12 : 0;
    for (let off = 72; off < 96; off += 4) if (body + off + extra + 4 <= mvhd.length - 4) dvm.setUint32(body + off + extra, 0);
  }
  const extras = movie.kids.filter((b) => b.type === "iods").map((b) => buf.subarray(b.start, b.end));

  let moov, base;
  for (let round = 0; round < outs.length + 2; round++) {
    const traks = outs.map((o, i) => trakNode(movie, o, offsetsBox(o.chunks, 0, wide[i])));
    moov = node("moov", [mvhd, ...extras, ...traks]);
    base = ftypLen + moov.size + mdatHdr;
    let changed = false;
    outs.forEach((o, i) => { if (!wide[i] && base + maxRel[i] >= U32) { wide[i] = true; changed = true; } });
    if (!changed) break;
  }
  // final tables with the real offsets
  moov = node("moov", [mvhd, ...extras, ...outs.map((o, i) => trakNode(movie, o, offsetsBox(o.chunks, base, wide[i])))]);
  const total = ftypLen + moov.size + mdatHdr;
  const bytes = new Uint8Array(total), dv = new DataView(bytes.buffer);
  if (top.ftyp) bytes.set(top.ftyp, 0);
  let p = writeNode(bytes, dv, ftypLen, moov);
  if (mdatHdr === 16) { dv.setUint32(p, 1); setType(bytes, p + 4, "mdat"); setU64(dv, p + 8, spans.length + 16); }
  else { dv.setUint32(p, spans.length + 8); setType(bytes, p + 4, "mdat"); }
  return { bytes, duration: duration / movieTs };
}
