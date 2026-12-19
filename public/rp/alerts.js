(function () {
  'use strict';
  var root = document.getElementById('as-root'); if (!root) return; var TOKEN = root.dataset.token, CAN = root.dataset.write === '1', B = '/admin/smart-alert-api/';
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(m, p, body) { var o = { method: m, headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' }; if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); } return fetch(B + p, o).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.success === false) { var e = new Error(j.message || 'Request failed.'); e.errors = j.errors; throw e; } return j.data; }); }); }
  var SA = [['radius_km', 'Alert radius (km): usual choices 30, 50, 70, 100', 'number'], ['quote_hours', 'Quotation deadline (hours)', 'number'], ['live_fresh_minutes', 'Live location counts as fresh for (minutes)', 'number'], ['allow_base_fallback', 'Alert by base location when no live location', 'bool'], ['offer_valid_hours', 'Customer offer valid for (hours)', 'number'], ['payment_policy', 'Payment policy', 'select', ['FULL', 'ADVANCE', 'PER_BOOKING']], ['advance_pct', 'Advance payment (%)', 'number'], ['override_threshold_pct', 'Price override needing a second approver above (%)', 'number'], ['min_margin_pct', 'Minimum margin (%): an offer below it is flagged as below cost', 'number']];   // volumetric weight now has one source: Road Pricing Setup, Settings, density_factor
  var GF = [['ACCURACY_M', 'Ignore pings less accurate than (metres)'], ['CONFIRM_PINGS', 'Pings in a row to confirm an enter / leave'], ['GPS_LOST_MIN', 'GPS lost after (minutes without a ping)'], ['STOP_MIN', 'Stopped too long after (minutes)'], ['STOP_RADIUS_M', 'Stop radius (metres)'], ['CORRIDOR_KM', 'Route corridor width (km)'], ['TRACK_AFTER_DELIVERY_MIN', 'Keep tracking after delivery (minutes)']];
  function field(f, v, lim) {
    var l = '<label style="display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:600">' + esc(f[1]);
    if (f[2] === 'bool') return l + '<select name="' + f[0] + '"><option value="true"' + (v ? ' selected' : '') + '>Yes</option><option value="false"' + (!v ? ' selected' : '') + '>No</option></select></label>';
    if (f[2] === 'select') return l + '<select name="' + f[0] + '">' + f[3].map(function (o) { return '<option' + (o === v ? ' selected' : '') + '>' + o + '</option>'; }).join('') + '</select></label>';
    return l + '<input name="' + f[0] + '" type="number" step="any" value="' + esc(v) + '"' + (lim ? ' min="' + lim[0] + '" max="' + lim[1] + '"' : '') + '>' + (lim ? '<small style="font-weight:400;color:#6b7a90">' + lim[0] + ' – ' + lim[1] + '</small>' : '') + '<small data-err="' + f[0] + '" style="color:#c0392b"></small></label>';
  }
  function save(card, path) {
    var d = {}; [].forEach.call(card.querySelectorAll('[name]'), function (e) { d[e.name] = e.value; }); [].forEach.call(card.querySelectorAll('[data-err]'), function (s) { s.textContent = ''; });
    var m = card.querySelector('[data-msg]'); m.style.color = '#55657f'; m.textContent = 'Saving…';
    api('PUT', path, d).then(function () { m.style.color = '#1a7f37'; m.textContent = 'Saved.'; }).catch(function (e) { m.style.color = '#c0392b'; m.textContent = e.message; Object.keys(e.errors || {}).forEach(function (k) { var s = card.querySelector('[data-err="' + k + '"]'); if (s) s.textContent = [].concat(e.errors[k]).join(' '); }); });
  }
  Promise.all([api('GET', 'settings'), api('GET', 'geofence-settings')]).then(function (r) {
    var s = r[0], g = r[1], lim = g.limits || {};
    function card(t, inner, path) { return '<div class="card" style="padding:16px;margin-bottom:14px" data-path="' + path + '"><h3>' + t + '</h3><div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px 16px">' + inner + '</div>' + (CAN ? '<p style="margin-top:12px"><button class="btn btn-primary" type="button" data-save>Save</button> <span data-msg></span></p>' : '<p class="muted">View only.</p>') + '</div>'; }
    root.innerHTML = card('Smart alert, offers and pricing', SA.map(function (f) { return field(f, s[f[0]]); }).join(''), 'settings') + card('Geofence and trip tracking thresholds', GF.map(function (f) { return field([f[0], f[1], 'number'], g[f[0]], lim[f[0]]); }).join(''), 'geofence-settings');
    [].forEach.call(root.querySelectorAll('[data-save]'), function (b) { b.onclick = function () { var c = b.closest('[data-path]'); save(c, c.dataset.path); }; });
  }).catch(function (e) { root.innerHTML = '<div class="card"><div class="card-b">' + esc(e.message) + '</div></div>'; });
})();
