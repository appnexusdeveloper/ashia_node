(function () {
  'use strict';
  var root = document.getElementById('rp-root'); if (!root) return;
  var TOKEN = root.dataset.token, CAN = root.dataset.write === '1', BASE = '/admin/road-pricing-api/', META = null, CUR = null, ROWS = [];
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(method, path, body) {
    var o = { method: method, headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' };
    if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(BASE + path, o).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.success === false) { var e = new Error(j.message || 'Request failed.'); e.errors = j.errors; throw e; } return j.data; }); });
  }
  function msg(t, bad) { var m = document.getElementById('rp-msg'); if (m) m.innerHTML = t ? '<div class="card" style="padding:8px 12px;margin-bottom:10px;border-left:4px solid ' + (bad ? '#c0392b' : '#1a7f37') + '">' + esc(t) + '</div>' : ''; }
  function shell() {
    root.innerHTML = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px" id="rp-tabs"></div><div id="rp-msg"></div><div id="rp-body"></div>';
    var tabs = document.getElementById('rp-tabs');
    Object.keys(META).forEach(function (k) { var b = document.createElement('button'); b.type = 'button'; b.className = 'btn' + (k === CUR ? ' btn-primary' : ''); b.textContent = META[k].title; b.onclick = function () { open(k); }; tabs.appendChild(b); });
    var a = document.createElement('button'); a.type = 'button'; a.className = 'btn' + (CUR === '__audit' ? ' btn-primary' : ''); a.textContent = 'Audit trail'; a.onclick = audit; tabs.appendChild(a);
    var sm = document.createElement('button'); sm.type = 'button'; sm.className = 'btn' + (CUR === '__sim' ? ' btn-primary' : ''); sm.textContent = 'Price simulator'; sm.onclick = sim; tabs.appendChild(sm);
    var mg = document.createElement('button'); mg.type = 'button'; mg.className = 'btn' + (CUR === '__margin' ? ' btn-primary' : ''); mg.textContent = 'Margin report'; mg.onclick = function () { margin('lane'); }; tabs.appendChild(mg);
    var pd = document.createElement('button'); pd.type = 'button'; pd.className = 'btn' + (CUR === '__pending' ? ' btn-primary' : ''); pd.textContent = 'Pending approvals'; pd.onclick = pending; tabs.appendChild(pd);
  }
  function cell(c, v) { if (v === null || v === undefined || v === '') return '<span style="color:#9aa8bd">—</span>'; if (c.kind === 'boolean') return v ? 'Yes' : 'No'; if (c.kind === 'json') return '<small>' + esc(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 60) + '</small>'; if (c.kind === 'date') return esc(String(v).slice(0, 10)); return esc(v); }
  function open(key) {
    CUR = key; shell(); var m = META[key], body = document.getElementById('rp-body'); body.innerHTML = '<div class="card"><div class="card-b">Loading…</div></div>';
    api('GET', key).then(function (rows) {
      ROWS = rows; var inactive = function (r) { return r.status === 'Inactive' || r.active === false || r.active === 0; };
      body.innerHTML = (CAN ? '<p><button class="btn btn-primary" id="rp-add" type="button">Add row</button></p>' : '<p class="muted">You can view but not change road pricing.</p>') +
        '<div class="card" style="overflow:auto"><table class="tbl" style="width:100%"><thead><tr>' + m.columns.map(function (c) { return '<th>' + esc(c.name.replace(/_/g, ' ')) + '</th>'; }).join('') + '<th></th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r, i) { return '<tr' + (inactive(r) ? ' style="opacity:.5"' : '') + '>' + m.columns.map(function (c) { return '<td>' + cell(c, r[c.name]) + '</td>'; }).join('') + '<td style="white-space:nowrap">' + (CAN ? '<button class="btn" data-e="' + i + '" type="button">Edit</button> ' + (m.deactivates && !inactive(r) ? '<button class="btn" data-d="' + i + '" type="button">Deactivate</button>' : '') : '') + ' <button class="btn" data-h="' + r.id + '" type="button">History</button></td></tr>'; }).join('') : '<tr><td colspan="' + (m.columns.length + 1) + '" style="padding:18px;text-align:center;color:#6b7a90">No rows yet.</td></tr>') + '</tbody></table></div>';
      var add = document.getElementById('rp-add'); if (add) add.onclick = function () { form(null); };
      [].forEach.call(body.querySelectorAll('[data-e]'), function (b) { b.onclick = function () { form(ROWS[b.dataset.e]); }; });
      [].forEach.call(body.querySelectorAll('[data-d]'), function (b) { b.onclick = function () { var r = ROWS[b.dataset.d], why = prompt('Reason for deactivating this row (at least 3 characters):'); if (!why) return; api('DELETE', key + '/' + r.id, { reason: why }).then(function () { msg('Deactivated.'); open(key); }).catch(function (e) { msg(e.message, 1); }); }; });
      [].forEach.call(body.querySelectorAll('[data-h]'), function (b) { b.onclick = function () { audit(key, b.dataset.h); }; });
    }).catch(function (e) { body.innerHTML = ''; msg(e.message, 1); });
  }
  function form(row) {
    var m = META[CUR], body = document.getElementById('rp-body'); msg('');
    var f = m.columns.map(function (c) {
      var v = row ? row[c.name] : ''; if (v === null || v === undefined) v = ''; if (c.kind === 'json' && v && typeof v !== 'string') v = JSON.stringify(v); if (c.kind === 'date') v = String(v).slice(0, 10);
      var inp = c.kind === 'boolean' ? '<select name="' + c.name + '"><option value="true"' + (v === true || v === 1 || v === '1' ? ' selected' : '') + '>Yes</option><option value="false"' + (v === false || v === 0 || v === '0' ? ' selected' : '') + '>No</option></select>'
        : '<input name="' + c.name + '" ' + (c.kind === 'number' ? 'type="number" step="any" min="0"' : c.kind === 'date' ? 'type="date"' : 'type="text"') + ' value="' + esc(v) + '">';
      return '<label style="display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:600">' + esc(c.name.replace(/_/g, ' ')) + (c.required ? ' *' : '') + inp + '<small data-err="' + c.name + '" style="color:#c0392b"></small></label>';
    }).join('');
    body.innerHTML = '<div class="card" style="padding:16px"><h3>' + (row ? 'Edit' : 'Add') + ' – ' + esc(m.title) + '</h3><div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px 14px">' + f + '</div>' +
      '<label style="display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:600;margin-top:12px;max-width:520px">Reason for this change *<input name="reason" type="text" placeholder="e.g. Q1 rate review"><small data-err="reason" style="color:#c0392b"></small></label>' +
      '<p style="margin-top:12px"><button class="btn btn-primary" id="rp-save" type="button">Save</button> <button class="btn" id="rp-cancel" type="button">Cancel</button></p></div>';
    document.getElementById('rp-cancel').onclick = function () { open(CUR); };
    document.getElementById('rp-save').onclick = function () {
      var data = {}; [].forEach.call(body.querySelectorAll('input[name],select[name]'), function (el) { data[el.name] = el.value; });
      if (row) { m.columns.forEach(function (c) { if (data[c.name] === '' && (row[c.name] === null || row[c.name] === undefined)) delete data[c.name]; }); }
      [].forEach.call(body.querySelectorAll('[data-err]'), function (s) { s.textContent = ''; });
      api(row ? 'PUT' : 'POST', CUR + (row ? '/' + row.id : ''), data).then(function (r) { open(CUR); msg(r && r.pending_approval ? 'Saved as a proposal: it takes effect only after an approver accepts it (see Pending approvals).' : 'Saved.'); }).catch(function (e) { msg(e.message, 1); Object.keys(e.errors || {}).forEach(function (k) { var s = body.querySelector('[data-err="' + k + '"]'); if (s) s.textContent = [].concat(e.errors[k]).join(' '); }); });
    };
  }
  function sim() {
    CUR = '__sim'; shell(); msg(''); var body = document.getElementById('rp-body');
    var F = [['origin_city', 'Pickup city', 'Noida'], ['origin_state', 'Pickup state', 'Uttar Pradesh'], ['dest_city', 'Delivery city', 'Chandigarh'], ['dest_state', 'Delivery state', 'Chandigarh'], ['weight_kg', 'Weight (kg)', '800'], ['packages', 'Packages', '40'], ['length_cm', 'Length (cm)', ''], ['width_cm', 'Width (cm)', ''], ['height_cm', 'Height (cm)', ''], ['volume_m3', 'Volume (m3)', '3.84'], ['cargo_category', 'Cargo category', 'General'], ['declared_value', 'Declared value', ''], ['pickup_at', 'Pickup date/time', ''], ['services', 'Facility codes (comma)', ''], ['customer_id', 'Customer id or code (contract rates)', '']];
    body.innerHTML = '<div class="card" style="padding:16px"><h3>Price simulator</h3><p class="muted">Uses the live tables; nothing is saved.</p><div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px 14px">' + F.map(function (f) { return '<label style="display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:600">' + f[1] + '<input name="' + f[0] + '" value="' + esc(f[2]) + '"></label>'; }).join('') + '</div><p style="margin-top:12px"><button class="btn btn-primary" id="rp-run" type="button">Calculate</button></p><div id="rp-out"></div></div>';
    document.getElementById('rp-run').onclick = function () {
      var d = {}; [].forEach.call(body.querySelectorAll('input[name]'), function (el) { if (el.value !== '') d[el.name] = el.value; });
      if (d.services) d.services = d.services.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      var out = document.getElementById('rp-out'); out.innerHTML = 'Calculating…';
      api('POST', 'simulate', d).then(function (r) {
        var h = r.price_on_request ? '<div class="card" style="padding:10px;margin-top:12px;border-left:4px solid #f5b800"><b>Price on request:</b> ' + esc(r.reason) + '</div>' : '';
        var rows = (r.lines || []).concat((r.taxes || []).map(function (t) { return { label: t.label || t.name || t.code, amount: t.amount, rule: t.rule || (t.rate ? t.rate + '%' : '') }; }));
        out.innerHTML = h + (rows.length ? '<table class="tbl" style="width:100%;margin-top:12px"><thead><tr><th>Line</th><th style="text-align:right">Amount (' + esc(r.currency || '') + ')</th><th>Rule behind it</th></tr></thead><tbody>' + rows.map(function (l) { return '<tr><td>' + esc(l.label) + (l.note ? '<br><small>' + esc(l.note) + '</small>' : '') + '</td><td style="text-align:right">' + esc(l.amount) + '</td><td><small>' + esc(l.rule || '') + '</small></td></tr>'; }).join('') + '</tbody></table><p style="margin-top:10px"><b>Total: ' + esc(r.total) + ' ' + esc(r.currency || '') + '</b>' + (r.valid_until ? ' · valid until ' + esc(String(r.valid_until).slice(0, 16).replace('T', ' ')) : '') + (r.customer ? ' · customer: ' + esc(r.customer) : '') + (r.route ? ' · ' + esc((r.route.distance_km || '') + ' km') : '') + (r.vehicle_class ? ' · vehicle: ' + esc(r.vehicle_class.name || r.vehicle_class.code || r.vehicle_class) : '') + '</p>' : '');
      }).catch(function (e) { out.innerHTML = '<div class="card" style="padding:10px;margin-top:12px;border-left:4px solid #c0392b">' + esc(e.message) + '</div>'; });
    };
  }
  function margin(by, from, to) {
    CUR = '__margin'; shell(); msg(''); var body = document.getElementById('rp-body');
    var qs = 'by=' + by + (from ? '&from=' + from : '') + (to ? '&to=' + to : '');
    api('GET', 'margin-report?' + qs).then(function (rows) {
      body.innerHTML = '<div class="card" style="padding:12px;margin-bottom:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:end"><label style="font-size:12px;font-weight:600">Group by<br><select id="mg-by"><option value="lane"' + (by === 'lane' ? ' selected' : '') + '>Lane</option><option value="transporter"' + (by === 'transporter' ? ' selected' : '') + '>Transporter</option></select></label><label style="font-size:12px;font-weight:600">From<br><input type="date" id="mg-f" value="' + esc(from || '') + '"></label><label style="font-size:12px;font-weight:600">To<br><input type="date" id="mg-t" value="' + esc(to || '') + '"></label><button class="btn btn-primary" id="mg-go" type="button">Apply</button></div>' +
        '<div class="card" style="overflow:auto"><table class="tbl" style="width:100%"><thead><tr><th>' + (by === 'lane' ? 'Lane' : 'Transporter') + '</th><th>Currency</th><th style="text-align:right">Offers</th><th style="text-align:right">Customer price</th><th style="text-align:right">Payout</th><th style="text-align:right">Margin</th><th style="text-align:right">Margin %</th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r) { return '<tr><td>' + esc(r.group) + '</td><td>' + esc(r.currency || '') + '</td><td style="text-align:right">' + r.offers + '</td><td style="text-align:right">' + r.revenue.toLocaleString() + '</td><td style="text-align:right">' + r.payout.toLocaleString() + '</td><td style="text-align:right">' + r.margin.toLocaleString() + '</td><td style="text-align:right">' + (r.margin_pct === null ? '—' : r.margin_pct + '%') + '</td></tr>'; }).join('') : '<tr><td colspan="7" style="padding:18px;text-align:center;color:#6b7a90">No priced offers in this period yet.</td></tr>') + '</tbody></table></div>';
      document.getElementById('mg-go').onclick = function () { margin(document.getElementById('mg-by').value, document.getElementById('mg-f').value, document.getElementById('mg-t').value); };
    }).catch(function (e) { msg(e.message, 1); });
  }
  function pending() {
    CUR = '__pending'; shell(); msg(''); var body = document.getElementById('rp-body');
    api('GET', 'pending').then(function (rows) {
      body.innerHTML = '<p class="muted">Rate-card changes made without the approve permission wait here and have no effect on prices until approved.</p><div class="card" style="overflow:auto"><table class="tbl" style="width:100%"><thead><tr><th>When</th><th>By</th><th>Kind</th><th>Row</th><th>Change</th><th>Reason</th><th></th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r, i) { var a = r.after, b = r.before; try { a = typeof a === 'string' ? JSON.parse(a) : a; b = typeof b === 'string' ? JSON.parse(b) : b; } catch (e) { /* raw */ }
          var diff = []; Object.keys(a || {}).forEach(function (k) { if (k === 'updated_at' || k === 'created_at' || k === 'id') return; if (r.action === 'proposed_new' || !b || String(b[k]) !== String(a[k])) diff.push(esc(k) + ': ' + (r.action === 'proposed_new' ? '' : esc(b ? b[k] : '') + ' → ') + esc(a[k])); });
          return '<tr><td>' + esc(String(r.created_at).replace('T', ' ').slice(0, 16)) + '</td><td>' + esc(r.user_name || '') + '</td><td>' + (r.action === 'proposed_new' ? 'New rate' : 'Edit') + '</td><td>' + esc(r.row_id) + '</td><td><small>' + diff.join('<br>') + '</small></td><td>' + esc(r.reason || '') + '</td><td style="white-space:nowrap"><button class="btn btn-primary" data-ap="' + r.id + '" type="button">Approve</button> <button class="btn" data-rj="' + r.id + '" type="button">Reject</button></td></tr>'; }).join('') : '<tr><td colspan="7" style="padding:18px;text-align:center;color:#6b7a90">Nothing is waiting for approval.</td></tr>') + '</tbody></table></div>';
      [].forEach.call(body.querySelectorAll('[data-ap],[data-rj]'), function (b) { b.onclick = function () { var ok = !!b.dataset.ap, why = prompt('Reason for ' + (ok ? 'approving' : 'rejecting') + ' (at least 3 characters):'); if (!why) return; api('POST', 'pending/' + (b.dataset.ap || b.dataset.rj) + '/decision', { decision: ok ? 'approve' : 'reject', reason: why }).then(function () { pending(); msg(ok ? 'Approved.' : 'Rejected.'); }).catch(function (e) { msg(e.message, 1); }); }; });
    }).catch(function (e) { msg(e.message, 1); });
  }
  function audit(key, rowId) {
    var t = typeof key === 'string' && key !== '__audit' ? key : null; CUR = '__audit'; shell(); var body = document.getElementById('rp-body');
    api('GET', 'audit?' + (t ? 'table=' + encodeURIComponent(t) + '&' : '') + (rowId ? 'row_id=' + encodeURIComponent(rowId) : '')).then(function (rows) {
      body.innerHTML = '<div class="card" style="overflow:auto"><table class="tbl" style="width:100%"><thead><tr><th>When</th><th>Who</th><th>Table</th><th>Row</th><th>Action</th><th>Reason</th><th>Before → after</th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r) { var b = r.before, a = r.after; try { b = typeof b === 'string' ? JSON.parse(b) : b; a = typeof a === 'string' ? JSON.parse(a) : a; } catch (e) { /* keep raw */ }
          var diff = []; if (a) Object.keys(a).forEach(function (k) { if (k === 'updated_at' || k === 'created_at') return; if (!b || String(b[k]) !== String(a[k])) diff.push(esc(k) + ': ' + esc(b ? b[k] : '') + ' → ' + esc(a[k])); });
          return '<tr><td>' + esc(String(r.created_at).replace('T', ' ').slice(0, 16)) + '</td><td>' + esc(r.user_name || '') + '</td><td>' + esc(r.table_name) + '</td><td>' + esc(r.row_id) + '</td><td>' + esc(r.action) + '</td><td>' + esc(r.reason || '') + '</td><td><small>' + (diff.join('<br>') || (b && !a ? 'Deactivated' : '')) + '</small></td></tr>'; }).join('') : '<tr><td colspan="7" style="padding:18px;text-align:center;color:#6b7a90">No changes recorded yet.</td></tr>') + '</tbody></table></div>';
    }).catch(function (e) { msg(e.message, 1); });
  }
  api('GET', 'meta').then(function (m) { META = m; open('vehicle-classes'); }).catch(function (e) { root.innerHTML = '<div class="card"><div class="card-b">' + esc(e.message) + '</div></div>'; });
})();
