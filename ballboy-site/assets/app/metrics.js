/* BallBoy app usage numbers: OFF. The app records nothing and sends nothing anywhere: no visits,
 * events or runs, no Apps Script, no Sheet. API_URL is "", so save() never reaches its fetch, the
 * only way this file could talk to a server.
 *
 * app.js still calls track() and saveRun(), and this file still builds a visits row when it loads;
 * they only build the row. On a computer's local server or with ?dev in the address the row is
 * printed in the console, as before. For everyone else nothing happens: no console output, and no
 * visitor id is read or written.
 *
 * To turn sending back on, put the class Apps Script web app URL (CONFIG.apiUrl in ../ballboy.js)
 * in API_URL. Rows then go to backend/Code.gs as ?action=insert&table=<tab>&data=<json>, and the
 * Sheet needs each tab with this exact header row (copy-paste lines are in sheet-setup.txt):
 *   visits  id lang time_stamp landingUrl referer utm device      one row per page load, like the landing page
 *   events  id time_stamp event detail                            what the visitor did (list below)
 *   runs    id time_stamp device browser video_minutes rally_minutes rallies_found sensitivity
 *           process_seconds status error                          one row per analysis
 * "id" is the landing page's visitor id (one per browser), so the app's rows would join its visits.
 *
 * Events (the same event+detail is made once per page load):
 *   app_open                         the app page loaded
 *   file_picked     new | saved      a video was picked (saved = analysed before on this device)
 *   analysis_done                    rallies found and shown
 *   analysis_fail   <code>           engine | probe | no-audio | read | cancelled
 *   play                             pressed play on the result
 *   point_jump      list | prev | next
 *   sensitivity     1 | 2 | 3
 *   mode            original         turned "rallies only" off
 *   edit_open, edit_add, edit_remove, edit_move, edit_split   (edit mode: opened, and each kind of change)
 *   clip_made, clip_fail
 *   clip_shared     share | save
 *   export_made                      the rallies-only video of the whole match is ready
 *   export_fail     <code>           format | fragmented | no-video | read | error
 *   export_shared   share | save */

// "" = send nothing (now). Sending again: the class Apps Script web app URL, CONFIG.apiUrl in ../ballboy.js.
const API_URL = "";

const params = new URLSearchParams(location.search);
const LOCAL = location.hostname === "" || /^(localhost$|127\.|10\.|192\.168\.|\[::1\]$)/.test(location.hostname);
export const SENDING = !!API_URL && !LOCAL && !params.has("dev");
const PRINTING = LOCAL || params.has("dev");   // rows in the console: only for the developer

