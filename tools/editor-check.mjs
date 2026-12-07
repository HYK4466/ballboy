/* Checks the hand-fix rules in ballboy-site/assets/app/editor.js.  Run: node tools/editor-check.mjs */
import assert from "node:assert/strict";
import { emptyEdits, loadEdits, applyEdits, removePoint, moveStart, moveEnd, addPoint, splitPoint, canSplit, newPointAt, editCount, MIN_LEN,
  snapPoints, trimTarget, changedRange, indexAt }
  from "../ballboy-site/assets/app/editor.js";

const auto = [
  { start: 10, end: 30, conf: 0.9, unsure: false },
  { start: 60, end: 75, conf: 0.4, unsure: true },
  { start: 120, end: 150, conf: 0.8, unsure: false },
];
const ranges = (segs) => segs.map((s) => [s.start, s.end]);
let e = emptyEdits();

assert.deepEqual(ranges(applyEdits(auto, e)), [[10, 30], [60, 75], [120, 150]], "no edits = detector points");

e = removePoint(e, auto[1]);
assert.deepEqual(ranges(applyEdits(auto, e)), [[10, 30], [120, 150]], "remove");

e = moveEnd(e, applyEdits(auto, e)[0], 24);
let pts = applyEdits(auto, e);
assert.deepEqual(ranges(pts), [[10, 24], [120, 150]], "shorten the end");
assert.equal(pts[0].kind, "moved");

e = moveStart(e, pts[0], 6);
pts = applyEdits(auto, e);
assert.deepEqual(ranges(pts), [[6, 24], [120, 150]], "move the start earlier, after a previous fix");
assert.equal(pts[0].kind, "moved");

e = addPoint(e, 95, 88);   // marked end first: swapped
pts = applyEdits(auto, e);
assert.deepEqual(ranges(pts), [[6, 24], [88, 95], [120, 150]], "add a missed point");
assert.equal(pts[1].kind, "added");

e = moveEnd(e, pts[1], 100);
pts = applyEdits(auto, e);
assert.deepEqual(ranges(pts), [[6, 24], [88, 100], [120, 150]], "move an added point's end");
assert.equal(pts[1].kind, "added", "an added point stays 'added' when moved");

e = removePoint(e, pts[1]);
assert.deepEqual(ranges(applyEdits(auto, e)), [[6, 24], [120, 150]], "remove an added point");

e = addPoint(e, 145, 160);
assert.deepEqual(ranges(applyEdits(auto, e)), [[6, 24], [120, 160]], "an added point overlapping a detector point joins it");

assert.equal(moveEnd(e, { start: 10, end: 20 }, 10.5), null, "too short is refused");
assert.equal(moveStart(e, { start: 10, end: 20 }, 19.5), null, "too short is refused");
assert.equal(addPoint(e, 5, 5.4), null, "too short is refused");

// the same edits still apply when the sensitivity changes the detector points
const autoHigh = [{ start: 8, end: 31, conf: 0.9 }, { start: 40, end: 45, conf: 0.15 }, { start: 59, end: 76, conf: 0.4 }, { start: 119, end: 151, conf: 0.8 }];
assert.deepEqual(ranges(applyEdits(autoHigh, e)), [[6, 24], [40, 45], [119, 160]], "edits survive a sensitivity change");
assert.ok(editCount(e) > 0);

/* ---------- split: two points that touch ---------- */
let s = emptyEdits();
pts = applyEdits(auto, s);
s = splitPoint(s, pts[0], 18);
pts = applyEdits(auto, s);
assert.deepEqual(ranges(pts), [[10, 18], [18, 30], [60, 75], [120, 150]], "split = two touching points, kept apart");
assert.equal(pts[0].kind, "moved");
assert.equal(pts[1].kind, "moved");

s = removePoint(s, pts[1]);
pts = applyEdits(auto, s);
assert.deepEqual(ranges(pts), [[10, 18], [60, 75], [120, 150]], "delete one half, the other stays");

