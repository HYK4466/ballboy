/* Cuts one point out of the original video as a small .mp4, without re-encoding (fast, no quality loss).
 * Uses the same ffmpeg.wasm engine as extract.js. A cut without re-encoding has to start on a
 * keyframe, so the clip may begin up to a second or two early; points already have 3 s of lead-in. */
import { loadEngine } from "./extract.js";

export const MAX_CLIP_SEC = 180;   // longer points are cut to 3 minutes, to keep phone memory safe

let clipCount = 0;

/**
 * @param {File} file   the original match video
 * @param {number} start seconds
 * @param {number} end   seconds
 * @param {{vcodec?: string, name?: string}} opts
 * @returns {Promise<{file: File, trimmed: boolean, seconds: number}>}
 */
export async function makeClip(file, start, end, opts = {}) {
  const ff = await loadEngine();
  const length = Math.min(end - start, MAX_CLIP_SEC);
  const dir = "/clip" + (++clipCount);
  await ff.createDir(dir);
  await ff.mount("WORKERFS", { files: [file] }, dir);
  const out = `/clip${clipCount}.mp4`;
  const t0 = performance.now();
  try {
    const args = ["-hide_banner", "-ss", start.toFixed(2), "-t", length.toFixed(2), "-i", `${dir}/${file.name}`,
      "-map", "0:v:0?", "-map", "0:a:0?",          // just picture and sound: phone files carry extra data tracks
      "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart"];
    if (opts.vcodec === "hevc") args.push("-tag:v", "hvc1");   // so iPhones and Macs play HEVC clips
    args.push(out);
    const code = await ff.exec(args, 3 * 60 * 1000);
    if (code !== 0) throw new Error("ffmpeg code " + code);
    const data = await ff.readFile(out);
    await ff.deleteFile(out);
    return {
      file: new File([data], opts.name || "ballboy-clip.mp4", { type: "video/mp4" }),
      trimmed: end - start > MAX_CLIP_SEC,
      seconds: (performance.now() - t0) / 1000,
    };
  } finally {
    try { await ff.unmount(dir); await ff.deleteDir(dir); } catch (e) {}
  }
}

/** Can this browser hand a video file to other apps (KakaoTalk, Instagram, …)? */
export function canShareFile(file) {
  try { return !!(navigator.canShare && navigator.canShare({ files: [file] })); } catch (e) { return false; }
}
