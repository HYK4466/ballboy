/* BallBoy app page: pick a video → find the rallies → watch only the rallies → fix or share a point,
 * or save the whole match, rallies only, as one video.
 * The work is done by extract.js (sound), detector.js (rallies), editor.js (hand fixes), timeline.js
 * (edit mode's editing strip), player.js (skipping), clip.js (cutting one point), stitch.js (the
 * rallies-only video, and the keyframe table that makes the app show what it will save; loaded in the
 * background, so the rest works without it), store.js (remembering) and metrics.js (usage numbers:
 * off, nothing is sent). This file wires them to the page.
 *
 * What you see is what gets saved (12/7): the saved video can only start a point on a keyframe (about
 * every second) and end it at a clean cut. Once the video's table is read, every point is shown, played,
 * listed and totalled as the export will really cut it (state.segments = snapPoints(raw)). The hand
 * fixes stay stored as the times asked (raw), and the export gets the raw times plus the same table. */
import { analyzeFile, loadEngine, cancel as cancelExtract, ENVELOPE_VERSION } from "./extract.js";
import { analyze, segmentsFor, DETECTOR_VERSION } from "./detector.js";
import { emptyEdits, loadEdits, applyEdits, snapPoints, removePoint, moveStart, moveEnd, addPoint, splitPoint, canSplit,
  newPointAt, trimTarget, changedRange, editCount, MIN_LEN } from "./editor.js";
import { EditStrip } from "./timeline.js";
import { makeClip, canShareFile } from "./clip.js";
import { RallyPlayer } from "./player.js";
import { fileKey, loadMatch, saveMatch, loadView, saveView } from "./store.js";
import { track, saveRun } from "./metrics.js";

const DEV = new URLSearchParams(location.search).has("dev");   // shows the labels export for tools/eval

/* ---------- text ---------- */
const TEXT = {
  ko: {
    notVideo: "동영상 파일을 골라 주세요.",
    err_engine: "볼보이를 준비하지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요.",
    err_probe: "이 영상을 열지 못했어요. 찍은 그대로의 원본 영상 파일인지 확인해 주세요.",
    "err_no-audio": "이 영상에는 소리가 없어요. 볼보이는 공 치는 소리로 랠리를 찾아요.",
    err_read: "영상을 읽다가 멈췄어요. 화면을 켜 둔 채 다시 해 주세요.",
    left: "약 {t} 남음",
    loadedSaved: "지난번에 찾은 랠리를 불러왔어요",
    resumed: "지난번 보던 곳부터 이어서 봐요",
    matchTitle: (d) => `${d.getMonth() + 1}월 ${d.getDate()}일 경기`,
    summary: (s) => `<span class="big">${s.total} → ${s.rallies}</span><span class="saved">${s.saved} 절약</span><span class="muted">포인트 ${s.points}개</span>`,
    point: "포인트", unsure: "확실하지 않음",
    chipPoint: (i, n) => `포인트 ${i} / ${n}`, chipWait: "대기 시간", chipEnd: "경기 끝 · ▶ 처음부터",
    skipped: "⏭ 대기 {t} 건너뜀",
    sens: ["", "낮음", "보통", "높음"],
    hint: ["", "확실한 랠리만 · 짧은 포인트는 빠질 수 있어요", "추천 설정", "놓치는 포인트가 적지만 다른 소리도 잡힐 수 있어요"],
    videoError: "이 브라우저에서는 이 영상을 재생할 수 없어요. 다른 브라우저(크롬 등)로 열어 보세요.",
    edit: "✏️ 직접 편집", editDone: "✓ 완료",
    tagAdded: "직접 추가", tagMoved: "수정함",
    stripCut: "잘라낸 부분", bubble: (t, len) => `${t} · ${len}초`,
    bubbleKey: (n) => `저장 영상은 약 ${n}초마다만 시작할 수 있어요`,
    clockOrig: "원본", clockResult: "결과",
    eSplitWhere: "포인트 안에서, 양 끝에서 1초 넘게 떨어진 곳에서 자를 수 있어요",
    eAddWhere: "잘라낸 부분(포인트 밖)으로 옮긴 뒤 추가하세요",
    eStartNo: "여기로는 시작을 옮길 수 없어요. 포인트 안이나 바로 앞에서, 끝보다 1초 넘게 앞이어야 해요",
    eEndNo: "여기로는 끝을 옮길 수 없어요. 포인트 안이나 바로 뒤에서, 시작보다 1초 넘게 뒤여야 해요",
    eStartSame: (n) => `이미 여기서 시작해요. 저장 영상은 약 ${n}초마다만 시작할 수 있어요`,
    eTooShort: "포인트는 1초보다 길어야 해요", eUndone: "되돌렸어요", eNothing: "되돌릴 게 없어요",
    eRedone: "다시 했어요", eNothingRedo: "다시 할 게 없어요",
    eReset: "처음 찾은 결과로 돌렸어요 (되돌리기 가능)",
    delete: "삭제", share: "공유",
    clipTitle: (i, len) => `포인트 ${i} 클립 · ${len}`,
    clipTrimmed: "앞 3분만 담았어요", clipFail: "클립을 만들지 못했어요. 다시 해 주세요.",
    shareFail: "공유하지 못했어요. 저장한 뒤 직접 보내 주세요.", shareTitle: (i) => `볼보이 · 포인트 ${i}`,
    noShare: "이 브라우저는 바로 공유를 지원하지 않아요. 저장한 뒤 보내 주세요.",
    exportTitle: (len) => `랠리만 모은 영상 · ${len}`,
    exportMeta: (size, n) => `${size} · 포인트 ${n}개`,
    exportNote: (size) => `원본 영상은 그대로 남아요. 저장하려면 이 기기에 ${size} 정도의 빈 공간이 필요해요.`,
    exportNoShare: "이 브라우저는 바로 공유를 지원하지 않아요. 저장한 뒤 보내 주세요.",
    exportFormat: "이 영상은 한 파일로 모아 저장할 수 없는 형식이에요. 포인트 목록의 📤 버튼으로 포인트를 하나씩 공유해 주세요.",
    exportFail: "영상을 만들지 못했어요. 다시 해 주세요.",
    exportShareTitle: "볼보이 · 랠리만 모은 영상",
  },
  en: {
    notVideo: "Please pick a video file.",
    err_engine: "Couldn't get BallBoy ready. Check your connection and try again.",
    err_probe: "Couldn't open this video. Please pick the original video file, as it was filmed.",
    "err_no-audio": "This video has no sound. BallBoy finds rallies by the sound of the ball.",
    err_read: "Reading the video stopped. Keep the screen on and try again.",
    left: "about {t} left",
    loadedSaved: "Loaded the rallies found last time",
    resumed: "Picking up where you left off",
    matchTitle: (d) => `Match · ${d.toLocaleDateString("en", { month: "short", day: "numeric" })}`,
    summary: (s) => `<span class="big">${s.total} → ${s.rallies}</span><span class="saved">${s.saved} saved</span><span class="muted">${s.points} points</span>`,
    point: "Point", unsure: "Not sure",
    chipPoint: (i, n) => `Point ${i} / ${n}`, chipWait: "Waiting", chipEnd: "End of match · ▶ from the start",
    skipped: "⏭ Skipped {t} of waiting",
    sens: ["", "Low", "Medium", "High"],
    hint: ["", "Only clear rallies · short points may be left out", "Recommended", "Misses fewer points, but may pick up other sounds"],
    videoError: "This browser can't play this video. Try opening the page in another browser (e.g. Chrome).",
    edit: "✏️ Edit by hand", editDone: "✓ Done",
    tagAdded: "Added", tagMoved: "Edited",
    stripCut: "Cut out", bubble: (t, len) => `${t} · ${len} s`,
    bubbleKey: (n) => `Saved videos can only start about every ${n} s`,
    clockOrig: "Original", clockResult: "Result",
    eSplitWhere: "You can split inside a point, more than 1 second from its ends",
    eAddWhere: "Move to a cut-out part (outside the points) to add one",
    eStartNo: "Can't move a start here. Use it inside a point or just before it, more than 1 second before its end",
    eEndNo: "Can't move an end here. Use it inside a point or just after it, more than 1 second after its start",
    eStartSame: (n) => `It already starts here. Saved videos can only start about every ${n} s`,
    eTooShort: "A point must be longer than 1 second", eUndone: "Undone", eNothing: "Nothing to undo",
    eRedone: "Redone", eNothingRedo: "Nothing to redo",
    eReset: "Back to the points BallBoy found (you can undo this)",
    delete: "Delete", share: "Share",
    clipTitle: (i, len) => `Point ${i} clip · ${len}`,
    clipTrimmed: "Only the first 3 minutes", clipFail: "Couldn't make the clip. Please try again.",
    shareFail: "Couldn't share. Save it and send it yourself.", shareTitle: (i) => `BallBoy · Point ${i}`,
    noShare: "This browser can't share files directly. Save the clip and send it.",
    exportTitle: (len) => `Rallies only · ${len}`,
    exportMeta: (size, n) => `${size} · ${n} point${n === 1 ? "" : "s"}`,
    exportNote: (size) => `Your original video stays as it is. Saving needs about ${size} of free space on this device.`,
    exportNoShare: "This browser can't share this file directly. Save it and send it.",
    exportFormat: "This video's file type can't be saved as one file. You can still share points one by one with the 📤 button in the point list.",
    exportFail: "Couldn't make the video. Please try again.",
    exportShareTitle: "BallBoy · Rallies only",
  },
};
const lang = () => (document.documentElement.lang === "en" ? "en" : "ko");
const t = (key, vars) => {
  const s = TEXT[lang()][key];
  return typeof s === "string" ? s.replace(/\{(\w+)\}/g, (_, k) => vars[k]) : s;
};