s = splitPoint(s, pts[1], 70);
pts = applyEdits(auto, s);
s = splitPoint(s, pts[1], 65);
pts = applyEdits(auto, s);
assert.deepEqual(ranges(pts), [[10, 18], [60, 65], [65, 70], [70, 75], [120, 150]], "split a half again");

// an edge dragged up to its neighbour stops there and the two stay apart
s = moveEnd(s, pts[0], 60);
pts = applyEdits(auto, s);
assert.deepEqual(ranges(pts), [[10, 60], [60, 65], [65, 70], [70, 75], [120, 150]], "end moved onto a neighbour's start: touching, not joined");
s = moveStart(s, pts[4], 75);
pts = applyEdits(auto, s);
assert.deepEqual(ranges(pts), [[10, 60], [60, 65], [65, 70], [70, 75], [75, 150]], "start moved onto a neighbour's end: touching, not joined");

// overlapping still joins
s = addPoint(s, 140, 170);
assert.deepEqual(ranges(applyEdits(auto, s)), [[10, 60], [60, 65], [65, 70], [70, 75], [75, 170]], "overlapping added point still joins");

// splits survive a sensitivity change too
let h = splitPoint(emptyEdits(), auto[0], 20);
assert.deepEqual(ranges(applyEdits(autoHigh, h)), [[10, 20], [20, 30], [40, 45], [59, 76], [119, 151]], "a split survives a sensitivity change");

// an added point can be split, and its halves stay "added"
let a = addPoint(emptyEdits(), 90, 100);
pts = applyEdits(auto, a);
a = splitPoint(a, pts[2], 95);
pts = applyEdits(auto, a);
assert.deepEqual(ranges(pts.slice(2, 4)), [[90, 95], [95, 100]]);
assert.equal(pts[2].kind, "added");
assert.equal(pts[3].kind, "added");

// min length
assert.equal(canSplit({ start: 10, end: 20 }, 10.5), false, "half under MIN_LEN: no split");
assert.equal(canSplit({ start: 10, end: 20 }, 19.5), false, "half under MIN_LEN: no split");
assert.equal(canSplit({ start: 10, end: 20 }, 10 + MIN_LEN), true, "exactly MIN_LEN is fine");
assert.equal(splitPoint(emptyEdits(), { start: 10, end: 11.5 }, 10.7), null, "a 1.5 s point can't be split");

/* ---------- where "add" puts a new point ---------- */
const shown = applyEdits(auto, emptyEdits());
assert.deepEqual(newPointAt(shown, 40, 200), { start: 40, end: 45 }, "5 s from the playhead");
assert.deepEqual(newPointAt(shown, 57, 200), { start: 57, end: 60 }, "clamped to the next point");
assert.deepEqual(newPointAt(shown, 59.6, 200), { start: 59, end: 60 }, "near the next point: starts earlier, still 1 s");
assert.deepEqual(newPointAt(shown, 30, 200), { start: 30, end: 35 }, "right at a point's end");
assert.deepEqual(newPointAt(shown, 198, 200), { start: 198, end: 200 }, "clamped to the video's end");
assert.equal(newPointAt(shown, 20, 200), null, "inside a point: no add");
assert.equal(newPointAt([{ start: 10, end: 20 }, { start: 20.5, end: 30 }], 20.2, 100), null, "gap under 1 s: no add");
assert.deepEqual(newPointAt([], 3, 100), { start: 3, end: 8 }, "no points at all");

/* ---------- old saved edits still load ---------- */
// (as the old button flow wrote them: point 2 deleted, point 1 moved to 6-24, a point added at 88-95)
const old = { removed: [{ start: 60, end: 75 }, { start: 10, end: 30 }], added: [{ start: 88, end: 95, kind: "added" }, { start: 6, end: 24, kind: "moved" }] };
assert.deepEqual(loadEdits(old), old, "edits saved before this version load as they are");
assert.deepEqual(ranges(applyEdits(auto, loadEdits(old))), [[6, 24], [88, 95], [120, 150]]);
assert.deepEqual(loadEdits(undefined), emptyEdits(), "nothing saved");
assert.deepEqual(loadEdits({ added: [{ start: 5, end: 9 }] }), { removed: [], added: [{ start: 5, end: 9, kind: "added" }] }, "missing parts and kinds");
assert.deepEqual(loadEdits({ removed: [null, { start: "x", end: 3 }, { start: 4, end: 2 }], added: "junk" }), emptyEdits(), "junk is dropped");

