/* Finds rallies in a match's loudness curve (10 ms frames of the sound above 1 kHz, from extract.js).
 * No page code, so it also runs in Node (tools/detector-check.mjs, later tools/eval/).
 *
 *   1. hits:      short, sharp sounds well above the background (ball on racket or court)
 *   2. rallies:   stretches where shots come at rally pace; each gets a confidence from 0 to 1
 *   3. segments:  rallies above the sensitivity cut-off, padded and merged = the points to watch
 *
 * Steps 1 and 2 run once per video. Step 3 is instant, so the sensitivity setting can change freely.
 * Every number in S is a first guess, to be tuned on hand-labelled club videos. */

export const DETECTOR_VERSION = 3;
// v2 (11/23, first real video): rallies are built from "court hits" only. On a real dirt court the
// quiet clicks (footsteps, far bounces, other courts) came less than a second apart and joined the
// whole 8-minute video into one point; the loud hits near the phone stopped during every break.
// v3 (12/4, same video labelled again, breaks included): v2 still kept 89% of the video, because breaks
// are not quiet: a ball dribbled while walking back, balls sent back bouncing near the phone, footsteps.
// v3 looks at the pace instead: in a rally, sounds and loud sounds come much faster than in a break.
// Short points (serve + return) are kept apart from the routine around a rally, and need a full shot.

export const S = {
  baseBlockSec: 5,    // background loudness = median of each 5-second block
  hitDb: 10,          // a hit is at least this many dB above the background...
  riseDb: 6,          // ...rises at least this much within riseSec (hits are sudden; voices are not)
  riseSec: 0.04,
  peakSec: 0.12,      // and is the loudest point within ±0.12 s
  minHitGapSec: 0.2,
  courtRangeDb: 10,   // court hits: within 10 dB of the match's loud hits (the 90th percentile): the near
                      // player's shots and the balls landing in front of him, close to the phone
  supportRangeDb: 20, // quieter hits down to 20 dB below (the far player's shots, soft bounces) count as sounds;
                      // anything quieter (most footsteps, other courts far away) is ignored
  shotGapSec: 2.5,    // in play a shot or bounce comes at least every 2.5 s (first video: 99% of the gaps in
                      // rallies under 2 s, the longest 2.45 s), so a longer silence ends a run of sound
  paceWinSec: 6,      // pace = sounds and court hits per second in the 6 s around each sound (about 4 shots)
  busySounds: 0.6,    // a court hit is "busy" if its pace is at least 60% of this video's usual sounds/s...
  busyCourt: 0.5,     // ...and half its usual court hits/s. Usual = the median at court hits, so each video
                      // (phone spot, court, players) is compared with itself, not with fixed numbers
  rallyGapSec: 5,     // busy court hits less than 5 s apart are one rally (first video: up to 5.2 s between
                      // loud hits inside a rally, with the far player's quiet shots in between)
  edgeSec: 2,         // quiet sounds up to 2 s before the first court hit (a far serve) or after the last one
                      // (the far player's last shot) belong to the point
  routineSec: 6,      // next to a rally of 6 s or more (4-5 shots), the rest of the same run of sound is the
                      // routine before the serve (dribbling, bouncing) or balls being sent back
  shortSec: 3,        // elsewhere, loud sounds within 3 s (2-3 shots) may be a short point: serve and return
  bounceSec: 1,       // a point needs an answer to its first loud hit: a later sound, or a bounce less than 1 s
                      // before it (a return of serve the server never reached: the ball bounces 0.3-0.7 s
                      // before the return, while a server's own bounces come over a second before his serve)
  slowConf: 0.3,      // the routine, and slow stretches longer than a short point, keep 30% of their
                      // confidence: always below medium's 0.35, so only high sensitivity shows them
  loudSlackDb: 2,     // loudness scores 1 if the loudest court hit is within 2 dB of the match's loud hits
                      // (a full shot by the near player; every rally on the first video had several)...
  quietRangeDb: 4,    // ...falling to 0 at 6 dB quieter: stray bounces near the phone were mostly 4-10 dB softer
  preSec: 2,          // keep 2 s before the first sound (the serve toss or feed)
  postSec: 3.5,       // and 3.5 s after the last one: the ball dying and the players' reaction. 1.5 s (until
                      // 12/6) looked like the video was cut off right at the last hit
  mergeGapSec: 2,     // padded points less than 2 s apart are one (a cut that short just makes the video jumpy)
};