/* ---------- helpers ---------- */
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
function clock(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
/** 83.47 → "1:23.4": the editing strip needs tenths of a second */
function clockTenth(sec) {
  sec = Math.max(0, sec || 0);
  const whole = Math.floor(sec);
  return `${clock(whole)}.${Math.floor((sec - whole) * 10)}`;
}
function megabytes(n) { return (n / 1e6).toFixed(0) + " MB"; }
function fileSize(n) { return n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : megabytes(Math.max(n, 1e6)); }
let toastTimer = 0;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}
function showScreen(name) {
  for (const id of ["pickScreen", "workScreen", "playerScreen"]) $(id).hidden = id !== name + "Screen";
  window.scrollTo(0, 0);
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
// shortcut labels as this computer's keyboard prints them
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const KEY_LABEL = MAC ? { undo: "⌘Z", redo: "⇧⌘Z", delete: "⌫" } : { undo: "Ctrl+Z", redo: "Ctrl+Y", delete: "Del" };
document.querySelectorAll("kbd[data-key]").forEach((k) => { k.textContent = KEY_LABEL[k.dataset.key]; });

/* ---------- state ---------- */
const state = {
  file: null, key: null, match: null, detection: null,
  raw: [],        // the points as the detector and the hand fixes say (times as asked)
  segments: [],   // the same points as shown, played and saved: cut where the export really cuts
  cuts: null,     // the video's keyframe table (stitch.js readCuts), once read; null = show raw times
  level: 2, videoURL: "", cancelled: false, working: false,
  edits: emptyEdits(), history: [], future: [],           // hand fixes, the undo and redo stacks
  editing: false, selected: -1,                           // edit mode, and the point selected on the strip
};
const video = $("video");
const player = new RallyPlayer(video);
/** "0.9": how often a saved video can start a point, for the drag bubble and messages */
function keyStep() {
  const k = state.cuts && state.cuts.keyTimes;
  if (!k || k.length < 3) return "1";
  const gaps = [];
  for (let i = 1; i < k.length; i++) gaps.push(k[i] - k[i - 1]);
  gaps.sort((a, b) => a - b);
  return String(Math.round(gaps[gaps.length >> 1] * 10) / 10);
}
const frameLen = () => (state.cuts ? state.cuts.frame : 1 / 30);   // ← → in edit mode
// edit mode's editing strip; the loudness curve it draws is state.match.env (100 values a second)
const strip = new EditStrip($("strip"), {
  minLen: MIN_LEN,
  label: (d) => t("bubble")(clockTenth(d.t), (d.end - d.start).toFixed(1)),
  note: (d) => (d.edge === "start" && state.cuts ? t("bubbleKey")(keyStep()) : ""),
});

loadEngine().catch(() => {});   // start downloading the engine now; problems show up when a video is picked
track("app_open");

/* The video's keyframe table, read in the background as soon as a video is picked (a few MB, never
 * the video itself). Until it is ready, or if this file type can't be read, points show their exact
 * times as before, with no message: the export says so itself if it can't save the file. */
async function loadCuts(file) {
  try {
    const { readCuts } = await import("./stitch.js");
    const cuts = await readCuts(file);
    if (state.file !== file) return;              // another video was picked meanwhile
    state.cuts = cuts;
    if (state.match) { useCuts(); applySegments(); }
  } catch (e) {
    console.info("[ballboy] no keyframe table for this video; showing exact times", e && e.code ? e.code : e);
  }
}
function useCuts() {
  const c = state.cuts;
  strip.setSnap(c ? { startAt: c.startAt, endAt: c.endAt, keys: c.keyTimes } : null);
}

/* ---------- 1. pick ---------- */
function looksLikeVideo(file) {
  return /^video\//.test(file.type) || /\.(mp4|mov|m4v|3gp|mkv|webm|avi)$/i.test(file.name);
}
function showPickError(msg) {
  const el = $("pickError");
  el.textContent = msg;
  el.hidden = !msg;
}

$("fileInput").addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";   // so picking the same file again still fires "change"
  if (file) openFile(file);
});

