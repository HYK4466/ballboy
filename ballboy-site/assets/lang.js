/* Picks the page language before anything is drawn, so the wrong language never flashes.
   Order: ?lang=ko|en in the link → the visitor's last choice → the browser's language. */
(function () {
  var lang = new URLSearchParams(location.search).get("lang");
  var saved = null;
  try { saved = localStorage.getItem("bb_lang"); } catch (e) {}
  if (lang !== "ko" && lang !== "en") {
    lang = (saved === "ko" || saved === "en") ? saved
         : (/^ko\b/i.test(navigator.language || "") ? "ko" : "en");
  }
  document.documentElement.lang = lang;
  document.documentElement.classList.add("js"); // lets the CSS hide things that JavaScript will reveal
  var page = window.BB_PAGE;
  if (page && page.title && page.title[lang]) document.title = page.title[lang];
})();