/** Confidence cut-off per sensitivity level (1 = low, 2 = medium, 3 = high). */
export const SENSITIVITY = { 1: 0.65, 2: 0.35, 3: 0.12 };
/** Points below this confidence are marked "not sure" in the list. */
export const UNSURE_BELOW = 0.5;

const clamp01 = (x) => Math.max(0, Math.min(1, x));

function median(arr) {
  const s = Float32Array.from(arr).sort();
  return s.length ? s[s.length >> 1] : NaN;
}

function quantile(sorted, q) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN;
}

/** Loudness in dB, floor -100. */
export function toDb(env) {
  const db = new Float32Array(env.length);
  for (let i = 0; i < env.length; i++) db[i] = 20 * Math.log10(Math.max(env[i], 1e-5));
  return db;
}

/** Background loudness per frame: block medians, linearly joined. */
function background(db, fps) {
  const block = Math.max(1, Math.round(S.baseBlockSec * fps));
  const meds = [];
  for (let b = 0; b * block < db.length; b++) meds.push(median(db.subarray(b * block, Math.min(db.length, (b + 1) * block))));
  const base = new Float32Array(db.length);
  for (let i = 0; i < db.length; i++) {
    const x = i / block - 0.5, b0 = Math.max(0, Math.floor(x)), b1 = Math.min(meds.length - 1, b0 + 1);
    const w = clamp01(x - b0);
    base[i] = meds[b0] * (1 - w) + meds[b1] * w;
  }
  return base;
}

/**
 * Step 1: hits.
 * @returns {{t: number, db: number, strength: number}[]} time in seconds, loudness in dB, and dB above the background
 */
export function findHits(env, fps) {
  const db = toDb(env), base = background(db, fps);
  const W = Math.max(1, Math.round(S.peakSec * fps));
  const R = Math.max(1, Math.round(S.riseSec * fps));
  const gap = S.minHitGapSec * fps;
  const hits = [];
  let last = -Infinity;
  for (let i = R; i < db.length; i++) {
    const strength = db[i] - base[i];
    if (strength < S.hitDb) continue;
    let low = Infinity;
    for (let j = i - R; j < i; j++) if (db[j] < low) low = db[j];
    if (db[i] - low < S.riseDb) continue;
    let peak = true;
    for (let j = Math.max(0, i - W); j <= Math.min(db.length - 1, i + W) && peak; j++) {
      if (j !== i && (db[j] > db[i] || (j < i && db[j] === db[i]))) peak = false;
    }
    if (!peak || i - last < gap) continue;
    hits.push({ t: i / fps, db: db[i], strength });
    last = i;
  }
  return hits;
}

/** Splits time-sorted items wherever the gap between neighbours is longer than gapSec. */
function chain(items, gapSec) {
  const groups = [];
  let g = [];
  for (const it of items) {
    if (g.length && it.t - g[g.length - 1].t > gapSec) { groups.push(g); g = []; }
    g.push(it);
  }
  if (g.length) groups.push(g);
  return groups;
}

/** A point's sounds: everything in its run from edgeSec before its first court hit to edgeSec after its last. */
function pointSounds(run, courts, slow) {
  const a = courts[0].t - S.edgeSec, b = courts[courts.length - 1].t + S.edgeSec;
  return { grp: run.filter((e) => e.t >= a && e.t <= b), slow };
}

/**
 * Step 2: rallies, each with a confidence = loudness × shape.
 *  - Sounds: hits within 20 dB of the match's loud hits; court hits are the loud ones (within 10 dB).
 *    The phone sits behind one end, so our points are full of loud sounds near it.
 *  - Runs: sounds less than 2.5 s apart. A run holds a point, but also the break sounds around it.
 *  - Rally: inside a run, the stretch where court hits come at rally pace (busy).
 *  - The rest of the run: next to a rally it is the routine before the serve or balls being sent back
 *    (low confidence). Elsewhere loud sounds within 3 s may be a short point (normal confidence).
 *  - A point needs an answer to its first court hit: a sound after it, or a bounce just before it (a
 *    return of serve). A lone loud sound is a fault, an ace or a ball sent back.
 *  - loudness: the point's loudest court hit compared with the match's loud hits. Every point has a full
 *    shot by the near player; balls sent back and dribbles near the phone are a few dB softer.
 *  - shape: more court hits, a steady rhythm, longer. A loud two-hit point still passes at medium.
 * @returns {{start: number, end: number, hits: number, courtHits: number, conf: number}[]}
 *   start/end = first/last sound, sorted by start
 */
