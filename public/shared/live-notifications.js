/* Live top-bar bell: re-fetches the bell every POLL ms (and when the tab becomes visible again) and updates the badge and list in place,
   so new notifications show up without a page refresh. A small toast announces items that were not in the list before. */
(function () {
  var POLL = 20000, url = '/admin/notifications/bell', seen = null, busy = false, TOASTS = 'ashia-live-toasts';
  function $(s, c) { return (c || document).querySelector(s); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function sigs(root) { var o = {}; Array.prototype.forEach.call(root.querySelectorAll('[data-sig]'), function (a) { o[a.getAttribute('data-sig')] = a; }); return o; }
  function toast(a) {
    var box = document.getElementById(TOASTS);
    if (!box) { box = document.createElement('div'); box.id = TOASTS; box.style.cssText = 'position:fixed;top:84px;right:18px;z-index:9998;display:flex;flex-direction:column;gap:8px;max-width:340px'; document.body.appendChild(box); }
    var t = document.createElement('a'); t.href = a.getAttribute('href');
    t.style.cssText = 'display:block;background:#fff;border-left:4px solid #F5B800;border-radius:10px;box-shadow:0 10px 30px rgba(18,59,120,.25);padding:10px 14px;color:#202B3C;text-decoration:none';
    t.innerHTML = '<b style="font-size:13px">🔔 ' + esc(a.getAttribute('data-title')) + '</b><small style="display:block;color:#5b6b85">' + esc(a.getAttribute('data-sub')) + '</small>';
    box.appendChild(t); setTimeout(function () { t.remove(); }, 8000);
  }
  function tick() {
    var cur = document.getElementById('bell-dd'); if (!cur || busy || document.hidden) return; busy = true;
    fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/html' } }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); }).then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html'), next = doc.getElementById('bell-dd'); if (!next) return;
      var nm = doc.getElementById('bell-menu'), cm = document.getElementById('bell-menu'), btn = $('[data-dd]', cur);
      var now = sigs(next), fresh = [];
      if (seen) Object.keys(now).forEach(function (k) { if (!seen[k]) fresh.push(now[k]); });
      var old = $('.badge-dot', btn), nb = $('.badge-dot', next);
      if (nb) { if (old) old.textContent = nb.textContent; else btn.appendChild(document.importNode(nb, true)); } else if (old) old.remove();
      if (cm && nm) cm.innerHTML = nm.innerHTML;   // keep the button (and its click handler) and the open/closed state
      var keys = {}; Object.keys(now).forEach(function (k) { keys[k] = 1; }); seen = keys;
      fresh.slice(0, 3).forEach(toast);
    }).catch(function () {}).then(function () { busy = false; });
  }
  if (!document.getElementById('bell-dd')) return;
  seen = sigs(document);   // baseline = what the page was rendered with: no toast for existing items
  var timer = setInterval(tick, POLL);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
  window.addEventListener('focus', tick);
  window.addEventListener('beforeunload', function () { clearInterval(timer); });
})();