async function openFile(file) {
  if (state.working) return;
  showPickError("");
  if (!looksLikeVideo(file)) { showScreen("pick"); showPickError(t("notVideo")); return; }
  closeVideo();
  state.file = file;
  state.key = fileKey(file);
  state.cuts = null;
  loadCuts(file);

  const saved = await loadMatch(state.key);
  if (saved && saved.envelopeVersion === ENVELOPE_VERSION && saved.env) {
    track("file_picked", "saved");
    state.match = saved;
    state.detection = analyze(saved.env, saved.fps);
    await showPlayer(true);
    return;
  }
  track("file_picked", "new");
  const result = await runAnalysis(file);
  if (!result) return;
  state.match = {
    name: file.name, size: file.size, savedAt: Date.now(),
    info: result.info, env: result.env, fps: result.fps,
    envelopeVersion: result.envelopeVersion, readSeconds: result.readSeconds,
  };
  state.detection = analyze(result.env, result.fps);   // the "grouping rallies" step on the work screen
  saveMatch(state.key, state.match);
  await showPlayer(false);
  reportRun("ok");
}

/* ---------- 2. finding the rallies ---------- */
const STAGES = ["engine", "probe", "sound", "detect"];
// share of the progress bar for each stage (the engine download happens only on the first visit)
const SPAN = { engine: [0, 0.08], probe: [0.08, 0.1], sound: [0.1, 0.97], detect: [0.97, 1] };
let wakeLock = null;

/* usage numbers: one "runs" row per analysis, however it ends (numbers only, never the file name).
 * metrics.js is off now, so the row is built and sent nowhere. */
let run = null;   // the analysis going on now: when it started and how far it got
function reportRun(status, code) {
  if (!run) return;
  const ok = status === "ok";
  saveRun({
    status,
    processSeconds: (performance.now() - run.started) / 1000,
    ...(ok ? {
      videoSeconds: state.match.info.duration, rallySeconds: player.rallyClock().total,
      rallies: state.segments.length, sensitivity: state.level,
    } : {
      error: `${code ? code + " " : ""}at ${run.stage} ${Math.floor(run.fraction * 100)}%`,
    }),
  });
  if (ok) track("analysis_done");
  else if (status !== "left") track("analysis_fail", code || status);
  if (status !== "left") run = null;   // a page that was left can come back and still finish
}
// leaving mid-analysis is its own row: it tells us when a long analysis is too long
window.addEventListener("pagehide", () => {
  if (state.working && run && !run.leftSent) { run.leftSent = true; reportRun("left"); }
});

function setStage(stage) {
  const at = STAGES.indexOf(stage);
  document.querySelectorAll(".work-steps li").forEach((li) => {
    const i = STAGES.indexOf(li.dataset.stage);
    li.classList.toggle("done", i < at);
    li.classList.toggle("now", i === at);
  });
  setBar(SPAN[stage][0]);
}
function setBar(fraction, eta) {
  $("workBar").style.width = (fraction * 100).toFixed(1) + "%";
  $("workPct").textContent = Math.floor(fraction * 100) + "%";
  $("workEta").textContent = eta ? t("left", { t: clock(eta) }) : "";
}
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { wakeLock = null; }
}
document.addEventListener("visibilitychange", () => {
  if (state.working && document.visibilityState === "visible" && (!wakeLock || wakeLock.released)) keepAwake();
});