/* ---------- small helpers (same rules as ../ballboy.js) ---------- */
const pad = (n) => String(n).padStart(2, "0");
function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function getStored(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function setStored(key, val) { try { localStorage.setItem(key, val); } catch (e) {} }

/* anonymous visitor id: the landing page's cookie, so one person is one id on both pages */
function visitorId() {
  const m = document.cookie.match(/(?:^|; )bb_vid=([^;]*)/);
  let id = (m && decodeURIComponent(m[1])) || getStored("bb_vid");
  if (!id || !/^v[a-z0-9]{6,}$/.test(id)) {
    // starts with "v" so Google Sheets never turns it into a number
    id = ("v" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 9);
  }
  document.cookie = `bb_vid=${id}; max-age=${60 * 60 * 24 * 180}; path=/; SameSite=Lax`;
  setStored("bb_vid", id);
  return id;
}
const VID = SENDING || PRINTING ? visitorId() : "";   // no rows going anywhere: no id kept either

/* ---------- which phone and browser (for "does it work on this phone?") ---------- */
const UA = navigator.userAgent;
function browserName() {
  if (/KAKAOTALK/i.test(UA)) return "kakaotalk";      // in-app browsers first: they also say Chrome or Safari
  if (/Instagram/i.test(UA)) return "instagram";
  if (/NAVER\(/i.test(UA)) return "naver";
  if (/FBAN|FBAV/.test(UA)) return "facebook";
  if (/SamsungBrowser/.test(UA)) return "samsung";
  if (/Whale/.test(UA)) return "whale";
  if (/EdgA?\/|EdgiOS/.test(UA)) return "edge";
  if (/Firefox|FxiOS/.test(UA)) return "firefox";
  if (/CriOS|Chrome/.test(UA)) return "chrome";
  if (/Safari/.test(UA)) return "safari";
  return "other";
}
function deviceFromUA() {
  if (/iPhone|iPod/.test(UA)) return "iphone";
  if (/iPad/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1)) return "ipad";
  if (/Android/.test(UA)) return /SM-[A-Z]\d|SAMSUNG|SamsungBrowser/.test(UA) ? "galaxy" : "android";
  if (/Macintosh/.test(UA)) return "mac";
  if (/Windows/.test(UA)) return "windows";
  return "other";
}
// Chrome on Android hides the model in its name; it gives it when asked. Only "galaxy" is kept, not the model.
let device = deviceFromUA();
if (device === "android" && navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
  navigator.userAgentData.getHighEntropyValues(["model"])
    .then((d) => { if (/^SM-/i.test(d.model || "")) device = "galaxy"; })
    .catch(() => {});
}

/* ---------- sending rows to the sheet ---------- */
// Text starting with = + - @ would become a formula in the Sheet; a leading ' keeps it plain text.
function plainText(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : v;
  return out;
}
const warned = {};
function save(table, row) {
  if (PRINTING) console.log("[ballboy]", table, row);
  if (!SENDING) return Promise.resolve(true);
  const url = `${API_URL}?action=insert&table=${encodeURIComponent(table)}&data=${encodeURIComponent(JSON.stringify(plainText(row)))}`;
  // keepalive lets it finish even if the visitor leaves the page
  return fetch(url, { keepalive: true })
    .then((res) => res.text())
    .then((body) => body.includes('"success":true'))
    .catch(() => false)
    .then((ok) => {
      if (!ok && !warned[table]) {
        warned[table] = true;
        console.warn(`[ballboy] NOT saved to the "${table}" tab. Check the Google Sheet has a tab named exactly "${table}" with the header row from sheet-setup.txt.`);
      }
      return ok;
    });
}

/** One events row per action; the same action+detail is only sent once per page load. */
const sentOnce = {};
export function track(event, detail = "") {
  detail = String(detail);
  const key = event + ":" + detail;
  if (sentOnce[key]) return;
  sentOnce[key] = true;
  save("events", { id: VID, time_stamp: timestamp(), event, detail });
}

const tenth = (x) => (typeof x === "number" && isFinite(x) ? Math.round(x * 10) / 10 : "");
/** One runs row per analysis. Seconds in, minutes out; anything unknown (a failed run) is left empty.
 * @param {{videoSeconds?: number, rallySeconds?: number, rallies?: number, sensitivity?: number,
 *          processSeconds: number, status: "ok"|"error"|"cancelled"|"left", error?: string}} r */
export function saveRun(r) {
  return save("runs", {
    id: VID, time_stamp: timestamp(), device, browser: browserName(),
    video_minutes: tenth(r.videoSeconds / 60),
    rally_minutes: tenth(r.rallySeconds / 60),
    rallies_found: r.rallies == null ? "" : r.rallies,
    sensitivity: r.sensitivity == null ? "" : r.sensitivity,
    process_seconds: Math.round(r.processSeconds),
    status: r.status,
    error: r.error || "",
  });
}

/* ---------- the visit: one row per page load, so app-only visitors are counted too ---------- */
save("visits", {
  id: VID,
  lang: document.documentElement.lang === "en" ? "en" : "ko",
  time_stamp: timestamp(),
  landingUrl: location.href,
  referer: document.referrer.indexOf(location.origin) === 0 ? "" : document.referrer,   // our own page doesn't count
  utm: params.get("utm_source") || params.get("utm") || "",
  device: /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(UA) ? "mobile" : "desktop",
});
