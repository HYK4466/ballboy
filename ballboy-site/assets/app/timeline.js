/* Editing strip (edit mode): the ORIGINAL video's timeline, zoomed in, sliding sideways under a fixed
 * playhead line in the middle, like a phone video editor. Points are coloured blocks with their
 * number, the cut parts are dimmed, and the loudness curve and the detector's hits are drawn across
 * it all, so you can see where the ball was hit.
 *
 * Knows nothing about the app: it is given the duration, the loudness curve, the hits, the points,
 * the selected point and the current time, and tells the page what the user did:
 *   "scrubstart"                                  the user started moving the strip
 *   "scrub"     {t}                               the user moved it: t = the time under the playhead
 *   "select"    {index}                           a point was tapped; -1 = a cut part was tapped, or the
 *                                                 selected point slid out of view (never edit what you can't see)
 *   "trimstart" {index, edge}                     a handle was grabbed (edge "start" | "end")
 *   "trim"      {index, edge, t, start, end}      it is being dragged: t = where the edge is now
 *   "trimend"   {index, edge, start, end, ask, changed}  it was let go (changed false: nothing to save);
 *                                                 ask = the time to store for the moved edge
 *   "zoom"      {level, pxPerSec}
 *   "view"      {start, end}                      the part of the timeline in view changed (seconds)
 *
 * Snapping (setSnap, 12/7): a saved video can only start a point on a keyframe and end it at a clean
 * cut. With the video's table known, a dragged start steps from keyframe to keyframe (shown as faint
 * marks while dragging) and a dragged end goes to the clean cut the export will really use, so what
 * the bubble says is what gets saved.
 *
 * How it stays smooth on a phone, even for a 1-hour video (360,000 loudness values):
 *   - The scrolling is the browser's own: a transparent scroll box with a wide empty spacer lies over
 *     the canvas, so a flick keeps its momentum for free and the page still scrolls up and down.
 *   - One canvas the size of the strip (sharp on any screen) is redrawn for the visible window only.
 *   - The loudness curve is read from a max pyramid (each level = the max of 2 values of the one
 *     below), so a zoomed-out view reads a few values per pixel, not thousands.
 *   - Scrolls we make ourselves (following the playback) are told apart from the user's by the
 *     position we asked for; while a finger is down or the strip is still gliding, ours are skipped.
 */

export const ZOOMS = [4, 8, 20, 40, 80];   // pixels per second
const DEFAULT_ZOOM = 2;
const RULER_H = 18;       // px: time labels at the top
const HITS_H = 10;        // px: hit ticks at the bottom
const EDGE_ZONE = 40;     // px from the strip's sides where a dragged handle scrolls the strip
const EDGE_SPEED = 10;    // px per frame at the very side
const USER_QUIET_MS = 250;   // the strip counts as the user's until this long after their last scroll

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pad2 = (n) => String(n).padStart(2, "0");
function clockLabel(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}
// ruler steps [labelled, small tick] in seconds; the first whose labels are at least 70 px apart is used
const RULER_STEPS = [[1, 0.2], [2, 0.5], [5, 1], [10, 2], [15, 5], [30, 5], [60, 10], [120, 30], [300, 60],
  [600, 120], [900, 300], [1800, 300], [3600, 600]];

export class EditStrip extends EventTarget {
  /** @param {HTMLElement} root  an empty element; the strip fills it
   *  @param {{minLen?: number, label?: (d: {edge: string, t: number, start: number, end: number}) => string,
   *           note?: (d: {edge: string}) => string}} [opts]
   *         minLen: shortest point a handle can make (s); label: the text in the bubble while dragging;
   *         note: a second, smaller line in the bubble ("" for none) */
  constructor(root, opts = {}) {
    super();
    this.root = root;
    this.minLen = opts.minLen ?? 1;
    this.label = opts.label || ((d) => `${d.t.toFixed(1)} s`);
    this.note = opts.note || (() => "");
    this.snap = null;         // {startAt, endAt, keys} once the video's table is known
    this._view = { start: 0, end: 0 };
    this.duration = 0;
    this.points = [];
    this.selected = -1;
    this.time = 0;            // the time under the playhead
    this.zoom = DEFAULT_ZOOM;
    this.drag = null;         // the handle being dragged
    this.w = 0; this.h = 0;
    this._pyr = [];           // loudness max pyramid
    this._hitT = new Float64Array(0); this._hitH = new Float32Array(0);
    this._expect = NaN;       // the scrollLeft we set ourselves: a scroll event there is ours
    this._userAt = -1e9;      // when the user last moved the strip
    this._touching = false;
    this._scrubbing = false;
    this._userScrolls = 0;    // counts the user's scrolls, so a tap can tell it wasn't a scroll
    this._quietTimer = 0;
    this._wheelZoom = 0;
    this._build();
  }