async function runAnalysis(file) {
  state.working = true;
  state.cancelled = false;
  showScreen("work");
  $("workFile").textContent = `${file.name} · ${(file.size / 1e9).toFixed(2)} GB`;
  $("engineBytes").textContent = "";
  setStage("engine");
  keepAwake();
  let soundStart = 0;
  run = { started: performance.now(), stage: "engine", fraction: 0 };
  try {
    const result = await analyzeFile(file, {
      onStage: (stage) => {
        setStage(stage);
        run.stage = stage; run.fraction = 0;
        if (stage === "sound") soundStart = performance.now();
      },
      onProgress: (p) => {
        const [a, b] = SPAN[p.stage];
        run.fraction = p.fraction;
        let eta = 0;
        if (p.stage === "engine" && p.got) $("engineBytes").textContent = megabytes(p.got) + (p.total ? " / " + megabytes(p.total) : "");
        if (p.stage === "sound" && p.fraction > 0.03) {
          const elapsed = (performance.now() - soundStart) / 1000;
          eta = elapsed / p.fraction * (1 - p.fraction);
        }
        setBar(a + (b - a) * p.fraction, eta);
      },
    });
    setStage("detect");
    return result;
  } catch (e) {
    console.warn("[ballboy]", e);
    if (state.cancelled) reportRun("cancelled"); else reportRun("error", e.code || "read");
    showScreen("pick");
    if (!state.cancelled) showPickError(TEXT[lang()]["err_" + e.code] || t("err_read"));
    loadEngine().catch(() => {});   // get the engine ready again for the next try
    return null;
  } finally {
    state.working = false;
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

$("cancelBtn").addEventListener("click", () => {
  state.cancelled = true;
  cancelExtract();
});

/* ---------- 3. watch ---------- */
async function showPlayer(fromSaved) {
  const m = state.match;
  showScreen("player");
  $("matchTitle").textContent = t("matchTitle")(new Date(state.file.lastModified));
  $("videoError").hidden = true;
  state.videoURL = URL.createObjectURL(state.file);
  video.src = state.videoURL;

  const view = (await loadView(state.key)) || {};
  state.level = view.level || 2;
  state.edits = loadEdits(view.edits);
  state.history = [];
  state.future = [];
  state.selected = -1;
  strip.setData({ duration: m.info.duration, env: m.env, fps: m.fps, hits: state.detection.hits });
  useCuts();
  setEditing(false);
  $("sens").value = state.level;
  applySegments();

  const startAt = view.lastTime > 1 ? view.lastTime : state.segments.length ? state.segments[0].start : 0;
  const seekWhenReady = () => player.seek(startAt);
  if (video.readyState >= 1) seekWhenReady(); else video.addEventListener("loadedmetadata", seekWhenReady, { once: true });
  if (view.lastTime > 1) toast(t("resumed"));
  else if (fromSaved) toast(t("loadedSaved"));
}

function closeVideo() {
  player.pause();
  if (state.videoURL) URL.revokeObjectURL(state.videoURL);
  state.videoURL = "";
  video.removeAttribute("src");
  video.load();
}

function applySegments() {
  const duration = state.match.info.duration;
  state.raw = applyEdits(segmentsFor(state.detection.rallies, state.level, duration), state.edits);
  // as the saved video will cut them (the raw times as they are while the keyframe table isn't known)
  state.segments = snapPoints(state.raw, state.cuts && state.cuts.cut);
  player.setSegments(state.segments);
  strip.setPoints(state.segments);
  if (state.selected >= state.segments.length) state.selected = -1;
  renderTrack();
  renderList();
  renderSummary();
  renderSens();
  renderTools();
  $("exportBtn").disabled = !state.segments.length;
}

function renderSummary() {
  const total = state.match.info.duration;
  const rallies = player.rallyClock().total;
  const s = { total: clock(total), rallies: clock(rallies), saved: clock(total - rallies), points: state.segments.length };
  $("matchSummary").innerHTML = $("barSummary").innerHTML = t("summary")(s);
}

function renderSens() {
  $("sensLabel").textContent = t("sens")[state.level];
  $("sensHint").textContent = t("hint")[state.level];
}

function renderTrack() {
  const track = $("track"), duration = state.match.info.duration;
  track.textContent = "";
  state.segments.forEach((s, i) => {
    const el = document.createElement("span");
    el.className = "seg";
    el.style.left = (s.start / duration * 100) + "%";
    el.style.width = Math.max(0.25, (s.end - s.start) / duration * 100) + "%";
    el.dataset.i = i;
    track.appendChild(el);
  });
}

function renderList() {
  const list = $("pointList");
  list.textContent = "";
  state.segments.forEach((s, i) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "point-btn";
    const tag = s.kind === "added" ? t("tagAdded") : s.kind === "moved" ? t("tagMoved") : "";
    btn.innerHTML = `<span class="pname">${t("point")} ${i + 1}` +
      (tag ? `<span class="tag">${tag}</span>` : s.unsure ? `<span class="maybe">${t("unsure")}</span>` : "") +
      `<small>${clock(s.start)}</small></span><small>${clock(s.end - s.start)}</small>`;
    btn.addEventListener("click", () => {
      // edit mode: bring the point to the strip and select it, without playing
      if (state.editing) { player.pause(); goTo(state.segments[i].start); select(i); return; }
      track("point_jump", "list");
      player.jumpTo(i);
    });
    // second button: share the point, or delete it in edit mode
    const side = document.createElement("button");
    side.type = "button";
    if (state.editing) {
      side.className = "del-btn";
      side.textContent = "🗑";
      side.setAttribute("aria-label", `${t("delete")} ${t("point")} ${i + 1}`);
      side.addEventListener("click", () => commit(removePoint(state.edits, state.segments[i]), "edit_remove"));
    } else {
      side.className = "share-btn";
      side.textContent = "📤";
      side.setAttribute("aria-label", `${t("share")} ${t("point")} ${i + 1}`);
      side.addEventListener("click", () => openClip(i));
    }
    li.append(btn, side);
    list.appendChild(li);
  });
  $("pointCount").textContent = state.segments.length;
  $("noPoints").hidden = state.segments.length > 0;
  activeIndex = -1;
}

let activeIndex = -1;
function markActive(i) {
  if (i === activeIndex) return;
  activeIndex = i;
  const list = $("pointList");
  list.querySelectorAll("li.active").forEach((li) => li.classList.remove("active"));
  $("track").querySelectorAll(".seg.active").forEach((el) => el.classList.remove("active"));
  const li = list.children[i], seg = $("track").children[i];
  if (li) {
    li.classList.add("active");
    // keep the active point visible inside the list without scrolling the page
    const top = li.offsetTop - list.offsetTop, bottom = top + li.offsetHeight;
    if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) list.scrollTop = top - list.clientHeight / 3;
  }
  if (seg) seg.classList.add("active");
}

let timeText = "";
player.addEventListener("time", (e) => {
  const { t: now, index, inside } = e.detail, duration = state.match ? state.match.info.duration : 0;
  if (!duration) return;
  $("playhead").style.left = (now / duration * 100) + "%";
  let text;
  if (state.editing) {
    // two clocks, labelled: where the playhead is in the original, and in the result (of its length)
    const c = player.rallyClock(now);
    text = `<span class="clk"><small>${t("clockOrig")}</small> ${clockTenth(now)}</span>` +
      `<span class="clk"><small>${t("clockResult")}</small> ${clock(c.before)} / ${clock(c.total)}</span>`;
  } else if (player.ralliesOnly) {
    const c = player.rallyClock(now);
    text = `${clock(c.before)} / ${clock(c.total)}`;
  } else {
    text = `${clock(now)} / ${clock(duration)}`;
  }
  if (text !== timeText) $("timeLabel").innerHTML = timeText = text;
  const chip = $("chip");
  if (player.ended) { chip.hidden = false; chip.className = "screen-chip"; chip.textContent = t("chipEnd"); }
  else if (inside) { chip.hidden = false; chip.className = "screen-chip rally"; chip.textContent = t("chipPoint")(index + 1, state.segments.length); }
  else if (!player.ralliesOnly || state.editing) {
    chip.hidden = false; chip.className = "screen-chip wait"; chip.textContent = state.editing ? t("stripCut") : t("chipWait");
  }
  else chip.hidden = true;
  if (state.segments.length) markActive(index);
  if (state.editing) {
    if (seekWanted == null) strip.setTime(now);   // the strip follows (not while a newer seek is waiting)
    renderTools(now);
  }
});

let flashTimer = 0;
player.addEventListener("skip", (e) => {
  const el = $("skipFlash");
  el.textContent = t("skipped", { t: clock(e.detail.seconds) });
  el.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove("show"), 1300);
});

player.addEventListener("state", (e) => {
  const { playing } = e.detail;
  $("player").classList.toggle("is-playing", playing);
  $("playBtn").textContent = playing ? "⏸" : "▶";
  if (playing) track("play");
  if (!playing) rememberPosition();
});