/* ---------- shown (as the saved video will cut it) and raw (as asked) ----------
 * A made-up cut rule like the export's: starts go back to a keyframe (every whole second), ends go
 * forward to a clean cut (every 0.25 s), and a start that would reach into the point before shares
 * that point's piece (it starts where the point before ends). The real rule is stitch.js's, checked
 * against real files by tools/stitch-check.mjs. */
const fakeCut = (pts) => {
  let prevEnd = -Infinity;
  return pts.map((p) => {
    const start = Math.max(Math.floor(p.start), prevEnd), end = Math.ceil(p.end * 4) / 4;
    prevEnd = end;
    return { start, end };
  });
};
const startAt = (t) => Math.floor(t), endAt = (t) => Math.ceil(t * 4) / 4;
const base = [{ start: 10.4, end: 20.1 }, { start: 30.6, end: 40.3 }, { start: 40.5, end: 50 }];
let shownPts = snapPoints(applyEdits(base, emptyEdits()), fakeCut);
assert.deepEqual(ranges(shownPts), [[10, 20.25], [30, 40.5], [40.5, 50]], "snapped: start back to a keyframe, end on to a clean cut, a close neighbour touches");
assert.deepEqual(shownPts[0].raw, { start: 10.4, end: 20.1 }, "the raw range rides along");
assert.deepEqual(ranges(snapPoints(base)), ranges(base), "no cut rule: shown = raw");
assert.equal(snapPoints([{ start: 5, end: 9 }], () => [{ start: 9, end: 9 }]).length, 0, "nothing of it in the saved video: left out");

// edits keep the raw times of the edges that don't move
let r = emptyEdits();
r = moveStart(r, shownPts[0], 12);
assert.deepEqual(r.added, [{ start: 12, end: 20.1, kind: "moved" }], "new start stored, untouched end stays raw");
assert.deepEqual(r.removed, [{ start: 10.4, end: 20.1 }], "the raw range is what is removed");
r = moveEnd(emptyEdits(), shownPts[1], 35.33);
assert.deepEqual(r.added, [{ start: 30.6, end: 35.33, kind: "moved" }], "new end stored as asked, untouched start stays raw");
// split inside the keyframe lead-in (before the raw start): the left half keeps the shown start
const lead = { start: 10, end: 20.25, raw: { start: 11.5, end: 20.1 } };
r = splitPoint(emptyEdits(), lead, 11.2);
assert.deepEqual(r.added.map((a) => [a.start, a.end]), [[10, 11.2], [11.2, 20.1]], "split in the lead-in");
assert.equal(splitPoint(emptyEdits(), lead, 10.6), null, "a half shorter than 1 s as shown: refused");
// lengths are checked on the range as shown
assert.ok(moveStart(emptyEdits(), { start: 10, end: 12.25, raw: { start: 10.4, end: 11.6 } }, 11.1), "1.15 s as shown is fine though raw would be 0.5 s");
assert.equal(moveStart(emptyEdits(), { start: 10, end: 12.25, raw: { start: 10.4, end: 11.6 } }, 11.5), null, "0.75 s as shown is refused");
// an old point without .raw behaves as before
assert.deepEqual(moveStart(emptyEdits(), { start: 10, end: 20 }, 12).added, [{ start: 12, end: 20, kind: "moved" }]);

