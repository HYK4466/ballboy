/* Hand fixes on top of the detector: remove a wrong point, move a point's start or end, add a missed
 * one, split one in two. No page code, so it runs in Node too (tools/editor-check.mjs).
 *
 * Edits are stored as time ranges, not as "point 7", because the points renumber whenever the
 * sensitivity changes. Final points = detector points − removed ranges + added ranges.
 *   removed: [{start, end}]  a detector point mostly (≥ 50 %) inside a removed range is dropped
 *   added:   [{start, end, kind}]  kind "added" (a missed point) or "moved" (a start or end was changed)
 * Moving a start or end = remove the old range + add the new one. Splitting = remove the point + add
 * its two halves. Points that overlap are joined; points that only touch (a split, or an edge dragged
 * up to a neighbour) stay two points.
 *
 * Shown and raw (12/7): the saved video can only start a point on a keyframe and end it at a clean
 * cut, so the app SHOWS each point as the export will really cut it (snapPoints, given stitch.js's
 * cut rule). The stored edits stay the times that were asked ("raw"), so edits saved before keep
 * working; each shown point carries its raw range in `.raw`. The rules below check lengths on the
 * range as shown (what the user sees) and keep the raw times of the edges that don't move.
 * Points without `.raw` are their own raw range (no keyframe table: shown = raw). */

export const emptyEdits = () => ({ removed: [], added: [] });

const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const len = (r) => r.end - r.start;
const rawOf = (p) => p.raw || p;
export const MIN_LEN = 1;   // seconds; shorter points are refused
export const NEW_LEN = 5;   // seconds; how long a point added by hand starts out

/** Saved edits as they come back from the device (any older version, or junk) → clean edits. */
export function loadEdits(raw) {
  const ranges = (list) => (Array.isArray(list) ? list : [])
    .filter((r) => r && Number.isFinite(+r.start) && Number.isFinite(+r.end) && +r.end > +r.start);
  if (!raw || typeof raw !== "object") return emptyEdits();
  return {
    removed: ranges(raw.removed).map((r) => ({ start: +r.start, end: +r.end })),
    added: ranges(raw.added).map((r) => ({ start: +r.start, end: +r.end, kind: r.kind === "moved" ? "moved" : "added" })),
  };
}