/* controls */
$("playBtn").addEventListener("click", () => player.toggle());
$("bigPlay").addEventListener("click", () => player.play());
$("prevBtn").addEventListener("click", () => { track("point_jump", "prev"); player.prev(); });
$("nextBtn").addEventListener("click", () => { track("point_jump", "next"); player.next(); });
video.addEventListener("click", () => player.toggle());
$("modeToggle").addEventListener("change", (e) => {
  player.setRalliesOnly(e.target.checked);
  $("player").classList.toggle("rallies-only", e.target.checked);
  if (!e.target.checked) track("mode", "original");
});
$("player").classList.add("rallies-only");
$("sens").addEventListener("input", (e) => {
  state.level = Number(e.target.value);
  track("sensitivity", state.level);
  state.selected = -1;          // the points renumber: drop the selection rather than move it
  strip.setSelected(-1);
  applySegments();
  rememberPosition();
});
$("fsBtn").addEventListener("click", () => {
  const screen = $("screen");
  if (document.fullscreenElement) document.exitFullscreen();
  else if (screen.requestFullscreen) screen.requestFullscreen().catch(() => {});
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();   // iPhone: the system player (skipping still works)
});

/* timeline: tap or drag to move */
const timeline = $("timeline");
function timelineSeek(e) {
  if (!state.match) return;
  const r = timeline.getBoundingClientRect();
  const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  player.seek(x * state.match.info.duration);
}
timeline.addEventListener("pointerdown", (e) => {
  timeline.setPointerCapture(e.pointerId);
  timelineSeek(e);
  const move = (ev) => timelineSeek(ev);
  const up = () => { timeline.removeEventListener("pointermove", move); timeline.removeEventListener("pointerup", up); timeline.removeEventListener("pointercancel", up); };
  timeline.addEventListener("pointermove", move);
  timeline.addEventListener("pointerup", up);
  timeline.addEventListener("pointercancel", up);
});

/* keyboard: space = play/pause, ← → = previous/next point; edit mode has its own keys (editKey).
 * Keys go by e.code (the key's place on the keyboard), so they work while the Korean input is on.
 * Off while a field, a button or a popup has the focus. */
