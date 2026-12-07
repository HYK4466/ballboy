/* Sanity check for ballboy-site/assets/app/detector.js on a made-up match.
 * Run: node tools/detector-check.mjs [seed] [--detector other-detector.js] [--verbose]
 * (--detector compares another version, e.g. a copy of the old one; --verbose lists missed and extra
 * points, and what each extra point is made of.)
 *
 * It builds a 30-minute loudness curve with our court's points (serves, faults, rallies with
 * bounces), a neighbouring court's quieter points, people talking and a drifting background, then
 * reports what the detector keeps at each sensitivity level.
 * The breaks are not silent, because real ones aren't (first real video, 11/23): single loud bounces
 * of balls sent back every few seconds, a ball dribbled while walking back (now and then right next to
 * the phone), footsteps, and the server bouncing the ball before serving. A loud bounce followed by a
 * few soft ones can sound just like a short point, so a few of them come out as extra points.
 * This only shows the code behaves sensibly. Real accuracy needs labelled club videos (tools/eval/). */
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const di = args.indexOf("--detector");
const detectorUrl = di === -1 ? "../ballboy-site/assets/app/detector.js" : pathToFileURL(path.resolve(args[di + 1])).href;
const { analyze, segmentsFor } = await import(detectorUrl);

const FPS = 100, DURATION = 30 * 60;
let seed = Number(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--detector")) || 7;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const between = (a, b) => a + rand() * (b - a);

const db = new Float32Array(DURATION * FPS);
for (let i = 0; i < db.length; i++) {
  const drift = 4 * Math.sin(i / FPS / 97) + 2 * Math.sin(i / FPS / 13);
  db[i] = -55 + drift + between(-3, 3);
}
function addSound(t, peakDb, attackSec, decaySec) {
  const i0 = Math.round(t * FPS), a = Math.max(1, Math.round(attackSec * FPS)), d = Math.round(decaySec * FPS);
  for (let k = -a; k <= d; k++) {
    const i = i0 + k;
    if (i < 0 || i >= db.length) continue;
    const level = k < 0 ? peakDb - 30 * (-k / a) : peakDb - 30 * (k / d);
    const sum = 10 ** (db[i] / 10) + 10 ** (level / 10);  // add powers
    db[i] = 10 * Math.log10(sum);
  }
}
const made = [];   // every made-up hit with what it is, for --verbose
const hit = (t, level, what) => { made.push([t, what]); addSound(t, level + between(-3, 3), 0.01, 0.08); };

// our court, with the phone behind the near player. Levels as heard on the first real video (11/23):
const NEAR = -20;         // the near player's shots
const NEAR_BOUNCE = -24;  // a ball landing in front of him is almost as loud as his shot
const FAR = -34;          // the far player's shots, ~14 dB quieter
const FAR_BOUNCE = -42;   // a bounce on the far side is barely heard
const DRIBBLE = -34;      // a dribbled ball bounces softly (12-20 dB below the shots)...
const DRIBBLE_NEAR = -28; // ...except now and then right next to the phone
const STEP = -44;         // footsteps next to the phone (20+ dB below the shots)
const truth = [];   // [first hit, last hit, hits, fault time or null]
const breaks = [];  // [from, to] between points, where the stray sounds are
let t = between(5, 20), point = 0;
while (t < DURATION - 60) {
  const nearServes = Math.floor(point / 6) % 2 === 0;               // servers swap every game or so
  const bounceBeforeServe = (at) => {                               // the server bounces the ball 2-4 times
    const n = 2 + Math.floor(rand() * 3);
    for (let k = n; k >= 1; k--) hit(at - between(1.2, 1.8) - (k - 1) * 0.7, nearServes ? DRIBBLE : FAR_BOUNCE, "serve-bounce");
  };
  bounceBeforeServe(t);
  let fault = null;
  if (rand() < 0.3) {                                               // fault, then the second serve 5-8 s later
    fault = t;
    hit(t, nearServes ? NEAR : FAR, "fault");
    t += between(5, 8);
    bounceBeforeServe(t);
  }
  const shots = rand() < 0.12 ? 1 : 2 + Math.floor(rand() * 12);    // aces and return errors are short
  const first = t;
  for (let s = 0; s < shots; s++) {
    const near = (s % 2 === 0) === nearServes;
    hit(t, near ? NEAR : FAR, near ? "near-shot" : "far-shot");
    const gap = between(1.0, 1.8);
    if (s < shots - 1) hit(t + gap / 2, near ? FAR_BOUNCE : NEAR_BOUNCE, "bounce");   // bounce on the other side
    if (s < shots - 1) t += gap;
  }
  truth.push([first, t, shots, fault]);
  point++;
  const next = t + between(15, 45);                                 // picking up balls, serve prep
  breaks.push([t, next]);
  // stray sounds in the break, from 2 s after the last shot to 4 s before the next serve
  const a = t + 2, b = next - 4;
  if (rand() < 0.6) {                                               // balls sent back: single loud bounces near the phone,
    let u = between(a, a + 4);                                      // a few dB softer than a shot (real: 1-10 dB)
    for (let n = 1 + Math.floor(rand() * 4); n > 0 && u < b; n--, u += between(2.5, 4)) hit(u, NEAR + between(-9, -3), "return");
  }
  if (rand() < 0.5) {                                               // a ball dribbled while walking back
    let u = between(a, b - 4);
    for (let n = 4 + Math.floor(rand() * 5); n > 0 && u < b; n--, u += between(0.5, 0.8)) hit(u, rand() < 0.15 ? DRIBBLE_NEAR : DRIBBLE, "dribble");
  }
  if (rand() < 0.5) {                                               // footsteps next to the phone
    let u = between(a, b - 5);
    for (let n = 6 + Math.floor(rand() * 10); n > 0 && u < b; n--, u += between(0.4, 0.6)) hit(u, STEP, "step");
  }
  t = next;
}
// neighbouring court: both players 15-30 m away, about as loud as our far player
const neighbour = [];
for (let n = 0; n < 25; n++) {
  let u = between(0, DURATION - 30);
  const shots = 2 + Math.floor(rand() * 10);
  const start = u;
  for (let s = 0; s < shots; s++) { hit(u, -36, "neighbour"); u += between(1.0, 1.8); }
  neighbour.push([start, u]);
}
// people talking: loud but slow to rise
for (let n = 0; n < 60; n++) addSound(between(0, DURATION), -28, 0.25, 1.2);

const env = Float32Array.from(db, (x) => 10 ** (x / 20));

const t0 = performance.now();
const result = analyze(env, FPS);
const ms = Math.round(performance.now() - t0);

const overlaps = (a0, a1, b0, b1) => a0 <= b1 && b0 <= a1;
const covered = (segs, a, b) => segs.reduce((s, g) => s + Math.max(0, Math.min(b, g.end) - Math.max(a, g.start)), 0);
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

const real = truth.filter((p) => p[2] >= 2);
const rallyTime = real.reduce((s, p) => s + p[1] - p[0], 0);
const faulted = real.filter((p) => p[3] !== null);
console.log(`made-up match: ${clock(DURATION)}, ${truth.length} points (${real.length} with 2+ hits, ${faulted.length} of them after a fault), ${neighbour.length} neighbour points`);
console.log(`detector v${result.version}: ${result.hits.length} hits, ${result.rallies.length} rally candidates, ${ms} ms\n`);
console.log("sensitivity | points | found (2+ hits) | extra | neighbour kept | rally time kept | waiting removed | breaks cut | output length");
for (const level of [1, 2, 3]) {
  const segs = segmentsFor(result.rallies, level, DURATION);
  const found = real.filter((p) => segs.some((g) => overlaps(p[0], p[1], g.start, g.end))).length;
  const extra = segs.filter((g) => !truth.some((p) => overlaps(p[0], p[1], g.start, g.end))).length;
  const nb = neighbour.filter((p) => segs.some((g) => overlaps(p[0], p[1], g.start, g.end)) &&
    !truth.some((q) => overlaps(p[0], p[1], q[0] - 3, q[1] + 2))).length;
  const kept = real.reduce((s, p) => s + covered(segs, p[0], p[1]), 0) / rallyTime;
  const out = segs.reduce((s, g) => s + g.end - g.start, 0);
  const waitRemoved = 1 - (out - kept * rallyTime) / (DURATION - rallyTime);
  const cut = breaks.filter(([a, b]) => covered(segs, a, b) < b - a - 1).length;   // at least 1 s of the break removed
  console.log(`${["", "low   ", "medium", "high  "][level]}      | ${String(segs.length).padStart(6)} | ${found}/${real.length}`.padEnd(42) +
    `| ${String(extra).padStart(5)} | ${String(nb).padStart(14)} | ${(kept * 100).toFixed(0).padStart(14)}% | ${(waitRemoved * 100).toFixed(0).padStart(14)}% | ` +
    `${`${cut}/${breaks.length}`.padStart(10)} | ${clock(out)} (${(out / DURATION * 100).toFixed(0)}%)`);
}
// a fault 5-8 s before the second serve: the rally must never be lost; losing only the fault is fine
const segs = segmentsFor(result.rallies, 2, DURATION);
const inOne = faulted.filter((p) => segs.some((g) => g.start <= p[3] && g.end >= p[0])).length;   // fault and rally in one point
const faultLost = faulted.filter((p) => !segs.some((g) => g.start <= p[3] && g.end >= p[3])).length;
const rallyCut = faulted.filter((p) => covered(segs, p[0], p[1]) < 0.95 * (p[1] - p[0])).length;
console.log(`\npoints after a fault (medium): ${faulted.length} · ${inOne} kept as one point with the fault · ` +
  `${faulted.length - inOne - faultLost} fault kept as its own point · ${faultLost} lost only the fault · ${rallyCut} lost part of the rally`);
if (args.includes("--verbose")) {
  console.log("\npoints missed or cut at medium:");
  for (const p of real.filter((p) => covered(segs, p[0], p[1]) < 0.95 * (p[1] - p[0]))) {
    const kept = covered(segs, p[0], p[1]) / (p[1] - p[0] || 1);
    console.log(`  ${clock(p[0])}–${clock(p[1])}  ${p[2]} shots${p[3] !== null ? ", after a fault" : ""}  ${(kept * 100).toFixed(0)}% kept`);
  }
  console.log("\nextra points at medium (no point of ours inside):");
  for (const g of segs.filter((g) => !truth.some((p) => overlaps(p[0], p[1], g.start, g.end)))) {
    const inside = {};
    for (const [u, what] of made) if (u >= g.start && u <= g.end && what !== "step") inside[what] = (inside[what] || 0) + 1;
    const what = Object.entries(inside).map(([k, n]) => `${n} ${k}`).join(", ");
    console.log(`  ${clock(g.start)}–${clock(g.end)}  ${g.hits} hits  conf ${g.conf}  made of: ${what}`);
  }
}
