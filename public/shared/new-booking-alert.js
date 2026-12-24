/* New customer booking alarm: polls the admin feed, rings a bell and pops a dialog listing the newest bookings first. */
(function () {
  var KEY = 'ashia_last_booking_id', QKEY = 'ashia_last_quote_id', TKEY = 'ashia_last_tq_id', POLL = 15000, url = '/admin/notifications/new-bookings';
  var ctx = null, muted = false;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function ago(iso) { var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000); if (!isFinite(s)) return ''; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago'; if (s < 86400) return Math.floor(s / 3600) + ' h ago'; return Math.floor(s / 86400) + ' d ago'; }
  function unlock() { try { ctx = ctx || new (window.AudioContext || window.webkitAudioContext)(); if (ctx.state === 'suspended') ctx.resume(); } catch (e) {} }
  ['click', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, unlock, { once: true, passive: true }); });
  function ring() {
    if (muted) return; unlock(); if (!ctx || ctx.state !== 'running') return;
    [0, .35, .7, 1.05].forEach(function (t, i) {
      var o = ctx.createOscillator(), g = ctx.createGain(), at = ctx.currentTime + t;
      o.type = 'sine'; o.frequency.value = i % 2 ? 988 : 1318;
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.35, at + .02); g.gain.exponentialRampToValueAtTime(0.0001, at + .3);
      o.connect(g); g.connect(ctx.destination); o.start(at); o.stop(at + .32);
    });
  }
  function close() { var m = document.getElementById('nb-modal'); if (m) m.remove(); }
  function show(items, fresh) {
    close();
    var m = document.createElement('div'); m.id = 'nb-modal';
    m.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(18,59,120,.45);display:grid;place-items:center;padding:16px';
    m.innerHTML = '<div role="alertdialog" aria-label="New requests" style="background:#fff;border-radius:16px;width:min(520px,100%);max-height:80vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.3)">' +
      '<div style="padding:16px 20px;background:#123B78;color:#fff;border-radius:16px 16px 0 0;display:flex;justify-content:space-between;align-items:center"><b style="font-size:16px">🔔 ' + fresh + ' new ' + (items.every(function (b) { return b.kind === 'Booking' || b.kind === 'Quote request'; }) ? 'request' : 'update') + (fresh > 1 ? 's' : '') + ' received</b><button type="button" id="nb-x" aria-label="Close" style="background:none;border:0;color:#fff;font-size:22px;cursor:pointer">&times;</button></div>' +
      '<div>' + items.map(function (b) { return '<a href="' + esc(b.url) + '" style="display:block;padding:12px 20px;border-bottom:1px solid #edf2fa;color:#202B3C;text-decoration:none"><div style="display:flex;justify-content:space-between"><b>' + esc(b.kind || 'Booking') + ' ' + esc(b.number || ('#' + b.id)) + ' · ' + esc(b.customer) + '</b><small style="color:#8a9bb8">' + esc(ago(b.created_at)) + '</small></div><small style="color:#5b6b85">' + esc(b.service || '') + (b.route ? ' · ' + esc(b.route) : '') + '</small></a>'; }).join('') + '</div>' +
      '<div style="padding:12px 20px;display:flex;gap:10px;justify-content:flex-end"><button type="button" id="nb-close" style="padding:8px 16px;border:1px solid #d5dfef;background:#fff;border-radius:8px;cursor:pointer">Dismiss</button><a href="/admin/bookings/all-bookings" style="padding:8px 16px;background:#1765C0;color:#fff;border-radius:8px;text-decoration:none">View all bookings</a></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m) close(); });
    document.getElementById('nb-x').onclick = close; document.getElementById('nb-close').onclick = close;
  }
  function tick() {
    fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      var lb = localStorage.getItem(KEY), lq = localStorage.getItem(QKEY), lt = localStorage.getItem(TKEY);
      if (lb === null || lq === null) { localStorage.setItem(KEY, String(d.max_id)); localStorage.setItem(QKEY, String(d.quote_max_id || 0)); localStorage.setItem(TKEY, String(d.tq_max_id || 0)); return; } // first visit: baseline, no alarm
      if (lt === null) lt = String(d.tq_max_id || 0);   // browsers that predate transporter-quotation alerts: baseline silently
      var fresh = d.items.filter(function (b) { return b.id > Number(lb); }).map(function (b) { b.kind = 'Booking'; return b; })
        .concat((d.quotes || []).filter(function (q) { return q.id > Number(lq); }))
        .concat((d.tquotes || []).filter(function (q) { return q.id > Number(lt); }));
      localStorage.setItem(KEY, String(d.max_id)); localStorage.setItem(QKEY, String(d.quote_max_id || 0)); localStorage.setItem(TKEY, String(d.tq_max_id || 0));
      if (!fresh.length) return;
      fresh.sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); }); // newest first
      ring(); show(fresh, fresh.length);
    }).catch(function () {});
  }
  if (!document.querySelector('.topbar')) return;
  tick(); setInterval(tick, POLL);
  window.addEventListener('storage', function (e) { if (e.key === KEY || e.key === TKEY) close(); }); // another tab handled it
})();
