/* BallBoy landing page: tracking, the interactive demo, the preview player and the signup form (the fake door).
 *
 * Since 12/8 every upload/start button links straight to the app (app/), so nothing opens the
 * signup popup and the upload:popup / upload:close events and signups stop. Sections 6 and 7
 * stay in case the door comes back (a button marked data-door opens it).
 *
 * Everything goes to one Google Sheet through the class Apps Script backend
 * (backend/Code.gs, used as-is: ?action=insert&table=<tab>&data=<json>).
 * That backend needs each tab to EXIST with this exact header row (row 1),
 * and every row must fill every column, so keep these in sync with the code below:
 *   visits       id lang time_stamp landingUrl referer utm device
 *   events       id time_stamp event detail
 *   submissions  id lang time_stamp name email question utm consent
 * (the same list is in sheet-setup.txt, with copy-paste header lines)
 *
 *   visits       one row per page load (a visitor = one browser, see "id")
 *   events       what visitors did: scroll depth, time on page, sections reached,
 *                demo plays, use-case tabs (who:review / coach / share), preview player use,
 *                button clicks, the upload popup (upload:popup / upload:close),
 *                form starts, language
 *   submissions  signups (name, email, optional question)
 *
 * Results: open results.html in the project folder (kept outside ballboy-site, so it isn't published).
 * Test visits: add ?utm_source=test to the link. Results leave those visitors out.
 */