/** Detector points (from segmentsFor) + edits → the points to watch (raw), sorted, overlaps joined. */
export function applyEdits(auto, edits) {
  const kept = auto.filter((s) => !edits.removed.some((r) => overlap(s, r) >= 0.5 * len(s)));
  const all = kept.map((s) => ({ ...s })).concat(edits.added.map((a) => ({
    start: a.start, end: a.end, conf: 1, hits: 0, unsure: false, kind: a.kind || "added",
  })));
  all.sort((a, b) => a.start - b.start);
  const out = [];
  for (const s of all) {
    const prev = out[out.length - 1];
    if (prev && s.start < prev.end) {          // overlapping: one point. Touching (start == end): two
      prev.end = Math.max(prev.end, s.end);
      prev.unsure = prev.unsure && s.unsure;
      prev.kind = prev.kind || s.kind;
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * Raw points (from applyEdits) → the points as shown: each one's range as the saved video will really
 * have it, from `cut` (stitch.js readCuts().cut: same order in, same order out). Without `cut` the
 * points show as they are. A point the saved video has nothing of (past the end of the picture) is
 * left out. Each shown point keeps its raw range in `.raw`.
 */
export function snapPoints(raw, cut) {
  const ranges = cut ? cut(raw) : raw;
  const out = [];
  raw.forEach((p, i) => {
    const r = ranges[i];
    if (!r || !(r.end - r.start > 1e-3)) return;
    out.push({ ...p, start: r.start, end: r.end, raw: { start: p.start, end: p.end } });
  });
  return out;
}

/** Remove a point (as shown, so possibly a detector point joined with an added one). */
export function removePoint(edits, point) {
  const r = rawOf(point), range = { start: r.start, end: r.end };
  return {
    removed: edits.removed.concat([range]),
    added: edits.added.filter((a) => overlap(a, range) < 0.5 * len(a)),
  };
}

/** Change where a point starts. Returns null if that would make it (as shown) shorter than MIN_LEN. */
export function moveStart(edits, point, t) {
  if (point.end - t < MIN_LEN) return null;
  const r = rawOf(point);
  return replace(edits, point, [{ start: Math.max(0, t), end: r.end > t ? r.end : point.end }]);
}

/** Change where a point ends. Returns null if that would make it (as shown) shorter than MIN_LEN. */
export function moveEnd(edits, point, t, duration = Infinity) {
  if (t - point.start < MIN_LEN) return null;
  const r = rawOf(point);
  return replace(edits, point, [{ start: r.start < t ? r.start : point.start, end: Math.min(duration, t) }]);
}

/** Cut a point in two at time t: two points that touch. Returns null if a half would be under MIN_LEN. */
export function splitPoint(edits, point, t) {
  if (!canSplit(point, t)) return null;
  const r = rawOf(point);
  return replace(edits, point, [
    { start: r.start < t ? r.start : point.start, end: t },
    { start: t, end: r.end > t ? r.end : point.end },
  ]);
}

/** Can the point be split at t? (both halves, as shown, at least MIN_LEN) */
export const canSplit = (point, t) => !!point && t - point.start >= MIN_LEN && point.end - t >= MIN_LEN;

/** Add a missed point. Returns null if it's shorter than MIN_LEN. */
export function addPoint(edits, start, end) {
  if (end < start) [start, end] = [end, start];
  if (end - start < MIN_LEN) return null;
  return { removed: edits.removed.slice(), added: edits.added.concat([{ start, end, kind: "added" }]) };
}

/**
 * Where a point added at time t would go: from t, NEW_LEN long, kept inside the cut part around t
 * (between the points before and after it, and inside 0..duration). Near the end of the cut part it
 * starts a little earlier, so it is still MIN_LEN long. null if t is inside a point or the cut part
 * is shorter than MIN_LEN. `points` = the points as shown (sorted, not overlapping).
 */
export function newPointAt(points, t, duration, length = NEW_LEN) {
  if (!(t >= 0 && t < duration)) return null;
  let gapStart = 0, gapEnd = duration;
  for (const p of points) {
    if (t >= p.start && t < p.end) return null;
    if (p.end <= t) gapStart = Math.max(gapStart, p.end);
    else if (p.start > t) { gapEnd = Math.min(gapEnd, p.start); break; }
  }
  if (gapEnd - gapStart < MIN_LEN) return null;
  const end = Math.min(gapEnd, t + length);
  const start = Math.max(gapStart, Math.min(t, end - MIN_LEN));
  return { start, end };
}

/** Index of the point (sorted, not overlapping) that contains t, or -1. */
export function indexAt(points, t) {
  let lo = 0, hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < points[mid].start) hi = mid - 1;
    else if (t >= points[mid].end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * "Start here" / "End here" (keys Q / W) with the playhead at t: which point changes, and how.
 * The selected point, if the playhead makes sense for it (inside it, or in the cut part next to the
 * edge that moves); else the point under the playhead; in a cut part, "end here" stretches the point
 * before it and "start here" pulls back the point after it, but only one the strip shows (`view`,
 * the strip's visible {start, end}): never change a point the user can't see.
 *   points   as shown (sorted, not overlapping)
 *   startAt  where a point asked to start at t really starts (the keyframe at or before t), as a time
 *            that is safe to store; endAt likewise for ends. Both default to t itself (no table).
 * Returns {index, start, end, ask}: the point's new range as it will show, and the time to store for
 * the moved edge. null when it would change nothing or make the point shorter than MIN_LEN.
 */
export function trimTarget(points, t, edge, opts = {}) {
  const { selected = -1, view = null, startAt = (x) => x, endAt = (x) => x, duration = Infinity } = opts;
  const n = points.length;
  const plan = (i) => {
    const p = points[i];
    if (edge === "start") {
      const lo = i > 0 ? points[i - 1].end : 0;
      if (t < lo || t >= p.end) return null;          // the playhead is in a different point
      const start = Math.max(lo, startAt(t));         // not into the point before (touching is fine)
      if (p.end - start < MIN_LEN || Math.abs(start - p.start) < 1e-4) return null;
      return { index: i, start, end: p.end, ask: start };
    }
    const hi = i + 1 < n ? points[i + 1].start : duration;
    if (t <= p.start || t > hi) return null;
    const end = Math.min(hi, endAt(t));
    if (end - p.start < MIN_LEN || Math.abs(end - p.end) < 1e-4) return null;
    return { index: i, start: p.start, end, ask: t };
  };
  if (selected >= 0 && selected < n) {
    const r = plan(selected);
    if (r) return r;
  }
  const under = indexAt(points, t);
  if (under !== -1) return plan(under);
  let j = -1;
  if (edge === "start") j = points.findIndex((p) => p.start > t);
  else for (let i = n - 1; i >= 0; i--) if (points[i].end <= t) { j = i; break; }
  if (j === -1) return null;
  const p = points[j];
  if (view && !(p.start < view.end && p.end > view.start)) return null;
  return plan(j);
}

/**
 * After undo or redo: the point to select, when it's clear which one changed. `before` and `after`
 * are raw points (applyEdits). One range that is new → it. Two new ranges that touch (a split done
 * again) → the second one, as a split selects it. Anything else (a point deleted, a reset) → null.
 */
export function changedRange(before, after) {
  const same = (a, b) => Math.abs(a.start - b.start) < 1e-6 && Math.abs(a.end - b.end) < 1e-6;
  const fresh = after.filter((p) => !before.some((q) => same(p, q)));
  if (fresh.length === 1) return fresh[0];
  if (fresh.length === 2 && Math.abs(fresh[0].end - fresh[1].start) < 1e-6) return fresh[1];
  return null;
}

function replace(edits, point, ranges) {
  const out = removePoint(edits, point);
  const kind = point.kind === "added" ? "added" : "moved";
  for (const r of ranges) out.added.push({ ...r, kind });
  return out;
}

/** How many hand fixes there are (for the "reset" button and usage numbers). */
export const editCount = (edits) => edits.removed.length + edits.added.length;