  get pps() { return ZOOMS[this.zoom]; }
  get canZoomIn() { return this.zoom < ZOOMS.length - 1; }
  get canZoomOut() { return this.zoom > 0; }
  /** The part of the timeline in view, in seconds (null before the strip has a size). */
  get view() { return this.w ? { start: this._timeAtX(0), end: this._timeAtX(this.w) } : null; }
  /** Can the user see any of this range on the strip? */
  shows(r) { const v = this.view; return !v || (r.start < v.end && r.end > v.start); }
  /** Is the user moving the strip (finger down, mouse drag, or still gliding)? */
  get userBusy() { return this._touching || !!this._mouse || performance.now() - this._userAt < USER_QUIET_MS; }

  /* ---------- data in ---------- */

  /** @param {{duration: number, env?: Float32Array, fps?: number, hits?: {t: number, db: number}[]}} d */
  setData({ duration, env, fps = 100, hits = [] }) {
    this.duration = duration || 0;
    this.fps = fps;
    this.env = env || new Float32Array(0);
    this._pyr = maxPyramid(this.env);
    // loudness in dB → bar height: the loudest quarter of the video rises above the floor (the
    // background noise stays flat), the match's loud hits (their 90th percentile, as the detector
    // counts them) reach nearly the top
    const stride = Math.max(1, Math.floor(this.env.length / 20000)), sample = [];
    for (let i = 0; i < this.env.length; i += stride) sample.push(toDb(this.env[i]));
    sample.sort((a, b) => a - b);
    const hitDb = hits.map((h) => h.db).sort((a, b) => a - b);
    this._lo = sample.length ? sample[Math.floor(0.75 * (sample.length - 1))] : -60;
    this._hi = hitDb.length ? hitDb[Math.floor(0.9 * (hitDb.length - 1))] + 3 : (sample.length ? sample[sample.length - 1] : 0);
    if (!(this._hi > this._lo + 6)) this._hi = this._lo + 6;
    // hit ticks: louder hits get taller ticks (the loud ones are the near player's shots)
    const loud = hitDb.length ? hitDb[Math.floor(0.9 * (hitDb.length - 1))] : 0;
    this._hitT = Float64Array.from(hits, (h) => h.t);
    this._hitH = Float32Array.from(hits, (h) => clamp((h.db - (loud - 20)) / 20, 0.25, 1));
    this.drag = null;
    this.selected = -1;
    this.time = 0;
    this._readColors();
    this._layout();
  }

  /** The points as shown (sorted, not overlapping; touching is fine). */
  setPoints(points) {
    this.points = points;
    if (this.selected >= points.length) this.selected = -1;
    this.draw();
  }

  setSelected(index) {
    this.selected = index;
    this.draw();
  }

  /** @param {{startAt: (t: number) => number, endAt: (t: number) => number, keys?: Float64Array} | null} snap
   *  where a point asked to start / end at t really starts / ends, and the keyframe times; null = free */
  setSnap(snap) {
    this.snap = snap;
    this.draw();
  }

  /** Follow the video. Skipped while the user moves the strip or drags a handle: their move wins. */
  setTime(t) {
    if (this.drag || this.userBusy) return;
    this.time = clamp(t || 0, 0, this.duration);
    this._scrollTo(this.time * this.pps);
    this.draw();
  }

  setZoom(level) {
    level = clamp(level, 0, ZOOMS.length - 1);
    if (level === this.zoom) return;
    this.zoom = level;
    this._layout();
    this.dispatchEvent(new CustomEvent("zoom", { detail: { level, pxPerSec: this.pps } }));
  }
  zoomIn() { this.setZoom(this.zoom + 1); }
  zoomOut() { this.setZoom(this.zoom - 1); }