(function () {
  "use strict";

  var CONFIG = {
    // Google Apps Script web app URL (ends in /exec). "" = print to the console only, save nothing.
    apiUrl: "https://script.google.com/macros/s/AKfycbwwZcv-pPJIH81q0npVdlVbjttsdtlKRVsQ2MbpMABcl6Os7aDM5CMFNRwOj8MSg0he/exec"
  };

  // EDIT: share of a match that is actual rallies. 0.21 = a 2-hour match becomes about 25 minutes.
  // Measure one real club match and put the number here (BALLBOY.md, section 1).
  var RALLY_SHARE = 0.21;

  var PAGE = window.BB_PAGE || {};
  var root = document.documentElement;
  var params = new URLSearchParams(location.search);

  var TEXT = {
    ko: {
      needName: "이름을 적어 주세요.",
      badEmail: "이메일 주소를 다시 확인해 주세요.",
      needConsent: "개인정보 수집·이용에 동의해 주세요.",
      sending: "등록하는 중…",
      failed: "저장하지 못했어요. 잠시 후 다시 시도해 주세요."
    },
    en: {
      needName: "Please enter your name.",
      badEmail: "Please check your email address.",
      needConsent: "Please agree to the personal data terms.",
      sending: "Registering…",
      failed: "Couldn't save that. Please try again in a moment."
    }
  };

  /* ---------- helpers ---------- */
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $all(sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); }
  function getStored(kind, key) { try { return window[kind].getItem(key); } catch (e) { return null; } }
  function setStored(kind, key, val) { try { window[kind].setItem(key, val); } catch (e) {} }
  function pad(n) { return n < 10 ? "0" + n : String(n); }
  function timestamp() {
    var d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " +
           pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }
  function lang() { return root.lang === "en" ? "en" : "ko"; }
  function t(key) { return TEXT[lang()][key] || ""; }
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  // Shows a message by key, so it can be re-translated when the language changes.
  function setMsg(el, key, kind) {
    if (!el) return;
    el.className = "form-msg" + (kind ? " " + kind : "");
    el.setAttribute("data-msg-key", key || "");
    el.textContent = key ? t(key) : "";
  }

  /* ---------- anonymous visitor id (one per browser, kept 180 days) ---------- */
  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function visitorId() {
    var id = readCookie("bb_vid") || getStored("localStorage", "bb_vid");
    if (!id || !/^v[a-z0-9]{6,}$/.test(id)) {
      // starts with "v" so Google Sheets never turns it into a number
      id = ("v" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 9);
    }
    document.cookie = "bb_vid=" + id + "; max-age=" + (60 * 60 * 24 * 180) + "; path=/; SameSite=Lax";
    setStored("localStorage", "bb_vid", id);
    return id;
  }
  var VID = visitorId();

  /* ---------- sending rows to the sheet ---------- */
  // Text starting with = + - @ would become a formula in the Sheet; a leading ' keeps it plain text.
  function plainText(row) {
    var out = {};
    Object.keys(row).forEach(function (k) {
      var v = row[k];
      out[k] = (typeof v === "string" && /^[=+\-@]/.test(v)) ? "'" + v : v;
    });
    return out;
  }
  function rowUrl(table, row) {
    return CONFIG.apiUrl + "?action=insert&table=" + encodeURIComponent(table) +
           "&data=" + encodeURIComponent(JSON.stringify(plainText(row)));
  }
  // Says clearly in the browser console (F12 → Console) when a row didn't reach the Sheet.
  var warned = {};
  function warnNotSaved(table) {
    if (warned[table]) return;
    warned[table] = true;
    console.warn("[ballboy] NOT saved to the \"" + table + "\" tab. Check the Google Sheet has a tab named exactly \"" +
                 table + "\" with the header row from sheet-setup.txt, and that CONFIG.apiUrl is the web app URL.");
  }
  // Sends a row and resolves true only when the backend confirms it was saved.
  // keepalive lets it finish even if the visitor leaves the page.
  function save(table, row) {
    console.log("[ballboy]", table, row);
    if (!CONFIG.apiUrl) return Promise.resolve(true);
    return fetch(rowUrl(table, row), { keepalive: true })
      .then(function (res) { return res.text(); })
      .then(function (body) { return body.indexOf('"success":true') !== -1; })
      .catch(function () { return false; })
      .then(function (ok) { if (!ok) warnNotSaved(table); return ok; });
  }

  // One events row per action; the same action+detail is only sent once per page load.
  var sentOnce = {};
  function track(event, detail) {
    detail = detail == null ? "" : String(detail);
    var key = event + ":" + detail;
    if (sentOnce[key]) return;
    sentOnce[key] = true;
    save("events", { id: VID, time_stamp: timestamp(), event: event, detail: detail });
  }

  /* ---------- 1. the visit ---------- */
  var utm = params.get("utm_source") || params.get("utm") || "";
  // Where the visitor came from; our own page (e.g. a reload) doesn't count.
  var referrer = document.referrer.indexOf(location.origin) === 0 ? "" : document.referrer;
  save("visits", {
    id: VID,
    lang: lang(),
    time_stamp: timestamp(),
    landingUrl: location.href,
    referer: referrer,
    utm: utm,
    device: /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ? "mobile" : "desktop"
  });

  /* ---------- 2. language toggle ---------- */
  var onLangChange = [];
  function applyLang(l) {
    root.lang = l;
    if (PAGE.title && PAGE.title[l]) document.title = PAGE.title[l];
    $all("[data-ph-ko]").forEach(function (el) { el.placeholder = el.getAttribute("data-ph-" + l) || ""; });
    $all("[data-set-lang]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.getAttribute("data-set-lang") === l));
    });
    $all("[data-msg-key]").forEach(function (el) {
      var key = el.getAttribute("data-msg-key");
      el.textContent = key ? t(key) : "";
    });
    onLangChange.forEach(function (fn) { fn(); });
  }
  $all("[data-set-lang]").forEach(function (b) {
    b.addEventListener("click", function () {
      var l = b.getAttribute("data-set-lang");
      applyLang(l);
      setStored("localStorage", "bb_lang", l);
      track("lang", l);
    });
  });

  /* ---------- 3. interactive demo: slider + "apply BallBoy" button ---------- */
  // [kind, length] pairs: r = rally, w = waiting. Decoration only; the times come from RALLY_SHARE.
  var MATCH = [["w", 6], ["r", 2], ["w", 7], ["r", 1.5], ["w", 8], ["r", 3], ["w", 6], ["r", 1],
               ["w", 9], ["r", 2.5], ["w", 7], ["r", 2], ["w", 8], ["r", 1.5], ["w", 6], ["r", 3],
               ["w", 7], ["r", 2], ["w", 9], ["r", 2.5], ["w", 6]];
  var demo = $("#demo");
  if (demo) {
    var bar = $("[data-demo-bar]", demo);
    var slider = $("[data-demo-slider]", demo);
    var timeEl = $("[data-demo-time]", demo);
    var isCut = false, touched = false, shownSeconds = 0, tween = 0;

    demo.style.setProperty("--share", RALLY_SHARE);
    MATCH.forEach(function (seg) {
      var s = document.createElement("span");
      s.className = seg[0];
      s.style.setProperty("--g", seg[1]);
      bar.appendChild(s);
    });

    var minutes = function () { return parseInt(slider.value, 10); };
    var targetSeconds = function () { return Math.round(minutes() * 60 * (isCut ? RALLY_SHARE : 1)); };
    function clock(sec) {
      var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
      return h + ":" + pad(m) + ":" + pad(s);
    }
    function duration(min, l) {
      var h = Math.floor(min / 60), m = min % 60;
      if (l === "en") return (h ? h + " h" : "") + (h && m ? " " : "") + (m ? m + " min" : "");
      return (h ? h + "시간" : "") + (h && m ? " " : "") + (m ? m + "분" : "");
    }
    function showTime(sec) { shownSeconds = sec; timeEl.textContent = clock(sec); }
    function renderLabels() {
      $("[data-demo-length]", demo).textContent = duration(minutes(), lang());
      var saved = minutes() - Math.round(minutes() * RALLY_SHARE);
      $("[data-demo-saved-ko]", demo).textContent = duration(saved, "ko");
      $("[data-demo-saved-en]", demo).textContent = duration(saved, "en");
    }
    // Counts the clock to the new time over about a second.
    function countTo(target) {
      var from = shownSeconds, start = null, id = ++tween;
      function step(now) {
        if (id !== tween) return;
        if (start === null) start = now;
        var p = Math.min(1, (now - start) / 1000);
        var eased = p < .5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        showTime(Math.round(from + (target - from) * eased));
        if (p < 1) requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
      setTimeout(function () { if (id === tween) showTime(target); }, 1100); // in case the tab is in the background
    }
    function setCut(cut) {
      isCut = cut;
      demo.classList.toggle("is-cut", cut);
      countTo(targetSeconds());
    }

    slider.addEventListener("input", function () {
      touched = true;
      tween++; // stop any running count
      renderLabels();
      showTime(targetSeconds());
      track("demo", "slider");
    });
    $("[data-demo-toggle]", demo).addEventListener("click", function () {
      touched = true;
      setCut(!isCut);
      track("demo", "toggle");
    });

    renderLabels();
    showTime(targetSeconds());
    onLangChange.push(renderLabels);
    // Play it once by itself, so even people who don't touch it see what BallBoy does.
    setTimeout(function () { if (!touched && !isCut) setCut(true); }, 1400);
  }

  /* ---------- 3b. "when BallBoy helps": use-case tabs ---------- */
  // Records which use case people open: events row "who" with detail review / coach / share.
  var who = $("[data-who]");
  if (who) {
    var whoTabs = $all("[data-who-tab]", who);
    var selectWho = function (key, moveFocus) {
      whoTabs.forEach(function (tab) {
        var on = tab.getAttribute("data-who-tab") === key;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
        if (on && moveFocus) tab.focus();
      });
      $all("[data-who-panel]", who).forEach(function (panel) {
        panel.hidden = panel.getAttribute("data-who-panel") !== key;
      });
    };
    whoTabs.forEach(function (tab, i) {
      tab.addEventListener("click", function () {
        selectWho(tab.getAttribute("data-who-tab"));
        track("who", tab.getAttribute("data-who-tab"));
      });
      // arrow keys move between tabs, as screen-reader users expect
      tab.addEventListener("keydown", function (e) {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        var next = whoTabs[(i + (e.key === "ArrowRight" ? 1 : whoTabs.length - 1)) % whoTabs.length];
        selectWho(next.getAttribute("data-who-tab"), true);
        track("who", next.getAttribute("data-who-tab"));
      });
    });
  }

  /* ---------- 4. service preview: a simulated BallBoy player ---------- */
  var previewOnScroll = null; // called from checkScroll(): starts the preview when it comes into view
  var player = $("#player");
  if (player) {
    var SPEED = 8; // simulated match seconds per real second (shown as "8×" on the player)
    // The sample match, in order. w = waiting, r = a real rally, n = not a rally (a practice hit or a
    // loud bounce). The number after r/n is how sure the "detector" is; the sensitivity slider sets the cut-off.
    var SAMPLE = [["w", 35], ["n", 6, .35], ["w", 20], ["r", 22, .92], ["w", 70], ["r", 9, .62], ["w", 55],
                  ["r", 31, .95], ["w", 95], ["r", 14, .81], ["w", 60], ["n", 5, .3], ["w", 25], ["r", 7, .58],
                  ["w", 50], ["r", 26, .9], ["w", 80], ["r", 18, .86], ["w", 100], ["r", 11, .7], ["w", 58],
                  ["r", 35, .97], ["w", 66], ["n", 4, .4], ["w", 30], ["r", 16, .78], ["w", 62], ["r", 8, .55],
                  ["w", 54], ["r", 24, .88], ["w", 40]];
    var CUTOFF = { 1: 0.75, 2: 0.5, 3: 0.25 }; // low / medium / high sensitivity
    var PTEXT = {
      ko: {
        point: "포인트", waiting: "대기 시간 · 공 줍는 중 🥱", done: "경기 끝 · ↺ 다시 보기",
        skipped: "⏭ 대기 {t} 건너뜀", maybe: "연습 타구?", shareLabel: "공유",
        share: "실제 서비스에서는 이 랠리만 잘라 바로 공유할 수 있어요 📤",
        sens: ["", "낮음", "보통", "높음"],
        hint: ["", "확실한 랠리만 · 짧은 랠리는 놓칠 수 있어요", "추천 설정", "연습 타구까지 잡힐 수 있어요"]
      },
      en: {
        point: "Point", waiting: "Waiting · fetching balls 🥱", done: "End of match · ↺ replay",
        skipped: "⏭ Skipped {t} of waiting", maybe: "Practice hit?", shareLabel: "Share",
        share: "In the real app you can clip just this rally and share it 📤",
        sens: ["", "Low", "Medium", "High"],
        hint: ["", "Only clear rallies · may miss short ones", "Recommended", "May pick up practice hits too"]
      }
    };
    var pt = function (key) { return PTEXT[lang()][key]; };
    var mmss = function (sec) {
      sec = Math.max(0, Math.round(sec));
      var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
      return (h ? h + ":" + pad(m) : m) + ":" + pad(s);
    };

    var candidates = [], matchLength = 0;
    SAMPLE.forEach(function (s) {
      if (s[0] !== "w") candidates.push({ start: matchLength, end: matchLength + s[1], dur: s[1], conf: s[2], noise: s[0] === "n" });
      matchLength += s[1];
    });

    var screenEl = $(".screen", player), chip = $("[data-p-chip]", player), skipEl = $("[data-p-skip]", player);
    var trackEl = $(".track", player), playhead = $(".playhead", player), timeEl = $("[data-p-time]", player);
    var listEl = $("[data-p-list]", player), modeInput = $("[data-p-mode]", player), sensInput = $("[data-p-sens]", player);
    var playBtn = $("[data-p-play]", player), bigPlay = $("[data-p-bigplay]", player), toastEl = $("[data-p-toast]");
    var ballEl = $("#pv-ball"), shadowEl = $("#pv-shadow"), playerA = $("#pv-a"), playerB = $("#pv-b");

    var points = [], rallyLength = 0, activeIndex = -2;
    var sim = 0, playing = false, ended = false, ralliesOnly = modeInput.checked;
    var lastTs = 0, autoStarted = false, autoPaused = false, userPaused = false, skipTimer = 0, toastTimer = 0;

    var pointAt = function (t) {
      for (var k = 0; k < points.length; k++) if (t >= points[k].start && t < points[k].end) return k;
      return -1;
    };
    var nextFrom = function (t) {
      for (var k = 0; k < points.length; k++) if (points[k].start >= t - 0.001) return k;
      return -1;
    };
    // Where the playhead is: on the full match, or on the rallies-only version.
    var progress = function () {
      if (!ralliesOnly) return { at: sim, of: matchLength };
      var i = pointAt(sim);
      if (i !== -1) return { at: points[i].before + (sim - points[i].start), of: rallyLength };
      var n = nextFrom(sim);
      return { at: n === -1 ? rallyLength : points[n].before, of: rallyLength };
    };

    var layoutTimeline = function () {
      points.forEach(function (p) {
        var left = ralliesOnly ? p.before / rallyLength : p.start / matchLength;
        var width = ralliesOnly ? p.dur / rallyLength : p.dur / matchLength;
        p.seg.style.left = (left * 100) + "%";
        p.seg.style.width = (width * 100) + "%";
      });
    };

    var buildPoints = function () {
      var cutoff = CUTOFF[sensInput.value];
      points = candidates.filter(function (c) { return c.conf >= cutoff; });
      rallyLength = 0;
      points.forEach(function (p) { p.before = rallyLength; rallyLength += p.dur; });
      listEl.innerHTML = "";
      trackEl.innerHTML = "";
      points.forEach(function (p, i) {
        var li = document.createElement("li");
        var go = document.createElement("button");
        go.type = "button";
        go.className = "point-btn";
        var name = document.createElement("span");
        name.className = "pname";
        name.textContent = pt("point") + " " + (i + 1);
        if (p.noise) {
          var maybe = document.createElement("span");
          maybe.className = "maybe";
          maybe.textContent = pt("maybe");
          name.appendChild(maybe);
        }
        var len = document.createElement("small");
        len.textContent = mmss(p.dur);
        go.appendChild(name);
        go.appendChild(len);
        go.addEventListener("click", function () { jumpTo(i); if (!playing) play(); track("preview", "point"); });
        var share = document.createElement("button");
        share.type = "button";
        share.className = "share-btn";
        share.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 12.5V3M6.5 6.5L10 3l3.5 3.5M4.5 11v5h11v-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        share.setAttribute("aria-label", pt("shareLabel") + " " + (i + 1));
        share.addEventListener("click", function () { showToast(pt("share")); track("preview", "share"); });
        li.appendChild(go);
        li.appendChild(share);
        listEl.appendChild(li);
        p.li = li;
        var seg = document.createElement("span");
        seg.className = "seg" + (p.noise ? " noise" : "");
        trackEl.appendChild(seg);
        p.seg = seg;
      });
      $("[data-p-count]", player).textContent = points.length;
      $("[data-p-sens-label]", player).textContent = pt("sens")[sensInput.value];
      $("[data-p-hint]", player).textContent = pt("hint")[sensInput.value];
      activeIndex = -2;
      layoutTimeline();
    };

    /* drawing the court: two players and a ball */
    var COURT_A = 34, COURT_B = 286;
    var frac = function (x) { return x - Math.floor(x); };
    var laneY = function (n, seed) { return 52 + 76 * frac(Math.sin((n + 1) * 12.9898 + seed * 78.233) * 43758.5453); };
    var setXY = function (el, x, y) { el.setAttribute("cx", x.toFixed(1)); el.setAttribute("cy", y.toFixed(1)); };
    var drawRally = function (now, i) {
      var SHOT = 0.65; // real seconds per shot
      var k = Math.floor(now / SHOT), p = now / SHOT - k;
      var y0 = laneY(k, i), y1 = laneY(k + 1, i), yPrev = laneY(k - 1, i);
      var fromA = k % 2 === 0;
      var x0 = fromA ? COURT_A + 6 : COURT_B - 6, x1 = fromA ? COURT_B - 6 : COURT_A + 6;
      var h = Math.sin(Math.PI * p);
      var bx = x0 + (x1 - x0) * p, by = y0 + (y1 - y0) * p;
      setXY(ballEl, bx, by - 9 * h);
      ballEl.setAttribute("r", (2.4 + 1.4 * h).toFixed(2));
      setXY(shadowEl, bx, by + 2);
      ballEl.style.opacity = 1;
      shadowEl.style.opacity = 0.3;
      var receiverY = yPrev + (y1 - yPrev) * (1 - Math.pow(1 - p, 2));
      setXY(playerA, COURT_A - 4, fromA ? y0 : receiverY);
      setXY(playerB, COURT_B + 4, fromA ? receiverY : y0);
    };
    var drawWaiting = function (now) {
      ballEl.style.opacity = 0;
      shadowEl.style.opacity = 0;
      setXY(playerA, 26 + 50 * (0.5 + 0.5 * Math.sin(now * 0.7)), 90 + 52 * Math.sin(now * 0.45));
      setXY(playerB, 294 - 50 * (0.5 + 0.5 * Math.sin(now * 0.6 + 1)), 90 + 52 * Math.sin(now * 0.4 + 2));
    };

    var keepVisible = function (li) { // scrolls the point list only, never the page
      var lr = listEl.getBoundingClientRect(), r = li.getBoundingClientRect();
      if (r.top < lr.top) listEl.scrollTop -= lr.top - r.top + 4;
      else if (r.bottom > lr.bottom) listEl.scrollTop += r.bottom - lr.bottom + 4;
    };

    var render = function (ts) {
      var now = (ts || performance.now()) / 1000;
      var i = pointAt(sim);
      screenEl.classList.toggle("is-waiting", i === -1);
      if (ended) { chip.className = "screen-chip"; chip.textContent = pt("done"); }
      else if (i !== -1) { chip.className = "screen-chip rally"; chip.textContent = pt("point") + " " + (i + 1) + "/" + points.length + " · " + mmss(sim - points[i].start); }
      else { chip.className = "screen-chip"; chip.textContent = pt("waiting"); }
      if (i !== activeIndex) {
        points.forEach(function (p, k) {
          p.li.classList.toggle("active", k === i);
          p.seg.classList.toggle("active", k === i);
        });
        if (i !== -1) keepVisible(points[i].li);
        activeIndex = i;
      }
      if (i !== -1) drawRally(now, i); else drawWaiting(now);
      var pr = progress();
      playhead.style.left = (pr.of ? pr.at / pr.of * 100 : 0) + "%";
      timeEl.textContent = mmss(pr.at) + " / " + mmss(pr.of);
      bigPlay.textContent = ended ? "↺" : "▶";
    };

    var flashSkip = function (sec) {
      if (sec < 1) return;
      skipEl.textContent = pt("skipped").replace("{t}", mmss(sec));
      skipEl.classList.add("show");
      clearTimeout(skipTimer);
      skipTimer = setTimeout(function () { skipEl.classList.remove("show"); }, 1100);
    };
    var showToast = function (text) {
      if (!toastEl) return;
      toastEl.textContent = text;
      toastEl.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 2800);
    };

    var setPlaying = function (on) {
      playing = on;
      player.classList.toggle("is-playing", on);
      playBtn.textContent = on ? "⏸" : "▶";
    };
    var finish = function () {
      sim = ralliesOnly && points.length ? points[points.length - 1].end : matchLength;
      ended = true;
      setPlaying(false);
      render();
    };
    var advance = function (dt) {
      sim += dt * SPEED;
      if (ralliesOnly && pointAt(sim) === -1) { // jump over the waiting
        var n = nextFrom(sim);
        if (n === -1) { finish(); return; }
        flashSkip(points[n].start - (n > 0 ? points[n - 1].end : 0));
        sim = points[n].start;
      }
      if (sim >= matchLength) finish();
    };
    var loop = function (ts) {
      if (!playing) return;
      var dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0;
      lastTs = ts;
      advance(dt);
      if (playing) { render(ts); requestAnimationFrame(loop); }
    };
    var play = function () {
      if (playing) return;
      if (ended) { sim = 0; ended = false; }
      setPlaying(true);
      lastTs = 0;
      requestAnimationFrame(loop);
    };
    var pause = function () { setPlaying(false); render(); };
    var jumpTo = function (i) {
      if (i < 0 || i >= points.length) return;
      sim = points[i].start;
      ended = false;
      render();
    };

    var togglePlay = function () {
      userPaused = playing;
      if (playing) pause(); else play();
      track("preview", "play"); // someone pressed play or pause
    };
    playBtn.addEventListener("click", togglePlay);
    bigPlay.addEventListener("click", togglePlay);
    $("[data-p-next]", player).addEventListener("click", function () {
      var cur = pointAt(sim), n = cur !== -1 ? cur + 1 : nextFrom(sim);
      if (n !== -1 && n < points.length) jumpTo(n);
      track("preview", "next");
    });
    $("[data-p-prev]", player).addEventListener("click", function () {
      var cur = pointAt(sim);
      if (cur !== -1 && sim - points[cur].start > 3) jumpTo(cur); // restart this point
      else {
        var n = cur !== -1 ? cur : nextFrom(sim);
        jumpTo(Math.max(0, (n === -1 ? points.length : n) - 1));
      }
      track("preview", "prev");
    });
    $("[data-p-timeline]", player).addEventListener("click", function (e) {
      var r = trackEl.getBoundingClientRect();
      var f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      if (ralliesOnly) {
        var target = f * rallyLength;
        for (var k = 0; k < points.length; k++) {
          if (target < points[k].before + points[k].dur || k === points.length - 1) {
            sim = points[k].start + Math.min(points[k].dur - 0.01, Math.max(0, target - points[k].before));
            break;
          }
        }
      } else {
        sim = f * matchLength;
      }
      ended = false;
      render();
      track("preview", "seek");
    });
    modeInput.addEventListener("change", function () {
      ralliesOnly = modeInput.checked;
      layoutTimeline();
      if (ralliesOnly && !ended && pointAt(sim) === -1) {
        var n = nextFrom(sim);
        if (n !== -1) sim = points[n].start;
      }
      render();
      track("preview", ralliesOnly ? "rallies_on" : "rallies_off");
    });
    sensInput.addEventListener("input", function () {
      buildPoints();
      render();
      track("preview", "sensitivity");
    });

    // Starts by itself the first time it scrolls into view; pauses while off screen.
    previewOnScroll = function () {
      var r = player.getBoundingClientRect(), vh = window.innerHeight;
      var inView = r.top < vh * 0.75 && r.bottom > vh * 0.25;
      if (inView && !autoStarted) { autoStarted = true; play(); }
      else if (inView && autoPaused && !userPaused) { autoPaused = false; play(); }
      else if (!inView && playing) { autoPaused = true; pause(); }
    };

    buildPoints();
    render();
    onLangChange.push(function () { buildPoints(); render(); });
  }

  applyLang(lang());

  /* ---------- 5. scrolling: depth, sections reached, fade-ins, phone register button ---------- */
  var sections = $all("main section[id]");
  var reveals = $all(".reveal");
  var floatCta = $(".float-cta");
  var heroButtons = $(".hero-ctas"), signup = $("#signup");
  function checkScroll() {
    var doc = document.documentElement, vh = window.innerHeight;
    var seen = (window.scrollY + vh) / doc.scrollHeight * 100;
    [25, 50, 75, 100].forEach(function (mark) {
      if (seen >= (mark === 100 ? 98 : mark)) track("scroll", mark);
    });
    // A section counts as reached once its top passes the middle of the screen,
    // even if a fast flick skipped right over it.
    sections.forEach(function (s) {
      if (s.getBoundingClientRect().top < vh / 2) track("section", s.id);
    });
    reveals.forEach(function (el) {
      if (!el.classList.contains("in") && el.getBoundingClientRect().top < vh * 0.92) el.classList.add("in");
    });
    if (previewOnScroll) previewOnScroll();
    // Shows once the hero's own register button has scrolled away, and hides again near the form.
    if (floatCta && heroButtons && signup) {
      var show = heroButtons.getBoundingClientRect().bottom < 60 && signup.getBoundingClientRect().top > vh * 0.6;
      floatCta.classList.toggle("show", show);
    }
  }
  var ticking = false;
  window.addEventListener("scroll", function () {
    if (ticking) return;
    ticking = true;
    setTimeout(function () { ticking = false; checkScroll(); }, 120);
  }, { passive: true });
  window.addEventListener("resize", checkScroll);
  window.addEventListener("load", checkScroll);
  checkScroll();

  // Counts only seconds while the tab is actually visible.
  var activeSeconds = 0;
  setInterval(function () {
    if (document.visibilityState !== "visible") return;
    activeSeconds += 1;
    if ([15, 30, 60, 120].indexOf(activeSeconds) !== -1) track("time", activeSeconds);
  }, 1000);

  $all("[data-cta]").forEach(function (el) {
    el.addEventListener("click", function () { track("cta", el.getAttribute("data-cta")); });
  });

  /* ---------- 6. the upload popup (the door) ---------- */
  // Every upload/start button (marked data-door) opens a popup that asks people to register
  // (name, email) before uploading. Submitting saves the row and shows the reveal.
  // Events: upload:popup (opened it), upload:close (closed it without sending).
  var uploadDialog = $("#upload");
  var uploadSent = false;
  var closeUpload = function () {};
  if (uploadDialog) {
    var openUpload = function () {
      uploadSent = false;
      track("upload", "popup");
      if (typeof uploadDialog.showModal === "function") uploadDialog.showModal(); else uploadDialog.setAttribute("open", "");
    };
    closeUpload = function () {
      if (typeof uploadDialog.close === "function") uploadDialog.close(); else uploadDialog.removeAttribute("open");
    };
    $all("[data-door]").forEach(function (btn) {
      btn.addEventListener("click", function (e) { e.preventDefault(); openUpload(); });
    });
    $("[data-upload-close]", uploadDialog).addEventListener("click", closeUpload);
    // clicking the dark area around the popup closes it too
    uploadDialog.addEventListener("click", function (e) {
      var r = uploadDialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeUpload();
    });
    // closed without sending (×, outside click or Esc)
    uploadDialog.addEventListener("close", function () { if (!uploadSent) track("upload", "close"); });
  }

  /* ---------- 7. the form inside the upload popup ---------- */
  var form = $("#signup-form");
  var dialog = $("#thanks");

  if (form) {
    var nameInput = $("#name"), emailInput = $("#email"), questionInput = $("#question");
    var consent = $("input[name=consent]", form), trap = $("input[name=website]", form);
    var msg = $(".form-msg", form), btn = $("button[type=submit]", form);

    function markValid() {
      nameInput.classList.toggle("ok", nameInput.value.trim().length > 0);
      emailInput.classList.toggle("ok", EMAIL_RE.test(emailInput.value.trim()));
    }
    form.addEventListener("focusin", function () { track("form_start"); });
    form.addEventListener("input", function () {
      markValid();
      if (msg.classList.contains("error")) setMsg(msg, "", "");
    });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (trap.value) return; // hidden spam-trap field: only bots fill it in

      var name = nameInput.value.trim();
      var email = emailInput.value.trim();
      if (!name) { setMsg(msg, "needName", "error"); nameInput.focus(); return; }
      if (!EMAIL_RE.test(email)) { setMsg(msg, "badEmail", "error"); emailInput.focus(); return; }
      if (!consent.checked) { setMsg(msg, "needConsent", "error"); return; }

      btn.disabled = true;
      setMsg(msg, "sending", "");
      save("submissions", {
        id: VID, lang: lang(), time_stamp: timestamp(),
        name: name, email: email, question: questionInput.value.trim(),
        utm: utm, consent: "Y"
      }).then(function (ok) {
        btn.disabled = false;
        if (!ok) { setMsg(msg, "failed", "error"); return; }
        setMsg(msg, "", "");
        form.reset();
        markValid();
        uploadSent = true;
        closeUpload();
        openThanks(email);
      });
    });
  }

  /* ---------- 8. thank-you popup (the reveal) with a little burst of tennis balls ---------- */
  function openThanks(email) {
    if (!dialog) return;
    $all("[data-email]", dialog).forEach(function (el) { el.textContent = email; });
    var burst = $(".ball-burst", dialog);
    burst.innerHTML = "";
    for (var i = 0; i < 14; i++) {
      var ball = document.createElement("span");
      ball.textContent = "🎾";
      ball.style.left = (4 + Math.random() * 88) + "%";
      ball.style.animationDelay = (Math.random() * 0.45).toFixed(2) + "s";
      burst.appendChild(ball);
    }
    if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
  }
  function closeThanks() {
    if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open");
  }
  if (dialog) {
    $all("[data-close]", dialog).forEach(function (b) { b.addEventListener("click", closeThanks); });
    // clicking the dark area around the popup closes it too
    dialog.addEventListener("click", function (e) {
      var r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeThanks();
    });
  }
})();
