/* Rally player: plays the ORIGINAL video file and jumps over the waiting time between points.
 * No new video is made, so it starts instantly and works for files of any size.
 * Points that touch (a point split in two) play on without a jump.
 * Edit mode (`editing`): seeking goes exactly where asked (no snapping to a point), and playback
 * started inside a cut part plays that part through, so a missed rally can be found; skipping starts
 * again at the next point.
 *
 * Knows only the <video> element and the list of segments ({start, end} in seconds).
 * The page listens for these events:
 *   "time"   every frame while playing, and after seeks       detail: {t, index, inside}
 *   "skip"   jumped over waiting time                          detail: {seconds}
 *   "state"  play / pause / ended                              detail: {playing, ended}
 */
export class RallyPlayer extends EventTarget {
  constructor(video) {
    super();
    this.video = video;
    this.segments = [];
    this.ralliesOnly = true;
    this.editing = false;
    this.ended = false;
    this._inCut = false;      // edit mode: playing through a cut part until the next point
    this._raf = 0;
    const tick = () => { this._tick(); if (!video.paused) this._raf = requestAnimationFrame(tick); };
    video.addEventListener("play", () => { this.ended = false; cancelAnimationFrame(this._raf); this._raf = requestAnimationFrame(tick); this._emitState(); });
    video.addEventListener("pause", () => { cancelAnimationFrame(this._raf); this._emitState(); });
    video.addEventListener("timeupdate", () => this._tick());   // keeps skipping if rAF is throttled
    video.addEventListener("seeked", () => this._emitTime());
    video.addEventListener("ended", () => { this.ended = true; this._emitState(); });
  }

  setSegments(segments) {
    this.segments = segments;
    this._emitTime();
  }

  setRalliesOnly(on) {
    this.ralliesOnly = on;
    this._emitTime();
  }

  get playing() { return !this.video.paused && !this.video.ended; }

  /** Index of the segment that contains t, or -1. */
  indexAt(t) {
    const s = this.segments;
    let lo = 0, hi = s.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t < s[mid].start) hi = mid - 1;
      else if (t >= s[mid].end) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  /** Index of the first segment that starts after t (or contains it), or -1 if none. */
  nextIndex(t) {
    return this.segments.findIndex((s) => s.end > t);
  }

  /** The point to show as "current": the one playing, or the next one coming up. */
  currentIndex(t = this.video.currentTime) {
    const i = this.indexAt(t);
    if (i !== -1) return i;
    const n = this.nextIndex(t);
    return n === -1 ? this.segments.length - 1 : n;
  }

  play() {
    const t = this.video.currentTime;
    this._inCut = this.editing && this.indexAt(t) === -1;
    if (this.ralliesOnly && this.segments.length && this.indexAt(t) === -1 && !this._inCut) {
      const n = this.nextIndex(t);
      this._seek(n === -1 ? this.segments[0].start : this.segments[n].start);   // at the end: start over
    }
    this.ended = false;
    return this.video.play().catch(() => {});
  }

  pause() { this.video.pause(); }
  toggle() { return this.playing ? this.pause() : this.play(); }

  jumpTo(index, autoplay = true) {
    const s = this.segments[index];
    if (!s) return;
    this._seek(s.start);
    if (autoplay) this.play();
  }

  next() {
    const i = this.indexAt(this.video.currentTime);
    const n = i === -1 ? this.nextIndex(this.video.currentTime) : i + 1;
    if (n !== -1 && n < this.segments.length) this.jumpTo(n, this.playing);
  }

  /** Back to the start of this point, or to the previous point if we're at its start already. */
  prev() {
    const t = this.video.currentTime, i = this.indexAt(t);
    if (i !== -1 && t - this.segments[i].start > 2) return this.jumpTo(i, this.playing);
    const n = this.nextIndex(t);
    const current = i !== -1 ? i : n === -1 ? this.segments.length : n;   // in waiting time: the coming point
    this.jumpTo(Math.max(0, current - 1), this.playing);
  }

  /** Seek to any time (e.g. a tap on the timeline). In rallies-only mode, waiting time snaps to the
   * next point, except in edit mode: there it goes exactly to t, and playing from a cut part plays it. */
  seek(t) {
    if (this.editing) this._inCut = this.indexAt(t) === -1;
    else if (this.ralliesOnly && this.segments.length && this.indexAt(t) === -1) {
      const n = this.nextIndex(t);
      t = n === -1 ? this.segments[this.segments.length - 1].end - 0.05 : this.segments[n].start;
    }
    this._seek(t);
  }

  /** Seconds of rallies before time t, and in total: the clock shown in rallies-only mode. */
  rallyClock(t = this.video.currentTime) {
    let before = 0, total = 0;
    for (const s of this.segments) {
      const len = s.end - s.start;
      total += len;
      if (t >= s.end) before += len;
      else if (t > s.start) before += t - s.start;
    }
    return { before, total };
  }

  _seek(t) {
    this.ended = false;
    // Browsers keep a video's time in whole microseconds and Chrome cuts off the rest (once when asked,
    // once more after the seek: up to 2 µs), so a seek to a point's start on a keyframe (235.21166… s)
    // lands a hair before it: on the frame before, which the saved video doesn't have, and outside the
    // point. 10 µs later (a 3000th of a frame) always lands on the start itself (12/7).
    this.video.currentTime = Math.max(0, t) + 1e-5;
    this._emitTime();
  }

  _tick() {
    const v = this.video;
    if (v.seeking) return;
    const t = v.currentTime;
    if (this.ralliesOnly && this.playing && this.segments.length) {
      const i = this.indexAt(t);
      if (this._inCut && i === -1) { this._emitTime(); return; }   // edit mode: let the cut part play
      this._inCut = false;
      if (i === -1 || t >= this.segments[i].end - 0.04) {
        const n = i === -1 ? this.nextIndex(t) : (i + 1 < this.segments.length ? i + 1 : -1);
        // the next point starts where this one ends (a split point): just play on, a jump would stutter
        if (i !== -1 && n !== -1 && this.segments[n].start - this.segments[i].end < 0.01) { this._emitTime(); return; }
        if (n === -1) {                       // past the last point: stop there
          v.pause();
          this.ended = true;
          this._emitState();
        } else {
          const gap = this.segments[n].start - t;
          this._seek(this.segments[n].start);
          if (gap > 1) this.dispatchEvent(new CustomEvent("skip", { detail: { seconds: gap } }));
          return;
        }
      }
    }
    this._emitTime();
  }

  _emitTime() {
    const t = this.video.currentTime, i = this.indexAt(t);
    this.dispatchEvent(new CustomEvent("time", { detail: { t, index: i === -1 ? this.currentIndex(t) : i, inside: i !== -1 } }));
  }

  _emitState() {
    this.dispatchEvent(new CustomEvent("state", { detail: { playing: this.playing, ended: this.ended } }));
  }
}
