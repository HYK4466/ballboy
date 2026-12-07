// Writes a made-up match's sound as a 48 kHz mono WAV, plus the true points as JSON, for testing the
// app without real footage. Near and far hits, bounces, faults, a neighbouring court and people talking.
//   node tools/make-test-match.mjs match.wav truth.json 20
// Then give it a picture (needs the ffmpeg command-line tool):
//   ffmpeg -f lavfi -i "testsrc2=s=480x270:r=15:d=1200" -i match.wav -map 0:v -map 1:a \
//          -c:v libx264 -preset ultrafast -crf 32 -c:a aac -shortest match-20min.mp4
// Keep test videos OUT of ballboy-site/, or they get deployed with the site.
import fs from "node:fs";
const [out, truthOut, minutes = "20"] = process.argv.slice(2);
const SR = 48000, DUR = Number(minutes) * 60;
const buf = new Float32Array(SR * DUR);
let seed = 11;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const between = (a, b) => a + rand() * (b - a);

// background: brown-ish noise + wind drift
let b = 0;
for (let i = 0; i < buf.length; i++) {
  b = 0.995 * b + 0.02 * (rand() * 2 - 1);
  const drift = 1 + 0.5 * Math.sin(i / SR / 37);
  buf[i] = 0.05 * b * drift + 0.0015 * (rand() * 2 - 1);
}
// a hit: broadband click with a fast decay
function hit(t, amp) {
  const i0 = Math.round(t * SR), len = Math.round(0.06 * SR);
  for (let k = 0; k < len && i0 + k < buf.length; k++) buf[i0 + k] += amp * (rand() * 2 - 1) * Math.exp(-k / (0.008 * SR));
}
// talking: slow-rising buzzy tone
function voice(t, amp, secs) {
  const i0 = Math.round(t * SR), len = Math.round(secs * SR), f = between(140, 220);
  for (let k = 0; k < len && i0 + k < buf.length; k++) {
    const env = Math.min(1, k / (0.25 * SR)) * Math.min(1, (len - k) / (0.2 * SR));
    const ph = 2 * Math.PI * f * k / SR;
    buf[i0 + k] += amp * env * (Math.sin(ph) + 0.5 * Math.sin(3 * ph) + 0.3 * Math.sin(5 * ph) + 0.2 * Math.sin(9 * ph));
  }
}
const NEAR = 0.6, FAR = 0.12, NEAR_B = 0.15, FAR_B = 0.04;
const truth = [];
let t = between(8, 20), point = 0;
while (t < DUR - 50) {
  const nearServes = Math.floor(point / 6) % 2 === 0;
  if (rand() < 0.3) { hit(t, nearServes ? NEAR : FAR); t += between(4, 7); }
  const shots = rand() < 0.12 ? 1 : 2 + Math.floor(rand() * 12);
  const first = t;
  for (let s = 0; s < shots; s++) {
    const near = (s % 2 === 0) === nearServes;
    hit(t, near ? NEAR : FAR);
    const gap = between(1.0, 1.8);
    if (s < shots - 1) { hit(t + gap / 2, near ? FAR_B : NEAR_B); t += gap; }
  }
  truth.push({ start: +first.toFixed(2), end: +t.toFixed(2), shots });
  point++;
  t += between(15, 45);
}
for (let n = 0; n < Math.round(DUR / 70); n++) {   // neighbouring court
  let u = between(0, DUR - 30);
  const shots = 2 + Math.floor(rand() * 10);
  for (let s = 0; s < shots; s++) { hit(u, between(0.08, 0.13)); u += between(1.0, 1.8); }
}
for (let n = 0; n < Math.round(DUR / 25); n++) voice(between(0, DUR - 3), between(0.05, 0.15), between(0.6, 2));

let peak = 0;
for (const x of buf) peak = Math.max(peak, Math.abs(x));
const pcm = Buffer.alloc(44 + buf.length * 2);
pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + buf.length * 2, 4); pcm.write("WAVE", 8);
pcm.write("fmt ", 12); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34);
pcm.write("data", 36); pcm.writeUInt32LE(buf.length * 2, 40);
for (let i = 0; i < buf.length; i++) pcm.writeInt16LE(Math.round(buf[i] / peak * 0.9 * 32767), 44 + i * 2);
fs.writeFileSync(out, pcm);
fs.writeFileSync(truthOut, JSON.stringify(truth, null, 0));
console.log(`${truth.length} points, ${truth.filter((p) => p.shots >= 2).length} with 2+ hits`);