document.addEventListener("keydown", (e) => {
  const el = document.activeElement;
  if ($("playerScreen").hidden || !state.match) return;
  if (el && (/INPUT|TEXTAREA|SELECT|BUTTON/.test(el.tagName) || el.isContentEditable)) return;
  if (clipDialog.open || exportDialog.open) return;
  if (state.editing) { if (editKey(e)) e.preventDefault(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === "Space") { e.preventDefault(); player.toggle(); }
  else if (e.code === "ArrowRight") player.next();
  else if (e.code === "ArrowLeft") player.prev();
});

video.addEventListener("error", () => {
  if (!video.getAttribute("src")) return;
  $("videoError").textContent = t("videoError");
  $("videoError").hidden = false;
});
// the video's shape, so in edit mode its box shrinks to fit the window without black bars
video.addEventListener("loadedmetadata", () => {
  if (video.videoWidth && video.videoHeight) $("screen").style.setProperty("--ar", `${video.videoWidth} / ${video.videoHeight}`);
});

/* Buttons clicked with the mouse don't keep the keyboard focus, so the shortcuts keep working after a
 * click (they are off while a button has the focus). The keyboard can still reach every button.
 * The same for the language switch at the top. */
for (const el of [$("playerScreen"), document.querySelector(".lang-toggle")]) {
  if (el) el.addEventListener("mousedown", (e) => {
    if (e.button === 0 && e.target.closest("button")) e.preventDefault();
  });
}

/* ---------- edit mode: fix the points by hand on the editing strip ----------
 * The strip (timeline.js) shows the original video's timeline zoomed in; the tools act on the
 * playhead or the selected point. Every change is one step for undo/redo, saved for this video.
 * On a computer the page then uses the whole window (body.edit-mode in app.css): video and list on
 * top, the strip and its tools across the full width, Done and save below, all without scrolling. */
const HINT_KEY = "bb_edit_hint";
function setEditing(on) {
  if (on === state.editing) return;
  state.editing = on;
  player.editing = on;          // seeks go exactly where asked; playing from a cut part plays it through
  $("player").classList.toggle("editing", on);
  document.body.classList.toggle("edit-mode", on);
  $("editBar").hidden = !on;
  $("editFoot").hidden = !on;
  $("viewBox").hidden = !on;
  $("labelsBtn").hidden = !(on && DEV);
  let hintGone = false;
  try { hintGone = localStorage.getItem(HINT_KEY) === "closed"; } catch (e) {}
  $("editHint").hidden = !on || hintGone;
  if (!on && $("keysPop").matches(":popover-open")) $("keysPop").hidePopover();
  renderEditToggle();
  select(-1);
  if (state.match) renderList();
  if (on) strip.setTime(video.currentTime);
  if (state.match) player.setSegments(state.segments);   // redraws the clock: one or two clocks
  renderTools();
}
function renderEditToggle() {
  const b = $("editBtn");
  b.textContent = state.editing ? t("editDone") : t("edit");
  b.setAttribute("aria-pressed", String(state.editing));
  b.classList.toggle("is-done", state.editing);
  $("editBtnSmall").textContent = t("edit");
  $("editBtnSmall").hidden = state.editing;      // in edit mode "Done" sits next to the save button
}
function toggleEditing() {
  if (!state.editing) track("edit_open");
  setEditing(!state.editing);
}
$("editBtn").addEventListener("click", toggleEditing);
$("editBtnSmall").addEventListener("click", toggleEditing);
$("hintClose").addEventListener("click", () => {
  $("editHint").hidden = true;
  try { localStorage.setItem(HINT_KEY, "closed"); } catch (e) {}
});

function select(i) {
  state.selected = i;
  strip.setSelected(i);
  renderTools();
}

/* Seeks while scrubbing or trimming: one at a time and the latest wins, so the browser isn't asked
 * for 60 seeks a second while the mouse moves. */
let seekWanted = null;
function seekSoon(time) {
  if (video.seeking) seekWanted = time;
  else player.seek(time);
}
video.addEventListener("seeked", () => {
  if (seekWanted == null) return;
  const time = seekWanted;
  seekWanted = null;
  player.seek(time);
});
/** Where the playhead is going: the seek still waiting if there is one. The tools and keys act on
 * this, not on video.currentTime, or "→ → → W" pressed quickly would trim at a place already left. */
const playheadTime = () => (seekWanted != null ? seekWanted : video.currentTime);
/** Move the playhead now (and the strip with it), dropping any seek still waiting. */
function goTo(time) {
  seekWanted = null;
  player.seek(time);
}

/** Save a change: keep the old version for undo, recompute the points, remember, and select the point
 * that changed (the one made, moved, or the right half of a split). `event` is the usage-numbers name
 * of the change (edit_add, edit_remove, edit_move, edit_split). A change that ends up showing nothing
 * different (inside the same frame, or the same keyframe) is not kept as an undo step. */
function commit(next, event) {
  if (!next) { toast(t("eTooShort")); return false; }
  const before = state.raw, shownBefore = state.segments, editsBefore = state.edits;
  state.edits = next;
  applySegments();
  if (sameRanges(shownBefore, state.segments)) {
    state.edits = editsBefore;
    applySegments();
    return false;
  }
  if (event) track(event);
  state.history.push(editsBefore);
  state.future = [];
  select(changedIndex(before));
  rememberPosition();
  return true;
}
const sameRanges = (a, b) => a.length === b.length &&
  a.every((p, i) => Math.abs(p.start - b[i].start) < 1e-6 && Math.abs(p.end - b[i].end) < 1e-6);
/** The shown point whose raw range is new since `before` (editor.js changedRange), or -1. */
function changedIndex(before) {
  const r = changedRange(before, state.raw);
  if (!r) return -1;
  const i = state.segments.findIndex((s) => Math.abs(s.raw.start - r.start) < 1e-6 && Math.abs(s.raw.end - r.end) < 1e-6);
  return i !== -1 ? i : player.indexAt((r.start + r.end) / 2);
}
function undo() {
  if (!state.history.length) { toast(t("eNothing")); return; }
  state.future.push(state.edits);
  state.edits = state.history.pop();
  afterHistory(t("eUndone"));
}
function redo() {
  if (!state.future.length) { toast(t("eNothingRedo")); return; }
  state.history.push(state.edits);
  state.edits = state.future.pop();
  afterHistory(t("eRedone"));
}
/** After undo or redo: select the point that changed, when it's clear which one; if it is out of
 * sight, bring it to the playhead first (the strip never keeps a selection it doesn't show). */
function afterHistory(msg) {
  const before = state.raw;
  applySegments();
  const i = changedIndex(before);
  if (i !== -1 && !strip.shows(state.segments[i])) { player.pause(); goTo(state.segments[i].start); }
  select(i);
  rememberPosition();
  toast(msg);
}
$("resetBtn").addEventListener("click", () => {
  if (!editCount(state.edits)) return;
  commit(emptyEdits());
  toast(t("eReset"));
});

/** For "start here" / "end here": the selected point, what the strip shows, and where the saved video
 * can really start and end a point (the keyframe table; exact times without it). */
function trimOpts() {
  const c = state.cuts;
  return {
    selected: state.selected, view: strip.view, duration: state.match.info.duration,
    startAt: c ? c.startAt : undefined, endAt: c ? c.endAt : undefined,
  };
}
/** What each tool would act on at time `now`: start / end = editor.js trimTarget, split = the point
 * under the playhead (if both halves would be 1 s or more), delete = the selected point, else the one
 * under the playhead, add = where a new point would go (only in a cut part). */
function toolTargets(now = playheadTime()) {
  const i = player.indexAt(now), o = trimOpts();
  return {
    start: trimTarget(state.segments, now, "start", o),
    end: trimTarget(state.segments, now, "end", o),
    split: i !== -1 && canSplit(state.segments[i], now) ? i : -1,
    del: state.selected !== -1 ? state.selected : i,
    add: i === -1 ? newPointAt(state.segments, now, state.match.info.duration) : null,
  };
}
function renderTools(now = playheadTime()) {
  if (!state.editing || !state.match) return;
  const x = toolTargets(now);
  $("startHereBtn").disabled = !x.start;
  $("endHereBtn").disabled = !x.end;
  $("splitBtn").disabled = x.split === -1;
  $("deleteBtn").disabled = x.del === -1;
  $("addBtn").disabled = !x.add;
  $("undoBtn").disabled = !state.history.length;
  $("redoBtn").disabled = !state.future.length;
  $("zoomInBtn").disabled = !strip.canZoomIn;
  $("zoomOutBtn").disabled = !strip.canZoomOut;
}

/** "Start here" (Q) / "End here" (W): one point's start or end moves to the playhead; a start to the
 * keyframe at or before it, since that is where the saved video can start. One undo step. */
function trimHere(edge) {
  const now = playheadTime(), x = trimTarget(state.segments, now, edge, trimOpts());
  if (!x) {
    const i = player.indexAt(now), c = state.cuts;
    const same = edge === "start" && i !== -1 && c && Math.abs(c.startAt(now) - state.segments[i].start) < 1e-4;
    toast(same ? t("eStartSame")(keyStep()) : t(edge === "start" ? "eStartNo" : "eEndNo"));
    return;
  }
  const p = state.segments[x.index];
  commit(edge === "start" ? moveStart(state.edits, p, x.ask) : moveEnd(state.edits, p, x.ask, state.match.info.duration), "edit_move");
}
function splitNow() {
  const now = playheadTime(), i = toolTargets(now).split;
  if (i === -1) { toast(t("eSplitWhere")); return; }
  commit(splitPoint(state.edits, state.segments[i], now), "edit_split");   // the right half stays selected
}
function deleteNow() {
  const i = toolTargets().del;
  if (i !== -1) commit(removePoint(state.edits, state.segments[i]), "edit_remove");
}
function addNow() {
  const r = toolTargets().add;
  if (!r) { toast(t("eAddWhere")); return; }
  commit(addPoint(state.edits, r.start, r.end), "edit_add");   // selected, so its handles can adjust it
}
$("startHereBtn").addEventListener("click", () => trimHere("start"));
$("endHereBtn").addEventListener("click", () => trimHere("end"));
$("splitBtn").addEventListener("click", splitNow);
$("deleteBtn").addEventListener("click", deleteNow);
$("addBtn").addEventListener("click", addNow);
$("undoBtn").addEventListener("click", undo);
$("redoBtn").addEventListener("click", redo);
$("zoomInBtn").addEventListener("click", () => strip.zoomIn());
$("zoomOutBtn").addEventListener("click", () => strip.zoomOut());

/** ← → : one frame (Shift: one second). Steps add up while a seek is still on its way. */
function stepBy(dt) {
  player.pause();
  seekSoon(clamp(playheadTime() + dt, 0, state.match.info.duration));
}
/** ↑ ↓ : to the start of the previous / next point, and select it. */
function jumpPoint(dir) {
  const now = playheadTime(), segs = state.segments;
  let i = -1;
  if (dir > 0) i = segs.findIndex((s) => s.start > now + 0.01);
  else for (let k = segs.length - 1; k >= 0; k--) if (segs[k].start < now - 0.01) { i = k; break; }
  if (i === -1) return;
  goTo(segs[i].start);
  select(i);
}

/** Edit mode keys; true = handled (the page then does nothing else with the key). By e.code, so the
 * Korean input mode doesn't matter. Only undo / redo use Cmd or Ctrl; nothing uses Alt. */
function editKey(e) {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.altKey && (e.code === "KeyZ" || (e.ctrlKey && e.code === "KeyY"))) {
    if (e.code === "KeyY" || e.shiftKey) redo(); else undo();
    return true;
  }
  if (mod || e.altKey) return false;
  // a held key repeats: fine for moving around, but one press must be one change
  if (e.repeat && /^(Key[QWSA]|Delete|Backspace|Space)$/.test(e.code)) return true;
  // + and − also by the character: other keyboard layouts have them on other keys
  if (e.key === "+" || e.key === "=") { strip.zoomIn(); return true; }
  if (e.key === "-") { strip.zoomOut(); return true; }
  switch (e.code) {
    case "Space": player.toggle(); return true;
    case "ArrowLeft": stepBy(-(e.shiftKey ? 1 : frameLen())); return true;
    case "ArrowRight": stepBy(e.shiftKey ? 1 : frameLen()); return true;
    case "ArrowUp": jumpPoint(-1); return true;
    case "ArrowDown": jumpPoint(1); return true;
    case "KeyQ": trimHere("start"); return true;
    case "KeyW": trimHere("end"); return true;
    case "KeyS": splitNow(); return true;
    case "Delete": case "Backspace": deleteNow(); return true;
    case "KeyA": addNow(); return true;
    case "Equal": case "NumpadAdd": strip.zoomIn(); return true;
    case "Minus": case "NumpadSubtract": strip.zoomOut(); return true;
  }
  return false;
}