  /* ---------- page parts ---------- */

  _build() {
    const r = this.root;
    r.classList.add("strip");
    r.textContent = "";
    const el = (tag, cls, parent = r) => { const e = document.createElement(tag); e.className = cls; parent.appendChild(e); return e; };
    this.canvas = el("canvas", "strip-canvas");
    this.canvas.setAttribute("aria-hidden", "true");
    this.ctx = this.canvas.getContext("2d");
    this.scroller = el("div", "strip-scroll");
    this.spacer = el("div", "strip-spacer", this.scroller);
    this.handles = { start: el("div", "strip-handle start"), end: el("div", "strip-handle end") };
    el("div", "strip-playhead");
    this.bubble = el("div", "strip-bubble");
    for (const edge of ["start", "end"]) {
      const h = this.handles[edge];
      h.setAttribute("aria-hidden", "true");
      h.addEventListener("pointerdown", (e) => this._grab(e, edge));
      h.addEventListener("pointermove", (e) => this._dragMove(e));
      h.addEventListener("pointerup", (e) => this._letGo(e, false));
      h.addEventListener("pointercancel", (e) => this._letGo(e, true));
      h.addEventListener("lostpointercapture", (e) => this._letGo(e, true));
    }

    const s = this.scroller;
    s.addEventListener("scroll", () => this._onScroll(), { passive: true });
    // a finger on the strip: its scroll (and the glide after it) is the user's, not the playback's
    s.addEventListener("touchstart", () => { this._touching = true; }, { passive: true });
    const lift = (e) => { if (!e.touches.length) { this._touching = false; this._userAt = Math.max(this._userAt, performance.now() - USER_QUIET_MS + 80); } };
    s.addEventListener("touchend", lift, { passive: true });
    s.addEventListener("touchcancel", lift, { passive: true });
    s.addEventListener("pointerdown", (e) => this._down(e));
    s.addEventListener("pointermove", (e) => this._mouseMove(e));
    s.addEventListener("pointerup", (e) => this._up(e));
    s.addEventListener("pointercancel", () => { this._tap = null; this._mouse = null; });
    s.addEventListener("wheel", (e) => this._wheel(e), { passive: false });

    new ResizeObserver(() => this._layout()).observe(r);
    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const redo = () => { this._readColors(); this.draw(); };
      if (mq.addEventListener) mq.addEventListener("change", redo); else if (mq.addListener) mq.addListener(redo);
    }
  }

  _readColors() {
    const cs = getComputedStyle(this.root), v = (name, dflt) => cs.getPropertyValue(name).trim() || dflt;
    this.c = {
      bg: v("--surface-2", "#ECF0E4"), cut: v("--wait", "#CDD3CA"), point: v("--ball", "#D4EF3F"),
      ink: v("--ball-ink", "#18240C"), sel: v("--court", "#1C6A46"), text: v("--text", "#13201A"),
      muted: v("--muted", "#56645C"),
    };
  }

  /** Size the canvas and the spacer to the strip; keeps the playhead time. */
  _layout() {
    const w = this.scroller.clientWidth, h = this.root.clientHeight;
    if (!w || !h) { this.w = 0; return; }
    const dpr = window.devicePixelRatio || 1;
    if (w !== this.w || h !== this.h || this._dpr !== dpr) {
      this.w = w; this.h = h; this._dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.spacer.style.width = Math.ceil(this.duration * this.pps + w) + "px";
    this._scrollTo(this.time * this.pps);
    this.draw();
  }

  /* ---------- scrolling: ours and the user's ---------- */

  _scrollTo(left) {
    this.scroller.scrollLeft = left;
    this._expect = this.scroller.scrollLeft;   // what the browser made of it (rounded, kept in range)
  }

  _onScroll() {
    const left = this.scroller.scrollLeft;
    if (Math.abs(left - this._expect) < 1) return;   // our own (already drawn)
    this._expect = NaN;
    this._userMoved(left);
  }

  /** The user moved the strip to `left` (finger, glide, wheel or mouse). */
  _userMoved(left) {
    this._userAt = performance.now();
    this._userScrolls++;
    if (this.drag) return;   // can't happen with a finger on a handle; ignore just in case
    if (!this._scrubbing) {
      this._scrubbing = true;
      this.dispatchEvent(new CustomEvent("scrubstart"));
    }
    clearTimeout(this._quietTimer);
    this._quietTimer = setTimeout(() => { this._scrubbing = false; }, USER_QUIET_MS);
    this.time = clamp(left / this.pps, 0, this.duration);
    this.draw();
    this.dispatchEvent(new CustomEvent("scrub", { detail: { t: this.time } }));
  }

  _userScrollTo(left) {
    this._scrollTo(left);
    this._userMoved(this.scroller.scrollLeft);
  }

  /** Mouse wheel scrolls sideways; a pinch on a trackpad (ctrl + wheel) zooms. Sideways trackpad
   * swipes are scrolled by the browser itself. */
  _wheel(e) {
    if (e.ctrlKey) {
      e.preventDefault();
      this._wheelZoom += e.deltaY;
      if (Math.abs(this._wheelZoom) > 40) { this._wheelZoom < 0 ? this.zoomIn() : this.zoomOut(); this._wheelZoom = 0; }
      return;
    }
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * this.w : e.deltaY;
    this._userScrollTo(this.scroller.scrollLeft + px);
  }

  /* ---------- taps (select) and mouse drags (scrub) ---------- */

  _down(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    this._tap = { id: e.pointerId, x: e.clientX, y: e.clientY, at: performance.now(), scrolls: this._userScrolls };
    if (e.pointerType === "mouse") {
      this._mouse = { id: e.pointerId, x: e.clientX, left: this.scroller.scrollLeft, moved: false };
      this.scroller.setPointerCapture(e.pointerId);
    }
  }

  _mouseMove(e) {
    const m = this._mouse;
    if (!m || e.pointerId !== m.id) return;
    if (!m.moved && Math.abs(e.clientX - m.x) < 4) return;
    m.moved = true;
    this._userScrollTo(m.left - (e.clientX - m.x));
  }

  _up(e) {
    const tap = this._tap, m = this._mouse;
    this._tap = null;
    this._mouse = null;
    if (!tap || e.pointerId !== tap.id) return;
    if ((m && m.moved) || tap.scrolls !== this._userScrolls) return;
    if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10 || performance.now() - tap.at > 700) return;
    const x = e.clientX - this.root.getBoundingClientRect().left;
    const t = this._timeAtX(x);
    this.dispatchEvent(new CustomEvent("select", { detail: { index: this._indexAt(t) } }));
  }

  /* ---------- handles: trim a point ---------- */

  _grab(e, edge) {
    const p = this.points[this.selected];
    if (!p || this.drag) return;
    e.preventDefault();
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
    const i = this.selected, prev = this.points[i - 1], next = this.points[i + 1];
    const edgeX = this._x(edge === "start" ? p.start : p.end);
    this.drag = {
      edge, index: i, id: e.pointerId, start: p.start, end: p.end, from: { start: p.start, end: p.end },
      grab: e.clientX - this.root.getBoundingClientRect().left - edgeX,   // finger's distance from the edge
      x: e.clientX, raf: 0,
      // limits: at least minLen long, not past a neighbour's edge (touching is fine), inside the video
      lo: edge === "start" ? Math.max(0, prev ? prev.end : 0) : p.start + this.minLen,
      hi: edge === "start" ? p.end - this.minLen : Math.min(this.duration, next ? next.start : this.duration),
    };
    this.root.classList.add("trimming");
    this.dispatchEvent(new CustomEvent("trimstart", { detail: { index: i, edge } }));
    this._dragUpdate();
  }

  _dragMove(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    d.x = e.clientX;
    this._dragUpdate();
    if (!d.raf && this._edgeSpeed()) d.raf = requestAnimationFrame(() => this._edgeScroll());
  }

  /** Puts the dragged edge under the finger (within its limits, snapped to where the saved video can
   * really cut), redraws, tells the page. */
  _dragUpdate() {
    const d = this.drag;
    const x = d.x - this.root.getBoundingClientRect().left - d.grab;
    const ask = clamp(this._timeAtX(x), d.lo, d.hi);
    let t = ask;
    if (this.snap) {
      // a start goes back to its keyframe (not into the point before: then it touches it);
      // an end goes on to the next clean cut (not past the next point: then it touches it)
      t = d.edge === "start" ? Math.max(d.lo, this.snap.startAt(ask)) : Math.min(d.hi, this.snap.endAt(ask));
    }
    d.ask = d.edge === "start" ? t : ask;   // a start is stored as its keyframe; an end as asked
    if (d.edge === "start") d.start = t; else d.end = t;
    this.draw();
    this._showBubble(t);
    this.dispatchEvent(new CustomEvent("trim", { detail: { index: d.index, edge: d.edge, t, start: d.start, end: d.end } }));
  }

  /** -1..1 when the finger is near a side of the strip (and the edge can still go that way), else 0. */
  _edgeSpeed() {
    const d = this.drag;
    if (!d) return 0;
    const px = d.x - this.root.getBoundingClientRect().left, t = d.edge === "start" ? d.start : d.end;
    if (px < EDGE_ZONE && t > d.lo) return -clamp((EDGE_ZONE - px) / EDGE_ZONE, 0, 1);
    if (px > this.w - EDGE_ZONE && t < d.hi) return clamp((px - (this.w - EDGE_ZONE)) / EDGE_ZONE, 0, 1);
    return 0;
  }

  _edgeScroll() {
    const d = this.drag;
    if (!d) return;
    d.raf = 0;
    const v = this._edgeSpeed();
    if (!v) return;
    this.time = clamp(this.time + (v * EDGE_SPEED) / this.pps, 0, this.duration);
    this._scrollTo(this.time * this.pps);
    this._dragUpdate();
    d.raf = requestAnimationFrame(() => this._edgeScroll());
  }

  _letGo(e, cancelled) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    cancelAnimationFrame(d.raf);
    this.drag = null;
    this.root.classList.remove("trimming");
    this.bubble.classList.remove("show");
    const changed = !cancelled && (Math.abs(d.start - d.from.start) > 0.005 || Math.abs(d.end - d.from.end) > 0.005);
    const out = changed ? d : d.from;
    this.draw();
    this.dispatchEvent(new CustomEvent("trimend", { detail: {
      index: d.index, edge: d.edge, start: out.start, end: out.end, ask: changed ? d.ask : undefined, changed,
    } }));
  }

  _showBubble(t) {
    const d = this.drag, b = this.bubble;
    b.textContent = this.label({ edge: d.edge, t, start: d.start, end: d.end });
    const note = this.note({ edge: d.edge });
    if (note) {
      const small = document.createElement("small");
      small.textContent = note;
      b.appendChild(small);
    }
    b.classList.add("show");
    const half = b.offsetWidth / 2;
    b.style.transform = `translateX(${clamp(this._x(t), half, this.w - half) - half}px)`;
  }

  /* ---------- geometry ---------- */

  _x(t) { return this.w / 2 + (t - this.time) * this.pps; }
  _timeAtX(x) { return this.time + (x - this.w / 2) / this.pps; }

  /** The point at time t, or -1. */
  _indexAt(t) {
    const p = this.points;
    let lo = 0, hi = p.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t < p[mid].start) hi = mid - 1;
      else if (t >= p[mid].end) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  /** The largest loudness value in env[a, b). */
  _maxRange(a, b) {
    const pyr = this._pyr;
    if (!pyr.length) return 0;
    a = Math.max(0, a);
    b = Math.min(pyr[0].length, b);
    if (b <= a) return 0;
    // blocks of half the range or less: at most 5 reads, and peaks can't smear far into the neighbours
    const k = Math.min(pyr.length - 1, Math.max(0, 31 - Math.clz32(b - a) - 1));
    const L = pyr[k];
    let m = 0;
    for (let i = a >> k, last = (b - 1) >> k; i <= last; i++) if (L[i] > m) m = L[i];
    return m;
  }

  /* ---------- drawing ---------- */

  draw() {
    const W = this.w, H = this.h, ctx = this.ctx, c = this.c;
    if (!W || !H || !c) return;
    const pps = this.pps, d = this.drag;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    const top = RULER_H, bottom = H - HITS_H, laneH = bottom - top, mid = top + laneH / 2;
    const t0 = this._timeAtX(0), t1 = this._timeAtX(W);
    const X = (t) => this._x(t);

    // background, and the dimmed cut parts (everything in the lane that isn't a point)
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, W, H);
    const x0v = Math.max(0, X(0)), x1v = Math.min(W, X(this.duration));
    ctx.fillStyle = c.cut;
    ctx.fillRect(x0v, top, Math.max(0, x1v - x0v), laneH);

    // the points as shown (the one being trimmed as it is now)
    const shown = [];
    for (let i = this._firstEndingAfter(t0); i < this.points.length && this.points[i].start < t1; i++) {
      const p = this.points[i];
      const r = d && d.index === i ? { start: d.start, end: d.end } : p;
      shown.push({ i, x0: X(r.start), x1: X(r.end) });
    }
    if (d && !shown.some((s) => s.i === d.index)) shown.push({ i: d.index, x0: X(d.start), x1: X(d.end) });
    const blocks = new Path2D();
    for (const s of shown) {
      // 1 px in from each end, so two points that touch show a line between them
      const a = Math.max(-4, s.x0 + 1), b = Math.min(W + 4, s.x1 - 1);
      if (b > a) blocks.rect(a, top + 3, b - a, laneH - 6);
    }
    ctx.fillStyle = c.point;
    ctx.fill(blocks);

    // the loudness curve, one bar per pixel column of the whole strip (columns fixed to the timeline,
    // not to the screen, so it doesn't shimmer while sliding)
    const wave = new Path2D(), fps = this.fps, span = this._hi - this._lo, maxH = laneH / 2 - 4;
    const left = this.time * pps - W / 2;
    for (let k = Math.floor(left), end = Math.ceil(left + W); k < end; k++) {
      const a = Math.floor((k / pps) * fps), b = Math.max(a + 1, Math.floor(((k + 1) / pps) * fps));
      if (b <= 0 || a >= this.env.length) continue;
      const v = this._maxRange(a, b);
      const hgt = Math.max(0.5, clamp((toDb(v) - this._lo) / span, 0, 1) * maxH);
      wave.rect(k - left, mid - hgt, 1, hgt * 2);
    }
    ctx.save();
    ctx.clip(blocks);
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = c.ink;
    ctx.fill(wave);
    ctx.restore();
    ctx.save();
    const outside = new Path2D();
    outside.rect(0, top, W, laneH);
    outside.addPath(blocks);
    ctx.clip(outside, "evenodd");
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = c.muted;
    ctx.fill(wave);
    ctx.restore();

    // while a start is dragged: faint marks where a saved video can start (the keyframes)
    if (d && d.edge === "start" && this.snap && this.snap.keys) {
      const keys = this.snap.keys;
      ctx.fillStyle = c.text;
      ctx.globalAlpha = 0.28;
      for (let i = lowerBound(keys, t0); i < keys.length && keys[i] <= t1; i++) ctx.fillRect(Math.round(X(keys[i])), top, 1, laneH);
      ctx.globalAlpha = 1;
    }

    // hits: a tick where the detector heard the ball, taller when louder
    ctx.fillStyle = c.text;
    ctx.globalAlpha = 0.7;
    for (let i = lowerBound(this._hitT, t0 - 0.1); i < this._hitT.length && this._hitT[i] <= t1 + 0.1; i++) {
      const hh = this._hitH[i] * (HITS_H - 2);
      ctx.fillRect(Math.round(X(this._hitT[i])) - 0.5, H - hh - 1, 1.5, hh);
    }
    ctx.globalAlpha = 1;

    // point numbers, kept in view while the point's start is off screen
    ctx.font = "800 11px system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillStyle = c.ink;
    for (const s of shown) {
      const label = String(s.i + 1), tw = ctx.measureText(label).width;
      const x = Math.min(Math.max(s.x0 + 5, 5), s.x1 - tw - 5);
      if (s.x1 - s.x0 >= tw + 8) ctx.fillText(label, x, top + 6);
    }

    // the selected point: outline + handles
    let sel = null;
    const si = d ? d.index : this.selected;
    if (si >= 0 && si < this.points.length) {
      const p = d ? d : this.points[si];
      sel = { x0: X(p.start), x1: X(p.end) };
      if (!d && (sel.x1 < 0 || sel.x0 > W)) sel = null;   // slid out of view: see below
    }
    if (sel) {
      ctx.strokeStyle = c.sel;
      ctx.lineWidth = 3;
      ctx.strokeRect(sel.x0 + 1.5, top + 1.5, sel.x1 - sel.x0 - 3, laneH - 3);
    }
    // a handle shows while its edge is in view; the one being dragged always stays (kept at the side),
    // since hiding it would take the finger's capture away and cancel the drag
    const place = (edge, x) => (!sel ? null : d && d.edge === edge ? clamp(x, -8, W + 8) : x >= -8 && x <= W + 8 ? x : null);
    this._placeHandle("start", place("start", sel && sel.x0), top, laneH);
    this._placeHandle("end", place("end", sel && sel.x1), top, laneH);

    this._drawRuler(t0, t1, X);

    if (Math.abs(t0 - this._view.start) > 1e-3 || Math.abs(t1 - this._view.end) > 1e-3) {
      this._view = { start: t0, end: t1 };
      this.dispatchEvent(new CustomEvent("view", { detail: { start: t0, end: t1 } }));
    }
    if (!sel && !d && this.selected !== -1) {   // never leave a point selected that can't be seen
      this.selected = -1;
      this.dispatchEvent(new CustomEvent("select", { detail: { index: -1, hidden: true } }));
    }
  }

  _drawRuler(t0, t1, X) {
    const ctx = this.ctx, c = this.c, W = this.w, pps = this.pps;
    const [major, minor] = RULER_STEPS.find(([m]) => m * pps >= 70) || RULER_STEPS[RULER_STEPS.length - 1];
    ctx.fillStyle = c.muted;
    ctx.globalAlpha = 0.6;
    for (let k = Math.max(0, Math.ceil(t0 / minor)); k * minor <= Math.min(t1, this.duration); k++) {
      const t = k * minor, isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      ctx.fillRect(Math.round(X(t)), RULER_H - (isMajor ? 7 : 3), 1, isMajor ? 7 : 3);
    }
    ctx.globalAlpha = 1;
    ctx.font = "600 10px system-ui, sans-serif";
    ctx.textBaseline = "top";
    for (let k = Math.max(0, Math.ceil((t0 - 60) / major)); k * major <= Math.min(t1, this.duration); k++) {
      const x = X(k * major) + 3;
      if (x > W) break;
      if (x < 0) continue;   // half a label at the left edge reads as a wrong time ("0" for "2:40")
      ctx.fillText(clockLabel(k * major), x, 2);
    }
  }

  _placeHandle(edge, x, top, laneH) {
    const h = this.handles[edge];
    if (x == null) { h.hidden = true; return; }
    h.hidden = false;
    h.style.top = top + "px";
    h.style.height = laneH + "px";
    // the 44 px touch area reaches mostly outward, so the two handles of a short point don't overlap
    h.style.transform = `translateX(${edge === "start" ? x - 36 : x - 8}px)`;
  }

  /** Index of the first point that ends after t (binary search). */
  _firstEndingAfter(t) {
    const p = this.points;
    let lo = 0, hi = p.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (p[mid].end <= t) lo = mid + 1; else hi = mid; }
    return lo;
  }
}

/** Level k holds the max of each run of 2^k values. */
function maxPyramid(env) {
  const levels = [env];
  let cur = env;
  while (cur.length > 1) {
    const next = new Float32Array(Math.ceil(cur.length / 2));
    for (let i = 0; i < next.length; i++) {
      const a = cur[2 * i], b = 2 * i + 1 < cur.length ? cur[2 * i + 1] : a;
      next[i] = a > b ? a : b;
    }
    levels.push(next);
    cur = next;
  }
  return levels;
}

function toDb(v) { return 20 * Math.log10(v > 1e-5 ? v : 1e-5); }

function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}