/* ---------- "start here" / "end here" (Q / W) ---------- */
shownPts = snapPoints(applyEdits([{ start: 10.4, end: 20.1 }, { start: 30.6, end: 40.3 }, { start: 60.2, end: 70 }], emptyEdits()), fakeCut);
// [10, 20.25], [30, 40.5], [60, 70]
const tt = (t, edge, o = {}) => trimTarget(shownPts, t, edge, { startAt, endAt, duration: 100, ...o });
assert.deepEqual(tt(14.6, "start"), { index: 0, start: 14, end: 20.25, ask: 14 }, "start here inside a point: keyframe at or before the playhead");
assert.equal(tt(10.7, "start"), null, "start here in the point's first keyframe: changes nothing, so off");
assert.deepEqual(tt(15.1, "end"), { index: 0, start: 10, end: 15.25, ask: 15.1 }, "end here inside a point: stored as asked, shown at the clean cut");
assert.equal(tt(20.2, "end"), null, "end here where it already ends: off");
assert.equal(tt(20.1, "start"), null, "start here less than 1 s before the end: off");
assert.deepEqual(tt(19.6, "start"), { index: 0, start: 19, end: 20.25, ask: 19 }, "its keyframe still leaves 1.25 s: fine");
assert.equal(tt(10.6, "end"), null, "end here less than 1 s after the start: off");
// in a cut part: only a point the strip shows
assert.deepEqual(tt(25.5, "end", { view: { start: 15, end: 35 } }), { index: 0, start: 10, end: 25.5, ask: 25.5 }, "end here in a cut part stretches the point before");
assert.deepEqual(tt(25.5, "start", { view: { start: 15, end: 35 } }), { index: 1, start: 25, end: 40.5, ask: 25 }, "start here in a cut part pulls back the point after");
assert.equal(tt(25.5, "start", { view: { start: 20, end: 29 } }), null, "the point after is out of sight: no change");
assert.equal(tt(25.5, "end", { view: { start: 21, end: 30 } }), null, "the point before is out of sight: no change");
assert.deepEqual(tt(5, "start", { view: { start: 0, end: 12 } }), { index: 0, start: 5, end: 20.25, ask: 5 }, "before the first point");
assert.equal(tt(80, "start", { view: { start: 70, end: 90 } }), null, "after the last point: nothing to pull back");
// "start here" can't reach into the point before: it stops at its end
assert.deepEqual(tt(20.6, "start", { view: { start: 15, end: 35 } }), { index: 1, start: 20.25, end: 40.5, ask: 20.25 }, "keyframe inside the point before: touch it instead");
// "end here" stops at the next point's start
assert.deepEqual(tt(29.95, "end", { view: { start: 20, end: 40 } }), { index: 0, start: 10, end: 30, ask: 29.95 }, "clean cut past the next point: touch it instead");
// the selected point wins when the playhead makes sense for it
assert.deepEqual(tt(25.5, "end", { selected: 0 }), { index: 0, start: 10, end: 25.5, ask: 25.5 }, "selected point, playhead after it");
assert.deepEqual(tt(25.5, "start", { selected: 1 }), { index: 1, start: 25, end: 40.5, ask: 25 }, "selected point, playhead before it");
assert.deepEqual(tt(35.2, "start", { selected: 0 }), { index: 1, start: 35, end: 40.5, ask: 35 }, "playhead in another point: that point, not the selected one");
assert.equal(indexAt(shownPts, 40.5), -1);
assert.equal(indexAt(shownPts, 30), 1);

/* ---------- after undo / redo: which point to select ---------- */
const before = [{ start: 10, end: 20 }, { start: 30, end: 40 }];
assert.deepEqual(changedRange(before, [{ start: 10, end: 20 }, { start: 32, end: 40 }]), { start: 32, end: 40 }, "a trim: the trimmed point");
assert.deepEqual(changedRange([{ start: 10, end: 15 }, { start: 15, end: 20 }, { start: 30, end: 40 }], before), { start: 10, end: 20 }, "a split undone: the joined point");
assert.deepEqual(changedRange(before, [{ start: 10, end: 15 }, { start: 15, end: 20 }, { start: 30, end: 40 }]), { start: 15, end: 20 }, "a split redone: the right half");
assert.deepEqual(changedRange([before[1]], before), before[0], "a delete undone: the point that came back");
assert.equal(changedRange(before, [before[1]]), null, "a delete redone: nothing to select");
assert.equal(changedRange([{ start: 1, end: 2 }, { start: 3, end: 4 }], before), null, "a reset: not clear");

console.log("editor rules: all checks passed");