/* the strip: sliding it scrubs, clicking selects, the handles trim */
let scrubPoint = -1;     // the point under the playhead while scrubbing: entering a new one selects it
strip.addEventListener("scrubstart", () => {
  if (player.playing) player.pause();        // touching the strip stops playback, like a video editor
  scrubPoint = player.indexAt(video.currentTime);
});
strip.addEventListener("scrub", (e) => {
  const time = e.detail.t, i = player.indexAt(time);
  seekSoon(time);
  if (i !== scrubPoint) { scrubPoint = i; if (i !== -1) select(i); }
  renderTools(time);
});
strip.addEventListener("select", (e) => { if (e.detail.index !== state.selected) select(e.detail.index); });
strip.addEventListener("zoom", () => renderTools());
// the overview bar shows which part of the video the strip shows
strip.addEventListener("view", (e) => {
  const duration = state.match ? state.match.info.duration : 0;
  if (!duration) return;
  const a = clamp(e.detail.start / duration, 0, 1), b = clamp(e.detail.end / duration, 0, 1);
  const box = $("viewBox");
  box.style.left = (a * 100) + "%";
  box.style.width = Math.max(0.4, (b - a) * 100) + "%";
  if (state.editing) renderTools();          // "start here" / "end here" only act on what is in view
});
let trimFrom = 0;        // where the playhead was before a handle was grabbed
strip.addEventListener("trimstart", () => {
  player.pause();
  trimFrom = video.currentTime;
});
strip.addEventListener("trim", (e) => seekSoon(e.detail.t));   // the video shows the frame at the handle
strip.addEventListener("trimend", (e) => {
  const { index, edge, ask, changed } = e.detail, p = state.segments[index];
  if (!changed || !p) { goTo(trimFrom); return; }
  const next = edge === "start" ? moveStart(state.edits, p, ask) : moveEnd(state.edits, p, ask, state.match.info.duration);
  if (!commit(next, "edit_move")) { goTo(trimFrom); return; }
  // park the playhead so ▶ shows the new cut right away: at a new start, or 2 s before a new end
  const q = state.segments[state.selected] || p;
  goTo(edge === "start" ? q.start : Math.max(q.start, q.end - 2));
});

/* hand-checked points as JSON: the ground truth for measuring the detector (tools/eval). The times as
 * marked (raw), not moved to keyframes: that is about saving video, not about where a rally is. */