export function findRallies(hits) {
  if (!hits.length) return [];
  const levels = hits.map((h) => h.db).sort((a, b) => a - b);
  const loud = quantile(levels, 0.9);
  const sounds = hits.filter((h) => h.db >= loud - S.supportRangeDb)
    .map((h) => ({ t: h.t, db: h.db, court: h.db >= loud - S.courtRangeDb }));

  // pace around each sound, counted with two moving pointers so long videos stay fast
  const half = S.paceWinSec / 2;
  let lo = 0, hi = 0, nAll = 0, nCourt = 0;
  for (const e of sounds) {
    while (hi < sounds.length && sounds[hi].t <= e.t + half) { nAll++; if (sounds[hi].court) nCourt++; hi++; }
    while (sounds[lo].t < e.t - half) { nAll--; if (sounds[lo].court) nCourt--; lo++; }
    e.pace = nAll / S.paceWinSec;
    e.courtPace = nCourt / S.paceWinSec;
  }
  const atCourt = sounds.filter((e) => e.court);
  const usualPace = quantile(atCourt.map((e) => e.pace).sort((a, b) => a - b), 0.5);
  const usualCourtPace = quantile(atCourt.map((e) => e.courtPace).sort((a, b) => a - b), 0.5);
  const busy = (e) => e.pace >= S.busySounds * usualPace && e.courtPace >= S.busyCourt * usualCourtPace;

  const points = [];
  for (const run of chain(sounds, S.shotGapSec)) {
    const courts = run.filter((e) => e.court);
    if (!courts.length) continue;
    const rallies = chain(courts.filter(busy), S.rallyGapSec);
    for (const r of rallies) points.push(pointSounds(run, r, false));
    const nearRally = (t) => rallies.some((r) => t >= r[0].t - S.edgeSec && t <= r[r.length - 1].t + S.edgeSec);
    const hasLongRally = rallies.some((r) => r[r.length - 1].t - r[0].t >= S.routineSec);
    for (const c of chain(courts.filter((e) => !nearRally(e.t)), S.shotGapSec)) {
      const slow = hasLongRally || c[c.length - 1].t - c[0].t > S.shortSec;
      points.push(pointSounds(run, c, slow));
    }
  }

  const out = [];
  for (const { grp, slow } of points) {
    const courts = grp.filter((e) => e.court), first = courts[0].t;
    if (!grp.some((e) => e.t > first || (e.t < first && e.t >= first - S.bounceSec))) continue;  // no answer
    const start = grp[0].t, end = grp[grp.length - 1].t;
    const gaps = [];
    for (let i = 1; i < courts.length; i++) gaps.push(courts[i].t - courts[i - 1].t);
    const mean = gaps.reduce((a, b) => a + b, 0) / (gaps.length || 1);
    const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / (gaps.length || 1));
    const steady = gaps.length >= 2 ? clamp01(1 - (sd / mean - 0.3) / 0.7) : 0.5;
    const many = clamp01((courts.length - 1) / 4);
    const long = clamp01((end - start) / 8);
    const top = Math.max(...courts.map((h) => h.db));
    const loudness = clamp01(1 - (loud - top - S.loudSlackDb) / S.quietRangeDb);
    const shape = 0.35 + 0.3 * many + 0.2 * steady + 0.15 * long;
    const conf = loudness * shape * (slow ? S.slowConf : 1);
    out.push({ start, end, hits: grp.length, courtHits: courts.length, conf: Math.round(conf * 100) / 100 });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Steps 1 + 2 together: run once per video and keep the result. */
export function analyze(env, fps) {
  const hits = findHits(env, fps);
  return { version: DETECTOR_VERSION, hits, rallies: findRallies(hits) };
}

/**
 * Step 3: the points to watch at a sensitivity level.
 * @returns {{start: number, end: number, conf: number, hits: number, unsure: boolean}[]}
 */
export function segmentsFor(rallies, level, duration) {
  const cut = SENSITIVITY[level] ?? SENSITIVITY[2];
  const segs = [];
  for (const r of rallies) {
    if (r.conf < cut) continue;
    const start = Math.max(0, r.start - S.preSec), end = Math.min(duration, r.end + S.postSec);
    const prev = segs[segs.length - 1];
    if (prev && start - prev.end < S.mergeGapSec) {
      prev.end = Math.max(prev.end, end);
      prev.conf = Math.max(prev.conf, r.conf);
      prev.hits += r.hits;
    } else {
      segs.push({ start, end, conf: r.conf, hits: r.hits });
    }
  }
  segs.forEach((s) => { s.unsure = s.conf < UNSURE_BELOW; });
  return segs;
}