$("labelsBtn").addEventListener("click", () => {
  const m = state.match;
  const data = {
    file: m.name, size: m.size, duration: m.info.duration,
    exported: new Date().toISOString(), detectorVersion: DETECTOR_VERSION, sensitivity: state.level,
    points: state.segments.map((s) => ({ start: +s.raw.start.toFixed(2), end: +s.raw.end.toFixed(2), ...(s.kind ? { kind: s.kind } : {}) })),
    edits: state.edits,
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  a.download = `labels-${m.name.replace(/\.[^.]+$/, "")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

/* ---------- clip of one point: cut, then share or save ---------- */
const clipDialog = $("clipDialog");
const clipState = { busy: false, file: null, url: "", ticket: 0, point: 0 };

async function openClip(i) {
  const s = state.segments[i];
  if (!s || clipState.busy) return;
  player.pause();
  const ticket = ++clipState.ticket;
  clipState.point = i + 1;
  $("clipTitle").textContent = t("clipTitle")(i + 1, clock(s.end - s.start));
  $("clipWorking").hidden = false;
  $("clipVideo").hidden = true;
  $("clipActions").hidden = true;
  $("clipError").hidden = true;
  $("clipMeta").textContent = "";
  if (!clipDialog.open) clipDialog.showModal();
  clipState.busy = true;
  try {
    const d = new Date(state.file.lastModified);
    const name = `ballboy-${pad(d.getMonth() + 1)}${pad(d.getDate())}-point${i + 1}.mp4`;
    const res = await makeClip(state.file, s.start, s.end, { vcodec: state.match.info.vcodec, name });
    if (ticket !== clipState.ticket || !clipDialog.open) return;   // closed while it was being made
    clipState.file = res.file;
    clipState.url = URL.createObjectURL(res.file);
    $("clipVideo").src = clipState.url;
    $("clipVideo").hidden = false;
    $("clipWorking").hidden = true;
    $("clipSave").href = clipState.url;
    $("clipSave").download = name;
    const shareable = canShareFile(res.file);
    $("clipShare").hidden = !shareable;
    $("clipMeta").textContent = [(res.file.size / 1e6).toFixed(1) + " MB", res.trimmed ? t("clipTrimmed") : "", shareable ? "" : t("noShare")].filter(Boolean).join(" · ");
    $("clipActions").hidden = false;
    track("clip_made");
  } catch (e) {
    console.warn("[ballboy] clip", e);
    track("clip_fail");
    if (ticket !== clipState.ticket) return;
    $("clipWorking").hidden = true;
    $("clipError").textContent = t("clipFail");
    $("clipError").hidden = false;
  } finally {
    clipState.busy = false;
  }
}

// sharing must start from a tap, so it is a second step after the clip is ready
$("clipShare").addEventListener("click", async () => {
  if (!clipState.file) return;
  try {
    await navigator.share({ files: [clipState.file], title: t("shareTitle")(clipState.point) });
    track("clip_shared", "share");
  } catch (e) {
    if (e.name !== "AbortError") toast(t("shareFail"));
  }
});
function closeClip() {
  clipState.ticket++;
  const v = $("clipVideo");
  v.pause();
  v.removeAttribute("src");
  v.load();
  if (clipState.url) URL.revokeObjectURL(clipState.url);
  clipState.url = "";
  clipState.file = null;
}
$("clipSave").addEventListener("click", () => track("clip_shared", "save"));
$("clipClose").addEventListener("click", () => clipDialog.close());
clipDialog.addEventListener("close", closeClip);
clipDialog.addEventListener("click", (e) => { if (e.target === clipDialog) clipDialog.close(); });   // tap outside
$("shareCurBtn").addEventListener("click", () => { if (state.segments.length) openClip(player.currentIndex()); });

/* ---------- the whole match, rallies only, as one video: build, then share or save ----------
 * stitch.js writes a new file out of pieces of the original (no ffmpeg), so it takes about a second
 * even for a 2 GB result. Its codes "format" | "fragmented" | "no-video" mean this file type can't
 * be saved as one file; sharing single points still works. */
const exportDialog = $("exportDialog");
const exportState = { busy: false, file: null, url: "", ticket: 0, seconds: 0, points: 0, error: "" };
const CANT_STITCH = ["format", "fragmented", "no-video"];

// all of the popup's text, so a language switch redraws it
function renderExport() {
  const x = exportState, size = x.file ? fileSize(x.file.size) : "";
  $("exportTitle").textContent = t("exportTitle")(clock(x.seconds));
  $("exportMeta").textContent = x.file ? [t("exportMeta")(size, x.points), canShareFile(x.file) ? "" : t("exportNoShare")].filter(Boolean).join(" · ") : "";
  $("exportNote").textContent = x.file ? t("exportNote")(size) : "";
  $("exportError").textContent = x.error ? t(x.error) : "";
}

async function openExport() {
  if (!state.segments.length || exportState.busy) return;
  player.pause();
  const ticket = ++exportState.ticket;
  const source = state.file;
  // the points as they are now (hand fixes and the sensitivity setting included), as asked: stitch.js
  // cuts them exactly as the app shows them, with the keyframe table the app already read
  const segments = state.segments.map((s) => ({ start: s.raw.start, end: s.raw.end }));
  const cuts = state.cuts && state.cuts.file === source ? state.cuts : undefined;
  Object.assign(exportState, { file: null, url: "", error: "", points: segments.length,
    seconds: state.segments.reduce((sum, s) => sum + s.end - s.start, 0) });
  $("exportWorking").hidden = false;
  $("exportVideo").hidden = true;
  $("exportNote").hidden = true;
  $("exportActions").hidden = true;
  $("exportError").hidden = true;
  renderExport();
  if (!exportDialog.open) exportDialog.showModal();
  exportState.busy = true;
  try {
    // imported, not linked at the top (usually already loaded for the keyframe table), so the rest of
    // the app keeps working if stitch.js is missing or broken
    const { stitchRallies } = await import("./stitch.js");
    const res = await stitchRallies(source, segments, { cuts });
    if (ticket !== exportState.ticket || !exportDialog.open) return;   // closed while it was being made
    const d = new Date(source.lastModified);
    const name = `ballboy-${pad(d.getMonth() + 1)}${pad(d.getDate())}-rallies.${res.ext}`;
    const file = new File([res.blob], name, { type: res.type });
    Object.assign(exportState, { file, url: URL.createObjectURL(file), seconds: res.duration, points: res.points.length });
    $("exportVideo").src = exportState.url;
    $("exportVideo").hidden = false;
    $("exportWorking").hidden = true;
    $("exportSave").href = exportState.url;
    $("exportSave").download = name;
    $("exportShare").hidden = !canShareFile(file);
    renderExport();
    $("exportNote").hidden = false;
    $("exportActions").hidden = false;
    track("export_made");
  } catch (e) {
    console.warn("[ballboy] export", e);
    const code = e && typeof e.code === "string" ? e.code : "error";   // StitchError codes; anything else is "error"
    track("export_fail", code);
    if (ticket !== exportState.ticket) return;
    exportState.error = CANT_STITCH.includes(code) ? "exportFormat" : "exportFail";
    renderExport();
    $("exportWorking").hidden = true;
    $("exportError").hidden = false;
  } finally {
    exportState.busy = false;
  }
}

// sharing must start from a tap, so it is a second step after the file is ready
$("exportShare").addEventListener("click", async () => {
  if (!exportState.file) return;
  try {
    await navigator.share({ files: [exportState.file], title: t("exportShareTitle") });
    track("export_shared", "share");
  } catch (e) {
    if (e.name !== "AbortError") toast(t("shareFail"));
  }
});
function closeExport() {
  exportState.ticket++;
  const v = $("exportVideo");
  v.pause();
  v.removeAttribute("src");
  v.load();
  if (exportState.url) URL.revokeObjectURL(exportState.url);
  exportState.url = "";
  exportState.file = null;
}
$("exportBtn").addEventListener("click", openExport);
$("exportSave").addEventListener("click", () => track("export_shared", "save"));
$("exportClose").addEventListener("click", () => exportDialog.close());
exportDialog.addEventListener("close", closeExport);
exportDialog.addEventListener("click", (e) => { if (e.target === exportDialog) exportDialog.close(); });   // tap outside

/* remember sensitivity, hand fixes and position for this video */
let lastSaved = 0;
function rememberPosition() {
  if (!state.key || !state.match) return;
  lastSaved = Date.now();
  saveView(state.key, { level: state.level, lastTime: video.currentTime, edits: state.edits });
}
player.addEventListener("time", () => { if (player.playing && Date.now() - lastSaved > 15000) rememberPosition(); });
window.addEventListener("pagehide", rememberPosition);

/* ---------- language ---------- */
function setLang(l) {
  document.documentElement.lang = l;
  try { localStorage.setItem("bb_lang", l); } catch (e) {}
  document.title = window.BB_PAGE.title[l];
  document.querySelectorAll("[data-set-lang]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.setLang === l)));
  renderEditToggle();
  if (state.match && !$("playerScreen").hidden) {
    $("matchTitle").textContent = t("matchTitle")(new Date(state.file.lastModified));
    renderList(); renderSummary(); renderSens(); renderTools();
    player.setSegments(state.segments);   // refreshes the time label and chip
  }
  if (exportDialog.open) renderExport();
}
document.querySelectorAll("[data-set-lang]").forEach((b) => b.addEventListener("click", () => setLang(b.dataset.setLang)));
setLang(lang());

// for testing on a computer: BBApp.open(file)
window.BBApp = { open: openFile, state, player, strip };
