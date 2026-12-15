/* Shipments Management client for /admin/shipments-api. One script drives the four menu screens + create/edit/detail pages. */
(function () {
  'use strict';
  var root = document.getElementById('sh-root'); if (!root) return;
  var SLUG = root.dataset.slug, MODE = root.dataset.mode, SID = root.dataset.id, BASE = root.dataset.base, TOKEN = root.dataset.token, CAN_WRITE = root.dataset.write === '1', ROLE = root.dataset.role;
  var APPROVER = ['super_admin', 'operations_manager'].indexOf(ROLE) >= 0;
  var REF = null, LIST = '/admin/shipments/all-shipments', DETAIL = '/admin/shipments/shipment-details/';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var d10 = function (v) { return v ? String(v).slice(0, 10) : '—'; };
  var dt = function (v) { if (!v) return '—'; var s = String(v); if (/(Z|[+-]\d\d:?\d\d)$/i.test(s)) { var x = new Date(s); if (!isNaN(x.getTime())) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes()); } } return s.replace('T', ' ').slice(0, 16); };
  var PILL = { Delivered: 'green', Returned: 'grey', 'In Transit': 'blue', Dispatched: 'blue', 'Arrived at Hub': 'blue', 'Out for Delivery': 'blue', 'Picked Up': 'blue', Cancelled: 'red', Failed: 'red', 'Delivery Attempted': 'amber', 'On Hold': 'amber', 'Return Initiated': 'amber', 'Pending Pickup': 'amber', Pending: 'amber', Delayed: 'red', Draft: 'grey', Created: 'blue', Confirmed: 'blue', 'Pending Cancellation': 'amber', Open: 'amber', Resolved: 'green', Closed: 'grey' };
  var pill = function (s) { return '<span class="sh-pill ' + (PILL[s] || '') + '">' + esc(s || '—') + '</span>'; };
  var cur = function () { return new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16); };

  function toast(msg, bad) { var t = $('#sh-toast'), n = document.createElement('div'); n.textContent = msg; n.style.background = bad ? '#b42318' : '#14753a'; t.appendChild(n); setTimeout(function () { n.remove(); }, 4500); }
  function api(method, path, body, isForm) {
    var o = { method: method, headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' };
    if (body) { if (isForm) o.body = body; else { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); } }
    return fetch(BASE + path, o).then(function (r) {
      return r.json().catch(function () { return { success: false, message: 'Unexpected response (' + r.status + ').' }; }).then(function (j) {
        if (!r.ok || !j.success) { var e = new Error(j.message || 'Request failed (' + r.status + ').'); e.errors = j.errors; e.status = r.status; throw e; }
        return j.data;
      });
    });
  }
  var qs = function (o) { var p = new URLSearchParams(); Object.keys(o).forEach(function (k) { if (o[k] !== '' && o[k] != null) p.set(k, o[k]); }); return p.toString(); };
  var fail = function (e) { toast(e.message || 'Something went wrong.', true); };

  /* ---------- form helpers ---------- */
  function opts(list, sel, blank) { return (blank === false ? '' : '<option value="">' + esc(blank || 'Select…') + '</option>') + list.map(function (o) { var v = typeof o === 'object' ? o.v : o, l = typeof o === 'object' ? o.l : o; return '<option value="' + esc(v) + '"' + (String(v) === String(sel == null ? '' : sel) ? ' selected' : '') + '>' + esc(l) + '</option>'; }).join(''); }
  function field(f, vals) {
    var v = vals[f.n] == null ? '' : vals[f.n], c = f.full ? ' class="full"' : '', inner;
    if (f.t === 'checkbox') return '<label class="chk" data-f="' + f.n + '"><input type="checkbox" name="' + f.n + '"' + (v === true || v === 1 || v === '1' || v === 'true' ? ' checked' : '') + '> ' + esc(f.l) + '</label>';
    if (f.t === 'select') inner = '<select name="' + f.n + '"' + (f.id ? ' id="' + f.id + '"' : '') + '>' + opts(f.o || [], v) + '</select>';
    else if (f.t === 'textarea') inner = '<textarea name="' + f.n + '">' + esc(v) + '</textarea>';
    else if (f.t === 'file') inner = '<input type="file" name="' + f.n + '" accept=".pdf,.jpg,.jpeg,.png">';
    else inner = '<input name="' + f.n + '" type="' + (f.t || 'text') + '" value="' + esc(f.t === 'date' ? d10(v) === '—' ? '' : d10(v) : v) + '"' + (f.step ? ' step="' + f.step + '"' : '') + (f.min != null ? ' min="' + f.min + '"' : '') + '>';
    return '<label' + c + ' data-f="' + f.n + '">' + esc(f.l) + (f.req ? ' *' : '') + inner + '<span class="err"></span></label>';
  }
  var fields = function (fs, vals) { return '<div class="sh-f">' + fs.map(function (f) { return field(f, vals || {}); }).join('') + '</div>'; };
  // datetime-local inputs carry no timezone; send an absolute ISO timestamp so the server never reads local time as UTC
  function dtVal(el) { if (el.type === 'datetime-local' && el.value) { var d = new Date(el.value); return isNaN(d) ? el.value : d.toISOString(); } return el.value; }
  function collect(form) {
    var o = {}; Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || el.type === 'file') return; var v = el.type === 'checkbox' ? el.checked : el.type === 'datetime-local' ? dtVal(el) : (typeof el.value === 'string' ? el.value.trim() : el.value), p = el.name.split('.'), t = o;
      for (var i = 0; i < p.length - 1; i++) t = t[p[i]] = t[p[i]] || {}; t[p[p.length - 1]] = v;
    }); return o;
  }
  function showErrors(form, e) {
    Array.prototype.forEach.call(form.querySelectorAll('label.bad'), function (l) { l.classList.remove('bad'); l.querySelector('.err').textContent = ''; });
    var first; Object.keys(e.errors || {}).forEach(function (k) { var l = form.querySelector('[data-f="' + k + '"]'); if (l) { l.classList.add('bad'); l.querySelector('.err').textContent = e.errors[k]; first = first || l; } });
    if (first && first.scrollIntoView) first.scrollIntoView({ block: 'center' }); fail(e);
  }
  function modal(title, body, onSubmit, okLabel, wide) {
    var m = document.createElement('div'); m.className = 'sh-modal';
    m.innerHTML = '<form class="sh-box" novalidate' + (wide ? ' style="max-width:980px"' : '') + '><h2>' + esc(title) + '</h2>' + body + '<div class="sh-btns" style="justify-content:flex-end;margin-top:16px"><button type="button" class="btn" data-x>Cancel</button><button class="btn btn-primary" type="submit">' + esc(okLabel || 'Save') + '</button></div></form>';
    document.body.appendChild(m); var f = $('form', m), btn = $('button[type=submit]', f);
    $('[data-x]', m).onclick = function () { m.remove(); };
    f.onsubmit = function (ev) { ev.preventDefault(); btn.disabled = true; btn.textContent = 'Saving…'; Promise.resolve(onSubmit(f, m)).then(function (done) { if (done !== false) m.remove(); }).catch(function (e) { showErrors(f, e); }).then(function () { btn.disabled = false; btn.textContent = okLabel || 'Save'; }); };
    return m;
  }
  function formData(form, extra) { var fd = new FormData(); Array.prototype.forEach.call(form.elements, function (el) { if (!el.name) return; if (el.type === 'file') { if (el.files[0]) fd.append('file', el.files[0]); } else if (el.type === 'checkbox') { if (el.checked) fd.append(el.name, 'true'); } else if (el.value !== '') fd.append(el.name, dtVal(el)); }); Object.keys(extra || {}).forEach(function (k) { fd.append(k, extra[k]); }); return fd; }
  function pager(d, go) { return '<div class="sh-pg"><span>' + d.total + ' record' + (d.total === 1 ? '' : 's') + ' · page ' + d.page + ' of ' + d.pages + '</span><button class="btn" data-pg="' + (d.page - 1) + '"' + (d.page <= 1 ? ' disabled' : '') + '>Previous</button><button class="btn" data-pg="' + (d.page + 1) + '"' + (d.page >= d.pages ? ' disabled' : '') + '>Next</button></div>'; }
  function bindPager(el, go) { Array.prototype.forEach.call(el.querySelectorAll('[data-pg]'), function (b) { b.onclick = function () { go(Number(b.dataset.pg)); }; }); }
  function ref() { return REF ? Promise.resolve(REF) : api('GET', '/reference').then(function (r) { REF = r; return r; }); }
  var kv = function (pairs) { return '<dl class="sh-kv">' + pairs.map(function (p) { return '<dt>' + esc(p[0]) + '</dt><dd>' + (p[2] ? p[1] : esc(p[1] == null || p[1] === '' ? '—' : p[1])) + '</dd>'; }).join('') + '</dl>'; };
  var act = function (label, attrs, primary) { return '<button class="btn' + (primary ? ' btn-primary' : '') + '" ' + attrs + '>' + esc(label) + '</button>'; };
  var docLink = function (id, name, inline) { return '<a href="' + BASE + '/documents/' + id + '/file' + (inline ? '?inline=1' : '') + '" target="_blank" rel="noopener">' + esc(name) + '</a>'; };

  /* ---------- shared action modals (used by list, detail, cancelled-failed) ---------- */
  var A = {};
  A.status = function (s, done) {
    var allowed = (s.next_statuses || []).filter(function (x) { return ['Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delayed'].indexOf(x) >= 0; });
    if (!allowed.length) return toast('No manual status change is available for a ' + s.status + ' shipment. Use the dedicated actions.', true);
    var m = modal('Update status — ' + s.number, fields([{ n: 'status', l: 'New status', t: 'select', o: allowed, req: 1 }, { n: 'status_at', l: 'Update date & time', t: 'datetime-local' }, { n: 'location', l: 'Current location' }, { n: 'latitude', l: 'Latitude (optional, e.g. port / border post)', t: 'number', step: 'any' }, { n: 'longitude', l: 'Longitude (optional)', t: 'number', step: 'any' }, { n: 'warehouse_id', l: 'Hub / warehouse', t: 'select', o: ((REF && REF.warehouses) || []).map(function (w) { return { v: w.id, l: w.name }; }) }, { n: 'confirmed_by', l: 'Pickup confirmed by', hint: 1 }, { n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }, { n: 'doc_type', l: 'Document type', t: 'select', o: ['Evidence', 'Other Supporting Document'] }, { n: 'file', l: 'Photograph / evidence (PDF, JPG, PNG)', t: 'file' }], { status_at: cur() }), function (f) {
      return api('PATCH', '/' + s.id + '/status', formData(f), true).then(function (r) { toast('Status updated to ' + r.status + '.'); done(); });
    }, 'Update status');
    var sel = $('[name=status]', m), cb = $('[data-f=confirmed_by]', m), wh = $('[data-f=warehouse_id]', m), tg = function () { cb.style.display = sel.value === 'Picked Up' ? '' : 'none'; wh.style.display = sel.value === 'Arrived at Hub' ? '' : 'none'; if (sel.value !== 'Arrived at Hub') $('select', wh).value = ''; }; sel.onchange = tg; tg();
  };
  A.sim = function (s, done) {
    api('GET', '/tracking-settings').then(function (cfg) {
      var m = modal('Simulate driver position (QA) — ' + s.number, fields([{ n: 'latitude', l: 'Latitude', t: 'number', step: 'any', req: 1 }, { n: 'longitude', l: 'Longitude', t: 'number', step: 'any', req: 1 }, { n: 'recorded_at', l: 'Device time (past time = stale)', t: 'datetime-local' }, { n: 'speed', l: 'Speed (km/h)', t: 'number', step: 'any' }, { n: 'live_seconds', l: 'Live cutoff (seconds) — setting for all shipments', t: 'number', hint: 1 }], { recorded_at: cur(), live_seconds: cfg.live_seconds }), function (f) {
        var d = collect(f), live = d.live_seconds; delete d.live_seconds;
        var save = String(live) !== String(cfg.live_seconds) ? api('PUT', '/tracking-settings', { live_seconds: live }) : Promise.resolve();
        return save.then(function () { return api('POST', '/' + s.id + '/simulate-position', d); }).then(function (r) { toast('Position sent: ' + r.freshness.toUpperCase() + ' (' + r.age_seconds + 's old, cutoff ' + r.live_seconds + 's).'); done(); });
      }, 'Send position');
    }).catch(fail);
  };
  A.assign = function (s, done) {
    ref().then(function (r) {
      var tr = s.transporter_id, body = fields([{ n: 'transporter_id', l: 'Transporter (active, KYC approved)', t: 'select', o: r.transporters.map(function (x) { return { v: x.id, l: x.name }; }), id: 'as-tr' }, { n: 'vehicle_id', l: 'Vehicle (verified, available)', t: 'select', o: [], id: 'as-v' }, { n: 'driver_id', l: 'Driver (verified, available)', t: 'select', o: [], id: 'as-d' }], { transporter_id: tr });
      var m = modal('Assign — ' + s.number, body, function (f) {
        var v = collect(f), jobs = [], cb = function (k, p, key) { if (v[key] && String(v[key]) !== String(s[key])) jobs.push([k, p, key]); };
        cb('t', 'assign-transporter', 'transporter_id'); cb('v', 'assign-vehicle', 'vehicle_id'); cb('d', 'assign-driver', 'driver_id');
        if (!jobs.length) throw Object.assign(new Error('Choose a transporter, vehicle or driver to assign.'), { errors: {} });
        return jobs.reduce(function (p, j) { var b = {}; b[j[2]] = v[j[2]]; return p.then(function () { return api('POST', '/' + s.id + '/' + j[1], b); }); }, Promise.resolve()).then(function () { toast('Assignment saved.'); REF = null; done(); });
      }, 'Save assignment');
      var fill = function () { var t = $('#as-tr', m).value; $('#as-v', m).innerHTML = opts(r.vehicles.concat(s.vehicle_id ? [{ id: s.vehicle_id, plate: s.vehicle_number, transporter_id: null }] : []).filter(function (x, i, a) { return (!t || !x.transporter_id || String(x.transporter_id) === t) && a.findIndex(function (y) { return y.id === x.id; }) === i; }).map(function (x) { return { v: x.id, l: x.plate + (x.type ? ' · ' + x.type : '') }; }), s.vehicle_id); $('#as-d', m).innerHTML = opts(r.drivers.concat(s.driver_id ? [{ id: s.driver_id, name: s.driver_name, transporter_id: null }] : []).filter(function (x, i, a) { return (!t || !x.transporter_id || String(x.transporter_id) === t) && a.findIndex(function (y) { return y.id === x.id; }) === i; }).map(function (x) { return { v: x.id, l: x.name }; }), s.driver_id); };
      $('#as-tr', m).onchange = fill; fill();
    }).catch(fail);
  };
  var REASONS = function (k) { return REF[k]; };
  A.cancel = function (s, done) { ref().then(function () { modal('Cancel shipment — ' + s.number, fields([{ n: 'reason', l: 'Cancellation reason', t: 'select', o: REASONS('cancelReasons'), req: 1, full: 1 }, { n: 'notes', l: 'Details', t: 'textarea', full: 1 }, { n: 'doc_type', l: 'Document type', t: 'select', o: ['Cancellation Document'] }, { n: 'file', l: 'Supporting document', t: 'file' }]), function (f) { return api('POST', '/' + s.id + '/cancel', formData(f), true).then(function (r) { toast(r.pending ? 'Cancellation request submitted for approval.' : 'Shipment cancelled.'); done(); }); }, 'Confirm cancellation'); }); };
  A.failure = function (s, done) { ref().then(function () { modal('Report failure — ' + s.number, fields([{ n: 'reason', l: 'Failure reason', t: 'select', o: REASONS('failReasons'), req: 1 }, { n: 'location', l: 'Location' }, { n: 'notes', l: 'Details', t: 'textarea', full: 1 }, { n: 'file', l: 'Evidence', t: 'file' }]), function (f) { return api('POST', '/' + s.id + '/failure', formData(f), true).then(function () { toast('Failure recorded.'); done(); }); }, 'Record failure'); }); };
  A.attempt = function (s, done) { ref().then(function () { modal('Record delivery attempt — ' + s.number, fields([{ n: 'reason', l: 'Why was delivery not completed?', t: 'select', o: REASONS('failReasons'), req: 1 }, { n: 'reschedule_date', l: 'Reschedule to', t: 'date' }, { n: 'location', l: 'Location' }, { n: 'notes', l: 'Notes', t: 'textarea', full: 1 }, { n: 'file', l: 'Evidence', t: 'file' }]), function (f) { return api('POST', '/' + s.id + '/delivery-attempt', formData(f), true).then(function (r) { toast('Attempt ' + r.attempt_no + ' recorded.' + (r.suggest_failure ? ' Three attempts reached — consider reporting a failure.' : '')); done(); }); }, 'Record attempt'); }); };
  A.deliver = function (s, done) { modal('Confirm delivery — ' + s.number, fields([{ n: 'receiver_name', l: 'Receiver name', req: 1 }, { n: 'receiver_phone', l: 'Receiver phone' }, { n: 'receiver_id_no', l: 'Receiver ID number' }, { n: 'delivered_at', l: 'Delivered at', t: 'datetime-local' }, { n: 'notes', l: 'Notes', t: 'textarea', full: 1 }, { n: 'file', l: 'Proof of delivery (signed note / photo)', t: 'file' }], { delivered_at: cur() }), function (f) { return api('POST', '/' + s.id + '/deliver', formData(f), true).then(function () { toast('Shipment delivered. Proof of delivery saved.'); done(); }); }, 'Mark delivered'); };
  A.ret = function (s, done) { modal('Return to sender — ' + s.number, fields([{ n: 'reason', l: 'Reason', req: 1, full: 1 }, { n: 'return_address', l: 'Return address (defaults to shipper)', full: 1 }]), function (f) { return api('POST', '/' + s.id + '/return', collect(f)).then(function () { toast('Return initiated.'); done(); }); }, 'Initiate return'); };
  A.retDone = function (s, done) { modal('Confirm return received — ' + s.number, fields([{ n: 'location', l: 'Location' }, { n: 'remarks', l: 'Remarks', full: 1 }]), function (f) { return api('POST', '/' + s.id + '/return/complete', collect(f)).then(function () { toast('Shipment marked Returned.'); done(); }); }, 'Mark returned'); };
  A.resched = function (s, done) { modal('Reschedule delivery — ' + s.number, fields([{ n: 'date', l: 'New delivery date', t: 'date', req: 1 }, { n: 'remarks', l: 'Remarks', full: 1 }]), function (f) { return api('POST', '/' + s.id + '/reschedule', collect(f)).then(function () { toast('Delivery rescheduled.'); done(); }); }, 'Reschedule'); };
  A.reopen = function (s, done) { modal('Reopen shipment — ' + s.number, fields([{ n: 'reason', l: 'Authorisation / reason', t: 'textarea', req: 1, full: 1 }]), function (f) { return api('POST', '/' + s.id + '/reopen', collect(f)).then(function () { toast('Shipment reopened.'); done(); }); }, 'Reopen'); };
  A.resolve = function (s, done) { ref().then(function () { var lf = (s.failures || [])[0] || {}; modal('Resolution — ' + s.number, fields([{ n: 'resolution_status', l: 'Resolution status', t: 'select', o: REF.resolutions, req: 1 }, { n: 'investigator_id', l: 'Assigned investigator', t: 'select', o: (REF.users || []).map(function (u) { return { v: u.id, l: u.name }; }) }, { n: 'next_action', l: 'Next / corrective action', t: 'select', o: REF.nextActions || [] }, { n: 'notes', l: 'Investigation findings / notes', t: 'textarea', full: 1 }], { resolution_status: lf.resolution_status, investigator_id: lf.investigator_id, next_action: lf.next_action }), function (f) { return api('POST', '/' + s.id + '/resolution', collect(f)).then(function () { toast('Resolution updated.'); done(); }); }, 'Update'); }); };
  A.upload = function (s, done) { ref().then(function () { modal('Upload document — ' + s.number, fields([{ n: 'doc_type', l: 'Document type', t: 'select', o: REF.docTypes, req: 1 }, { n: 'file', l: 'File (PDF, JPG, PNG · max 8 MB)', t: 'file', req: 1, full: 1 }]), function (f) { return api('POST', '/' + s.id + '/documents', formData(f), true).then(function () { toast('Document uploaded.'); done(); }); }, 'Upload'); }); };
  A.decide = function (cid, decision, done) { if (!confirm((decision === 'approve' ? 'Approve' : 'Reject') + ' this cancellation request?')) return; api('POST', '/cancellations/' + cid + '/decision', { decision: decision }).then(function () { toast('Request ' + decision + 'd.'); done(); }).catch(fail); };
  A.track = function (s, done) { modal('Add tracking update — ' + s.number, fields([{ n: 'location', l: 'Current location', req: 1 }, { n: 'event_type', l: 'Event', t: 'select', o: ['Location Update', 'Checkpoint', 'Border Crossing', 'Delay', 'Rest Stop', 'Customs Hold'] }, { n: 'occurred_at', l: 'Date & time', t: 'datetime-local' }, { n: 'latitude', l: 'Latitude', t: 'number', step: 'any' }, { n: 'longitude', l: 'Longitude', t: 'number', step: 'any' }, { n: 'description', l: 'Description', t: 'textarea', full: 1 }], { occurred_at: cur(), event_type: 'Location Update' }), function (f) { return api('POST', '/' + s.id + '/tracking', collect(f)).then(function () { toast('Tracking update saved.'); done(); }); }, 'Save update'); };
  var withShip = function (id, fn) { return api('GET', '/' + id).then(fn).catch(fail); };

  /* ---------- screen: All Shipments ---------- */
  var ST = ['Draft', 'Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivered', 'On Hold', 'Delivery Attempted', 'Failed', 'Cancelled', 'Return Initiated', 'Returned'];
  var KP = [['Total Shipments', 'total'], ['Newly Created', 'created'], ['Pending Pickup', 'pending_pickup'], ['Picked Up', 'picked_up'], ['Dispatched', 'dispatched'], ['In Transit', 'in_transit'], ['Out for Delivery', 'out_for_delivery'], ['Delivered', 'delivered'], ['Cancelled', 'cancelled'], ['Failed Shipments', 'failed'], ['On Hold', 'on_hold']];
  function listScreen() {
    $('#sh-actions').innerHTML = '<a class="btn" id="sh-exp" href="#">Export CSV</a>' + (CAN_WRITE ? ' <a class="btn btn-primary" href="' + LIST + '/new">+ Create Shipment</a>' : '');
    var q = { page: 1, sort: 'id', dir: 'desc' };
    $('#sh-exp').onclick = function (e) { e.preventDefault(); var f = Object.assign({}, q); delete f.page; location.href = BASE + '/export?' + qs(f); };
    root.innerHTML = '<div class="sh-kpis" id="k"></div><div class="sh-card"><form class="sh-bar" id="fl"><input name="q" placeholder="Search shipment, booking, customer, transporter, vehicle…" style="min-width:260px;flex:1"><select name="status"></select><select name="type"></select><input name="origin" placeholder="Origin"><input name="destination" placeholder="Destination"><label style="font-size:12px">Ship date <input type="date" name="from"> – <input type="date" name="to"></label><label style="font-size:12px">Expected delivery <input type="date" name="eta_from"> – <input type="date" name="eta_to"></label><select name="sort"><option value="id">Sort: Newest</option><option value="number">Shipment ID</option><option value="shipment_date">Shipment date</option><option value="expected_delivery_date">Expected delivery</option><option value="status">Status</option><option value="customer">Customer</option></select><select name="dir"><option value="desc">Desc</option><option value="asc">Asc</option></select><button class="btn btn-primary">Apply</button><button type="button" class="btn" id="rs">Reset</button></form><div id="tb"><div class="sh-load">Loading…</div></div></div>';
    ref().then(function (r) { $('[name=status]').innerHTML = opts(ST, '', 'All statuses'); $('[name=type]').innerHTML = opts(r.types, '', 'All types'); });
    function kpis() { api('GET', '/dashboard/statistics').then(function (s) { $('#k').innerHTML = KP.map(function (k) { return '<div class="sh-kpi"><b>' + s[k[1]] + '</b><span>' + k[0] + '</span></div>'; }).join(''); }).catch(fail); }
    function load() {
      $('#tb').innerHTML = '<div class="sh-load">Loading…</div>';
      api('GET', '?' + qs(q)).then(function (d) {
        var rows = d.rows.map(function (s) {
          var done = ['Delivered', 'Cancelled', 'Returned'].indexOf(s.status) >= 0;
          return '<tr><td><a href="' + DETAIL + s.id + '"><b>' + esc(s.number) + '</b></a></td><td>' + esc(s.booking_number || '—') + '</td><td>' + esc(s.customer_name) + '</td><td>' + esc(s.shipper_name) + '</td><td>' + esc(s.consignee_name) + '</td><td>' + esc(s.origin) + '</td><td>' + esc(s.destination) + '</td><td>' + esc(s.shipment_type) + '</td><td>' + esc(s.cargo_description) + '</td><td>' + esc(s.transporter_name) + '</td><td>' + esc(s.vehicle_number) + '</td><td>' + esc(s.driver_name) + '</td><td>' + d10(s.shipment_date) + '</td><td>' + d10(s.expected_delivery_date || s.eta) + '</td><td>' + pill(s.status) + '</td><td>' + d10(s.created_at) + '</td><td><div class="sh-btns"><a class="btn" href="' + DETAIL + s.id + '">View</a>' + (CAN_WRITE && !done ? '<a class="btn" href="' + LIST + '/' + s.id + '/edit">Edit</a><button class="btn" data-a="assign" data-id="' + s.id + '">Assign</button><button class="btn" data-a="status" data-id="' + s.id + '">Status</button><button class="btn" data-a="cancel" data-id="' + s.id + '">Cancel</button>' : '') + '<a class="btn" href="' + DETAIL + s.id + '?tab=tracking">Track</a><a class="btn" href="' + DETAIL + s.id + '?tab=documents">Docs</a><a class="btn" href="' + DETAIL + s.id + '?tab=activity">History</a></div></td></tr>';
        }).join('');
        $('#tb').innerHTML = d.rows.length ? '<div style="overflow:auto"><table class="sh-tbl"><thead><tr><th>Shipment ID</th><th>Booking ID</th><th>Customer</th><th>Shipper</th><th>Consignee</th><th>Origin</th><th>Destination</th><th>Type</th><th>Cargo</th><th>Transporter</th><th>Vehicle</th><th>Driver</th><th>Ship date</th><th>Expected delivery</th><th>Status</th><th>Created</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div>' + pager(d) : '<div class="sh-empty">No shipments match. ' + (CAN_WRITE ? 'Use “Create Shipment” to add one.' : '') + '</div>';
        bindPager($('#tb'), function (p) { q.page = p; load(); });
        Array.prototype.forEach.call(document.querySelectorAll('[data-a]'), function (b) { b.onclick = function () { withShip(b.dataset.id, function (s) { A[b.dataset.a](s, function () { kpis(); load(); }); }); }; });
      }).catch(function (e) { $('#tb').innerHTML = '<div class="sh-empty">' + esc(e.message) + '</div>'; });
    }
    $('#fl').onsubmit = function (e) { e.preventDefault(); q = Object.assign({ page: 1 }, collect(e.target)); load(); };
    $('#rs').onclick = function () { $('#fl').reset(); q = { page: 1, sort: 'id', dir: 'desc' }; load(); };
    kpis(); load();
  }

  /* ---------- screen: create / edit form (sections A–G) ---------- */
  var DOCS = ['Commercial Invoice', 'Packing List', 'Consignment Note', 'E-way Bill', 'Other Supporting Document'];
  function formScreen() {
    var edit = MODE === 'edit'; $('#sh-actions').innerHTML = '<a class="btn" href="' + LIST + '">← Back to shipments</a>';
    Promise.all([ref(), edit ? api('GET', '/' + SID) : Promise.resolve(null)]).then(function (res) {
      var r = res[0], s = res[1] || {}, ad = s.addresses || {}, it = (s.items && s.items[0]) || {}, sh = ad.shipper || {}, co = ad.consignee || {};
      var v = Object.assign({}, { booking_id: s.booking_id, customer_id: s.customer_id, shipment_type: s.shipment_type || s.service, category: s.category, priority: s.priority || 'Normal', shipment_date: s.shipment_date || new Date().toISOString().slice(0, 10), expected_pickup_date: s.expected_pickup_date, expected_delivery_date: s.expected_delivery_date || s.eta, transport_mode: s.transport_mode || 'Road', route: s.route, est_transit_hours: s.est_transit_hours, pickup_location: s.origin, destination: s.destination, transporter_id: s.transporter_id, vehicle_id: s.vehicle_id, driver_id: s.driver_id });
      Object.keys(sh).forEach(function (k) { v['shipper.' + k] = sh[k]; }); Object.keys(co).forEach(function (k) { v['consignee.' + k] = co[k]; }); Object.keys(it).forEach(function (k) { v['cargo.' + k] = it[k]; });
      var cust = r.customers.map(function (c) { return { v: c.id, l: c.name + ' (' + c.code + ')' }; });
      var bk = r.bookings.map(function (b) { return { v: b.id, l: b.number + ' · ' + b.origin + ' → ' + b.destination }; });
      var party = function (p) { return [{ n: p + '.name', l: p === 'shipper' ? 'Shipper name' : 'Consignee name', req: 1 }, { n: p + '.company', l: 'Company name' }, { n: p + '.phone', l: 'Contact number', req: 1 }, { n: p + '.email', l: 'Email', t: 'email' }, { n: p + '.country', l: 'Country' }, { n: p + '.state', l: 'State / Region' }, { n: p + '.city', l: 'City', req: 1 }, { n: p + '.address', l: p === 'shipper' ? 'Pickup address' : 'Delivery address', req: 1 }, { n: p + '.postal_code', l: 'Postal code' }]; };
      root.innerHTML = '<form class="sh-card" id="sf" novalidate>' +
        '<div class="sh-sec">A. Basic shipment information</div>' + fields([{ n: 'number', l: 'Shipment ID', t: 'text' }, { n: 'booking_id', l: 'Booking reference', t: 'select', o: bk, id: 'bk' }, { n: 'customer_id', l: 'Customer', t: 'select', o: cust, req: 1, id: 'cu' }, { n: 'shipment_type', l: 'Shipment type', t: 'select', o: r.types, req: 1 }, { n: 'category', l: 'Shipment category', t: 'select', o: r.categories }, { n: 'priority', l: 'Priority', t: 'select', o: r.priorities }, { n: 'shipment_date', l: 'Shipment creation date', t: 'date' }, { n: 'expected_pickup_date', l: 'Expected pickup date', t: 'date' }, { n: 'expected_delivery_date', l: 'Expected delivery date', t: 'date', req: 1 }], Object.assign({ number: edit ? s.number : 'Auto-generated on save' }, v)) +
        '<div class="sh-sec">B. Shipper information</div>' + fields([{ n: 'shipper.party_type', l: 'Shipper type', t: 'select', o: r.shipperTypes }].concat(party('shipper')), v) +
        '<div class="sh-sec">C. Consignee information</div>' + fields(party('consignee'), v) +
        '<div class="sh-sec">D. Cargo information</div>' + fields([{ n: 'cargo.description', l: 'Cargo description', req: 1, full: 1 }, { n: 'cargo.category', l: 'Cargo category', t: 'select', o: r.categories }, { n: 'cargo.packages', l: 'Number of packages', t: 'number', min: 1, req: 1 }, { n: 'cargo.weight', l: 'Total weight', t: 'number', step: 'any', min: 0, req: 1 }, { n: 'cargo.weight_unit', l: 'Weight unit', t: 'select', o: ['kg', 't', 'lb'] }, { n: 'cargo.length', l: 'Length', t: 'number', step: 'any' }, { n: 'cargo.width', l: 'Width', t: 'number', step: 'any' }, { n: 'cargo.height', l: 'Height', t: 'number', step: 'any' }, { n: 'cargo.dim_unit', l: 'Dimensions unit', t: 'select', o: ['cm', 'm'] }, { n: 'cargo.volume', l: 'Volume (m³, auto if blank)', t: 'number', step: 'any' }, { n: 'cargo.packaging', l: 'Packaging type', t: 'select', o: ['Carton', 'Pallet', 'Crate', 'Bag', 'Drum', 'Container', 'Loose'] }, { n: 'cargo.declared_value', l: 'Declared value (XAF)', t: 'number', step: 'any', min: 0 }, { n: 'cargo.handling', l: 'Special handling instructions', full: 1 }, { n: 'cargo.fragile', l: 'Fragile cargo', t: 'checkbox' }, { n: 'cargo.hazardous', l: 'Hazardous cargo', t: 'checkbox' }, { n: 'cargo.temperature', l: 'Temperature requirement (if any)' }], Object.assign({ 'cargo.weight_unit': 'kg', 'cargo.dim_unit': 'cm', 'cargo.packages': 1 }, v)) +
        '<div class="sh-sec">E. Transportation information</div>' + fields([{ n: 'transport_mode', l: 'Transport mode', t: 'select', o: r.modes }, { n: 'transporter_id', l: 'Transporter (active, KYC approved)', t: 'select', o: r.transporters.map(function (x) { return { v: x.id, l: x.name }; }), id: 'tr' }, { n: 'vehicle_id', l: 'Vehicle (verified, available)', t: 'select', o: [], id: 've' }, { n: 'driver_id', l: 'Driver (verified, available)', t: 'select', o: [], id: 'dr' }, { n: 'route', l: 'Route' }, { n: 'pickup_location', l: 'Pickup location' }, { n: 'destination', l: 'Destination' }, { n: 'est_transit_hours', l: 'Estimated transit time (hours)', t: 'number', min: 0 }], v) +
        '<div class="sh-sec">F. Documents</div>' + (edit ? '<p style="color:#6b7a90;font-size:13px">Existing documents are managed on the shipment detail page (Documents tab).</p>' : fields(DOCS.map(function (d, i) { return { n: 'file' + i, l: d, t: 'file' }; }))) +
        '<div class="sh-sec">G. Review and submission</div><div id="rv" style="font-size:13px;color:#33425a">Click “Review” to see a summary of the entered data.</div>' +
        '<div class="sh-btns" style="margin-top:16px;justify-content:flex-end"><button type="button" class="btn" id="b-rv">Review</button>' + (!edit || s.status === 'Draft' ? '<button type="button" class="btn" id="b-dr">Save as draft</button>' : '') + '<button type="button" class="btn btn-primary" id="b-sub">' + (edit ? 'Save changes' : 'Submit shipment') + '</button></div></form>';
      var F = $('#sf'); F.number.readOnly = true;
      var vSel = function () { var t = $('#tr').value; var vs = r.vehicles.slice(), ds = r.drivers.slice(); if (s.vehicle_id && !vs.some(function (x) { return String(x.id) === String(s.vehicle_id); })) vs.push({ id: s.vehicle_id, plate: s.vehicle_number }); if (s.driver_id && !ds.some(function (x) { return String(x.id) === String(s.driver_id); })) ds.push({ id: s.driver_id, name: s.driver_name }); $('#ve').innerHTML = opts(vs.filter(function (x) { return !t || !x.transporter_id || String(x.transporter_id) === t; }).map(function (x) { return { v: x.id, l: x.plate + (x.type ? ' · ' + x.type : '') }; }), $('#ve').dataset.v || s.vehicle_id); $('#dr').innerHTML = opts(ds.filter(function (x) { return !t || !x.transporter_id || String(x.transporter_id) === t; }).map(function (x) { return { v: x.id, l: x.name }; }), $('#dr').dataset.v || s.driver_id); };
      $('#tr').onchange = function () { $('#ve').dataset.v = ''; $('#dr').dataset.v = ''; vSel(); }; vSel();
      // Booking → form prefill. Fetches the full booking (parties, cargo, dates) and fills chained country → state → city selects in order.
      var setF = function (n, v) { var el = F[n]; if (!el || v === null || v === undefined || v === '') return; if (el.type === 'checkbox') { el.checked = !!v; } else { if (el.tagName === 'SELECT' && ![].some.call(el.options, function (o) { return o.value === String(v); })) { var m = [].filter.call(el.options, function (o) { return o.value && String(v).toLowerCase().indexOf(o.value.toLowerCase()) === 0; })[0]; if (m) v = m.value; } el.value = v; } el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      var normTxt = function (x) { return String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\b(province|region|state|department|prefecture)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); };
      // best option for a value coming from another module ("Estuaire" ↔ "Estuaire Province", accents/case ignored)
      var matchOpt = function (el, v) { if (!el || el.tagName !== 'SELECT' || v == null || v === '') return v; var o = [].slice.call(el.options).filter(function (x) { return x.value && x.value !== '__other'; }); var hit = o.filter(function (x) { return x.value === String(v); })[0] || o.filter(function (x) { return normTxt(x.value) === normTxt(v) || normTxt(x.text) === normTxt(v); })[0] || o.filter(function (x) { var a = normTxt(x.value), b = normTxt(v); return a && b && (a.indexOf(b) === 0 || b.indexOf(a) === 0); })[0]; return hit ? hit.value : null; };
      var waitOpt = function (el, v, tries) { return new Promise(function (res) { (function poll(n) { if (!el || el.tagName !== 'SELECT' || matchOpt(el, v) || n <= 0) return res(); setTimeout(function () { poll(n - 1); }, 100); })(tries || 30); }); };
      var setGeo = function (p, a) { if (!a) return Promise.resolve(); var pick = function (n, v) { var m = matchOpt(F[n], v); if (m) setF(n, m); }; return Promise.resolve().then(function () { pick(p + '.country', a.country); return waitOpt(F[p + '.state'], a.state); }).then(function () { pick(p + '.state', a.state); return waitOpt(F[p + '.city'], a.city); }).then(function () { pick(p + '.city', a.city); }); };
      $('#bk').onchange = function () {
        var id = $('#bk').value; if (!id) return;
        api('GET', '/booking-prefill/' + id).then(function (b) {
          $('#cu').value = b.customer_id; $('#cu').dispatchEvent(new Event('change', { bubbles: true }));
          ['shipment_type', 'category', 'priority', 'expected_pickup_date', 'expected_delivery_date', 'transport_mode', 'route', 'pickup_location', 'destination'].forEach(function (k) { setF(k, b[k]); });
          ['shipper', 'consignee'].forEach(function (p) { ['name', 'company', 'phone', 'email', 'address', 'postal_code'].forEach(function (k) { setF(p + '.' + k, (b[p] || {})[k]); }); });
          Object.keys(b.cargo || {}).forEach(function (k) { setF('cargo.' + k, b.cargo[k]); });
          return setGeo('shipper', b.shipper).then(function () { return setGeo('consignee', b.consignee); }).then(function () { toast('Customer and details populated from booking ' + b.number + '.'); });
        }).catch(function (e) { toast('Could not load booking: ' + e.message, true); });
      };
      if (edit) { $('#bk').disabled = true; if (s.booking_id) $('#bk').innerHTML = '<option>' + esc(s.booking_number) + '</option>'; }
      $('#b-rv').onclick = function () { var d = collect(F); $('#rv').innerHTML = kv([['Customer', ($('#cu').selectedOptions[0] || {}).text || '—'], ['Type / priority', (d.shipment_type || '—') + ' / ' + d.priority], ['Dates', 'Pickup ' + (d.expected_pickup_date || '—') + ' · Delivery ' + (d.expected_delivery_date || '—')], ['Shipper', [d.shipper.name, d.shipper.phone, d.shipper.city].filter(Boolean).join(' · ')], ['Consignee', [d.consignee.name, d.consignee.phone, d.consignee.city].filter(Boolean).join(' · ')], ['Cargo', [d.cargo.description, d.cargo.packages + ' pkg', d.cargo.weight + ' ' + d.cargo.weight_unit].filter(Boolean).join(' · ')], ['Transport', [d.transport_mode, ($('#tr').selectedOptions[0] || {}).text, ($('#ve').selectedOptions[0] || {}).text, ($('#dr').selectedOptions[0] || {}).text].filter(function (x) { return x && x !== 'Select…'; }).join(' · ') || '—'], ['Documents', DOCS.filter(function (x, i) { return F['file' + i] && F['file' + i].files[0]; }).join(', ') || '—']]); };
      var send = function (draft, btn) {
        var d = collect(F); delete d.number; d.draft = draft; btn.disabled = true;
        ['transporter_id', 'vehicle_id', 'driver_id', 'booking_id'].forEach(function (k) { if (!d[k]) delete d[k]; });
        var p = edit ? api('PUT', '/' + SID, Object.assign(d, { submit: !draft && s.status === 'Draft' })) : api('POST', '', d);
        p.then(function (res) {
          var id = edit ? SID : res.id, ups = [];
          DOCS.forEach(function (t, i) { var el = F['file' + i]; if (el && el.files[0]) { var fd = new FormData(); fd.append('doc_type', t); fd.append('file', el.files[0]); ups.push(api('POST', '/' + id + '/documents', fd, true).catch(function (e) { toast(t + ': ' + e.message, true); return 'x'; })); } });
          return Promise.all(ups).then(function (rr) { toast(edit ? 'Shipment updated.' : 'Shipment ' + res.number + (draft ? ' saved as draft.' : ' created successfully.') + (rr.indexOf('x') >= 0 ? ' Some documents failed to upload.' : '')); setTimeout(function () { location.href = DETAIL + id; }, 900); });
        }).catch(function (e) { btn.disabled = false; showErrors(F, e); });
      };
      $('#b-sub').onclick = function () { send(false, this); }; if ($('#b-dr')) $('#b-dr').onclick = function () { send(true, this); };
    }).catch(function (e) { root.innerHTML = '<div class="sh-empty">' + esc(e.message) + '</div>'; });
  }

  /* ---------- screen: Shipment Details & Lifecycle ---------- */
  var TABS = [['overview', 'Shipment Overview'], ['shipper', 'Shipper Details'], ['consignee', 'Consignee Details'], ['cargo', 'Cargo Details'], ['transport', 'Transportation Details'], ['pickup', 'Pickup Information'], ['delivery', 'Delivery Information'], ['documents', 'Shipment Documents'], ['tracking', 'Tracking Information'], ['timeline', 'Shipment Timeline'], ['activity', 'Activity History']];
  var FLOW = ['Draft', 'Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivered'];
  function pickerScreen() {
    root.innerHTML = '<div class="sh-card"><form class="sh-bar" id="pf"><input name="q" placeholder="Find a shipment by ID, booking, customer…" style="flex:1"><button class="btn btn-primary">Search</button></form><div id="pl"></div></div>';
    var go = function (p) { api('GET', '?' + qs({ q: $('[name=q]').value, page: p || 1, size: 10 })).then(function (d) { $('#pl').innerHTML = d.rows.length ? '<table class="sh-tbl"><thead><tr><th>Shipment ID</th><th>Customer</th><th>Route</th><th>Status</th><th></th></tr></thead><tbody>' + d.rows.map(function (s) { return '<tr><td><b>' + esc(s.number) + '</b></td><td>' + esc(s.customer_name) + '</td><td>' + esc(s.origin) + ' → ' + esc(s.destination) + '</td><td>' + pill(s.status) + '</td><td><a class="btn" href="' + DETAIL + s.id + '">Open lifecycle</a></td></tr>'; }).join('') + '</tbody></table>' + pager(d) : '<div class="sh-empty">No shipments found.</div>'; bindPager($('#pl'), go); }).catch(fail); };
    $('#pf').onsubmit = function (e) { e.preventDefault(); go(1); }; go(1);
  }
  function detailScreen() {
    var tab = new URLSearchParams(location.search).get('tab') || 'overview', S, T = null, ACT = null;
    $('#sh-actions').innerHTML = '<a class="btn" href="' + DETAIL.replace(/\/[^/]*\/$/, '') + '">← All shipments</a>';
    function reload() { return Promise.all([ref(), api('GET', '/' + SID), api('GET', '/' + SID + '/tracking'), api('GET', '/' + SID + '/audit'), api('GET', '/' + SID + '/timeline')]).then(function (r) { S = r[1]; T = r[2]; ACT = r[3]; S.timeline = r[4]; paint(); }).catch(function (e) { root.innerHTML = '<div class="sh-empty">' + esc(e.message) + '</div>'; }); }
    function paint() {
      var s = S, st = s.lifecycle_status, idx = FLOW.indexOf(st), n = s.next_statuses || [], btn = '';
      if (CAN_WRITE) {
        if (['Delivered', 'Cancelled', 'Returned'].indexOf(s.status) < 0) btn += act('Update status', 'data-a="status"', true) + act('Assign', 'data-a="assign"') + act('Add tracking', 'data-a="track"') + act('Simulate position', 'data-a="sim"');
        if (n.indexOf('Delivered') >= 0) btn += act('Mark delivered', 'data-a="deliver"', true);
        if (n.indexOf('Delivery Attempted') >= 0) btn += act('Delivery attempt', 'data-a="attempt"');
        if (n.indexOf('Failed') >= 0) btn += act('Report failure', 'data-a="failure"');
        if (n.indexOf('Return Initiated') >= 0) btn += act('Initiate return', 'data-a="ret"');
        if (s.status === 'Return Initiated') btn += act('Confirm returned', 'data-a="retDone"');
        if (['Failed', 'Delivery Attempted'].indexOf(s.status) >= 0) btn += act('Reschedule', 'data-a="resched"');
        if (s.status === 'Failed') btn += act('Resolution', 'data-a="resolve"');
        if (n.indexOf('Cancelled') >= 0) btn += act('Cancel', 'data-a="cancel"');
        if (s.status !== 'Delivered' && ['Delivered', 'Cancelled', 'Returned'].indexOf(s.status) < 0) btn += '<a class="btn" href="' + LIST + '/' + s.id + '/edit">Edit</a>';
        if (s.status === 'Cancelled' && APPROVER) btn += act('Reopen', 'data-a="reopen"');
        if (s.status === 'Draft') btn += act('Delete draft', 'data-a="del"');
      }
      var steps = FLOW.map(function (f, i) { return '<span class="' + (f === st ? 'cur' : (idx >= 0 && i < idx) || (s.lifecycle_status !== st) ? 'done' : '') + '">' + f + '</span>'; }).join('');
      var alt = ['On Hold', 'Delivery Attempted', 'Failed', 'Cancelled', 'Return Initiated', 'Returned'].indexOf(s.status) >= 0 ? '<p>Current exception status: ' + pill(s.status) + '</p>' : '';
      root.innerHTML = '<div class="sh-card"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px"><div><h2 style="margin:0">' + esc(s.number) + ' ' + pill(s.status) + '</h2><div style="color:#6b7a90;font-size:13px">' + esc(s.customer_name) + ' · ' + esc(s.origin) + ' → ' + esc(s.destination) + '</div></div><div class="sh-btns" id="ab">' + btn + '</div></div><div class="sh-steps">' + steps + '</div>' + alt + '<p style="font-size:12px;color:#6b7a90">Allowed next: ' + (n.join(', ') || 'none (final status)') + '</p></div>' +
        '<div class="sh-tabs">' + TABS.map(function (t) { return '<button data-t="' + t[0] + '" class="' + (t[0] === tab ? 'on' : '') + '">' + t[1] + '</button>'; }).join('') + '</div><div class="sh-card" id="tc"></div>';
      Array.prototype.forEach.call(root.querySelectorAll('[data-t]'), function (b) { b.onclick = function () { tab = b.dataset.t; history.replaceState(null, '', '?tab=' + tab); paint(); }; });
      Array.prototype.forEach.call(root.querySelectorAll('[data-a]'), function (b) { b.onclick = function () { if (b.dataset.a === 'del') { if (confirm('Delete this draft?')) api('DELETE', '/' + SID).then(function () { location.href = LIST; }).catch(fail); return; } A[b.dataset.a](S, reload); }; });
      body();
    }
    function body() {
      var s = S, a = s.addresses || {}, el = $('#tc'), it = s.items || [];
      var party = function (p) { return p ? kv([['Type', p.party_type], ['Name', p.name], ['Company', p.company], ['Contact number', p.phone], ['Email', p.email], ['Country', p.country], ['State', p.state], ['City', p.city], ['Address', p.address], ['Postal code', p.postal_code]]) + (s.masked ? '<p style="font-size:12px;color:#6b7a90">Contact details are masked for your role.</p>' : '') : '<div class="sh-empty">No details recorded.</div>'; };
      var tl = function (items, f) { return items.length ? '<div class="sh-tl">' + items.map(f).join('') + '</div>' : '<div class="sh-empty">Nothing recorded yet.</div>'; };
      var T_ = {
        overview: function () { return kv([['Shipment ID', s.number], ['Booking', s.booking_number], ['Customer', s.customer_name], ['Status', pill(s.status), 1], ['Type', s.shipment_type], ['Category', s.category], ['Priority', s.priority], ['Shipment date', d10(s.shipment_date)], ['Expected pickup', d10(s.expected_pickup_date)], ['Expected delivery', d10(s.expected_delivery_date || s.eta)], ['Route', s.origin + ' → ' + s.destination], ['Current location', s.current_location], ['Declared value', s.value], ['Invoice', s.invoice ? s.invoice.number + ' (paid ' + s.invoice.paid + ' / ' + s.invoice.amount + ')' : 'Not yet invoiced'], ['Created', dt(s.created_at)]]); },
        shipper: function () { return party(a.shipper); }, consignee: function () { return party(a.consignee); },
        cargo: function () { return it.length ? '<table class="sh-tbl"><thead><tr><th>Description</th><th>Category</th><th>Packages</th><th>Weight</th><th>Dimensions</th><th>Volume</th><th>Packaging</th><th>Declared</th><th>Flags</th><th>Handling / temp</th></tr></thead><tbody>' + it.map(function (i) { return '<tr><td>' + esc(i.description) + '</td><td>' + esc(i.category) + '</td><td>' + i.packages + '</td><td>' + i.weight + ' ' + esc(i.weight_unit) + '</td><td>' + [i.length, i.width, i.height].filter(Boolean).join('×') + ' ' + esc(i.dim_unit) + '</td><td>' + esc(i.volume) + '</td><td>' + esc(i.packaging) + '</td><td>' + i.declared_value + '</td><td>' + (i.fragile ? 'Fragile ' : '') + (i.hazardous ? 'Hazardous' : '') + '</td><td>' + esc([i.handling, i.temperature].filter(Boolean).join(' · ')) + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="sh-empty">No cargo lines recorded (booking-created shipment). Edit the shipment to add cargo details.</div>'; },
        transport: function () { return kv([['Transport mode', s.transport_mode], ['Transporter', s.transporter_name], ['Vehicle', s.vehicle_number], ['Driver', s.driver_name], ['Route', s.route], ['Est. transit time', s.est_transit_hours ? s.est_transit_hours + ' h' : null]]) + '<div class="sh-sec">Assignment history</div>' + (s.assignments.length ? '<table class="sh-tbl"><thead><tr><th>Type</th><th>Assigned</th><th>By</th><th>Date</th><th>State</th></tr></thead><tbody>' + s.assignments.map(function (x) { return '<tr><td>' + x.kind + '</td><td>' + esc(x.label) + '</td><td>' + esc(x.assigned_by_name) + '</td><td>' + dt(x.created_at) + '</td><td>' + (x.active ? 'Current' : 'Released') + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="sh-empty">No assignments yet.</div>'); },
        pickup: function () { return kv([['Pickup address', (a.shipper || {}).address], ['Pickup city', (a.shipper || {}).city], ['Contact', (a.shipper || {}).phone], ['Expected pickup', d10(s.expected_pickup_date)], ['Picked up at', dt(s.picked_up_at)], ['Pickup confirmed by', s.pickup_confirmed_by], ['Dispatched at', dt(s.dispatched_at)]]); },
        delivery: function () { return kv([['Delivery address', (a.consignee || {}).address], ['Delivery city', (a.consignee || {}).city], ['Expected delivery', d10(s.expected_delivery_date || s.eta)], ['Delivered at', dt(s.delivered_at)], ['Received by', s.pod ? s.pod.receiver_name : null], ['Receiver ID', s.pod ? s.pod.receiver_id_no : null]]) +
          '<div class="sh-sec">Delivery attempts</div>' + (s.attempts.length ? '<table class="sh-tbl"><tbody>' + s.attempts.map(function (x) { return '<tr><td>#' + x.attempt_no + '</td><td>' + dt(x.attempted_at) + '</td><td>' + esc(x.reason) + '</td><td>' + esc(x.notes) + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="sh-empty">No delivery attempts.</div>') +
          '<div class="sh-sec">Proof of delivery</div>' + (s.pod ? kv([['Receiver', s.pod.receiver_name], ['Phone', s.pod.receiver_phone], ['Recorded', dt(s.pod.delivered_at)], ['Document', s.pod.document_id ? docLink(s.pod.document_id, 'View POD file', 1) : 'No file attached', 1]]) : '<div class="sh-empty">Not delivered yet.</div>') +
          (s.cancellations.length || s.failures.length || s.returns.length ? '<div class="sh-sec">Exceptions</div>' + s.cancellations.map(function (x) { return '<p>Cancellation (' + pill(x.status) + '): ' + esc(x.reason) + (x.refund_status !== 'Not Applicable' ? ' · Refund: ' + esc(x.refund_status) + ' ' + x.refund_amount : '') + '</p>'; }).join('') + s.failures.map(function (x) { return '<p>Failure: ' + esc(x.failure_type) + ' — ' + pill(x.resolution_status) + (x.investigator_name ? ' · Investigator: ' + esc(x.investigator_name) : '') + (x.next_action ? ' · Next action: ' + esc(x.next_action) : '') + (x.investigation_notes ? '<br><small>' + esc(x.investigation_notes) + '</small>' : '') + '</p>'; }).join('') + s.returns.map(function (x) { return '<p>Return: ' + esc(x.reason) + ' — ' + pill(x.status) + '</p>'; }).join('') : ''); },
        documents: function () { return (CAN_WRITE ? '<p>' + act('Upload document', 'data-a2="upload"', true) + '</p>' : '') + (s.documents.length ? '<table class="sh-tbl"><thead><tr><th>Type</th><th>File</th><th>Size</th><th>Context</th><th>Uploaded by</th><th>Date</th></tr></thead><tbody>' + s.documents.map(function (d) { return '<tr><td>' + esc(d.doc_type) + '</td><td>' + docLink(d.id, d.original_name) + '</td><td>' + Math.round(d.size / 1024) + ' KB</td><td>' + esc(d.context) + '</td><td>' + esc(d.uploaded_by) + '</td><td>' + dt(d.created_at) + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="sh-empty">No documents uploaded.</div>'); },
        tracking: function () { return kv([['Current location', T.current_location], ['Last update', dt(T.last_tracked_at)], ['Origin → destination', T.origin + ' → ' + T.destination], ['Transporter', T.transporter], ['Vehicle', T.vehicle], ['Driver', T.driver + (T.driver_phone ? ' · ' + T.driver_phone : '')], ['Pickup', T.picked_up_at ? dt(T.picked_up_at) + ' by ' + (T.pickup_confirmed_by || '—') : 'Not picked up'], ['Dispatch', T.dispatched_at ? dt(T.dispatched_at) : 'Not dispatched'], ['Estimated arrival', d10(T.eta)], ['Delivery status', T.delivery_status]]) + '<p style="font-size:12px;color:#6b7a90">' + esc(T.source) + '</p>' + (CAN_WRITE && ['Draft', 'Delivered', 'Cancelled', 'Returned'].indexOf(s.status) < 0 ? '<p>' + act('Add tracking update', 'data-a2="track"', true) + '</p>' : '') + '<div class="sh-sec">Tracking milestones</div>' + tl(T.events, function (e) { return '<div><b>' + esc(e.event_type) + '</b> ' + (e.location ? '· ' + esc(e.location) : '') + '<br><small>' + dt(e.occurred_at) + ' · ' + esc(e.source) + (e.recorded_by_name ? ' · ' + esc(e.recorded_by_name) : '') + (e.latitude ? ' · ' + e.latitude + ',' + e.longitude : '') + '</small>' + (e.description ? '<br>' + esc(e.description) : '') + '</div>'; }); },
        timeline: function () { return tl(s.timeline, function (h) { return '<div>' + (h.from_status ? pill(h.from_status) + ' → ' : '') + pill(h.to_status) + '<br><small>' + dt(h.status_at) + ' · ' + esc(h.updated_by_name || 'System') + (h.location ? ' · ' + esc(h.location) : '') + '</small>' + (h.remarks ? '<br>' + esc(h.remarks) : '') + (h.evidence_doc_id ? '<br>' + docLink(h.evidence_doc_id, 'Evidence', 1) : '') + '</div>'; }); },
        activity: function () { return tl(ACT.rows, function (x) { return '<div><b>' + esc(x.activity_type) + '</b><br>' + esc(x.description) + '<br><small>' + dt(x.created_at) + ' · ' + esc(x.user_name) + (x.user_role ? ' (' + esc(x.user_role) + ')' : '') + (x.ip_address ? ' · IP ' + esc(x.ip_address) : '') + '</small>' + (x.document_id ? '<br>' + docLink(x.document_id, x.document_name || 'Document', 1) : '') + (x.old_values || x.new_values ? '<div class="sh-diff">Old: ' + esc(JSON.stringify(x.old_values)) + '\nNew: ' + esc(JSON.stringify(x.new_values)) + '</div>' : '') + '</div>'; }); },
      };
      el.innerHTML = (T_[tab] || T_.overview)();
      Array.prototype.forEach.call(el.querySelectorAll('[data-a2]'), function (b) { b.onclick = function () { A[b.dataset.a2](S, reload); }; });
    }
    reload();
  }

  /* ---------- screen: Cancelled & Failed ---------- */
  function cfScreen() {
    var q = { page: 1 };
    root.innerHTML = '<div class="sh-kpis" id="k"></div><div class="sh-card"><form class="sh-bar" id="fl"><input name="q" placeholder="Search shipment, booking, customer, transporter…" style="flex:1;min-width:240px"><select name="type"></select><select name="reason"></select><label style="font-size:12px">From <input type="date" name="from"></label><label style="font-size:12px">To <input type="date" name="to"></label><button class="btn btn-primary">Apply</button></form><div id="tb"><div class="sh-load">Loading…</div></div></div>';
    ref().then(function (r) { $('[name=type]').innerHTML = opts(['Cancelled', 'Failed', 'Pending Cancellation', 'Delivery Attempted', 'Return Initiated', 'Returned'], '', 'All types'); $('[name=reason]').innerHTML = opts(r.cancelReasons.concat(r.failReasons.filter(function (x) { return r.cancelReasons.indexOf(x) < 0; })), '', 'All reasons'); });
    var K = [['Total Cancelled', 'total_cancelled'], ['Total Failed', 'total_failed'], ['Pending Cancellation Requests', 'pending_cancellation_requests'], ['Failed Delivery Attempts', 'failed_delivery_attempts'], ['Return Initiated', 'return_initiated'], ['Returned', 'returned']];
    function load() {
      api('GET', '/cancelled-failed?' + qs(q)).then(function (d) {
        $('#k').innerHTML = K.map(function (k) { return '<div class="sh-kpi"><b>' + d.stats[k[1]] + '</b><span>' + k[0] + '</span></div>'; }).join('');
        var rows = d.rows.map(function (s) {
          var b = '<a class="btn" href="' + DETAIL + s.id + '">View</a>';
          if (CAN_WRITE) {
            if (s.pending_cancellation_id && APPROVER) b += '<button class="btn" data-ap="' + s.pending_cancellation_id + '">Approve</button><button class="btn" data-rj="' + s.pending_cancellation_id + '">Reject</button>';
            if (['Failed', 'Delivery Attempted'].indexOf(s.status) >= 0) b += '<button class="btn" data-a="resched" data-id="' + s.id + '">Reschedule</button><button class="btn" data-a="assign" data-id="' + s.id + '">Reassign</button><button class="btn" data-a="ret" data-id="' + s.id + '">Return</button><button class="btn" data-a="resolve" data-id="' + s.id + '">Resolution</button>';
            if (s.status === 'Return Initiated') b += '<button class="btn" data-a="retDone" data-id="' + s.id + '">Confirm returned</button>';
            if (s.status === 'Cancelled' && APPROVER && s.refund_status === 'Review Required') b += '<button class="btn" data-rf="' + s.approved_cancellation_id + '">Settle refund</button>';
            if (s.status === 'Cancelled' && APPROVER) b += '<button class="btn" data-a="reopen" data-id="' + s.id + '">Reopen</button>';
            b += '<button class="btn" data-a="upload" data-id="' + s.id + '">Upload doc</button>';
          }
          return '<tr><td><a href="' + DETAIL + s.id + '"><b>' + esc(s.number) + '</b></a></td><td>' + esc(s.booking_number || '—') + '</td><td>' + esc(s.customer_name) + '</td><td>' + esc(s.transporter_name) + '</td><td>' + esc(s.origin) + '</td><td>' + esc(s.destination) + '</td><td>' + pill(s.failure_type) + '</td><td>' + esc(s.cancellation_reason) + '</td><td>' + esc(s.failure_reason) + '</td><td>' + dt(s.reported_date) + '</td><td>' + esc(s.reported_by) + '</td><td>' + pill(s.resolution_status) + (s.refund_status && s.refund_status !== 'Not Applicable' ? '<br><small>Refund: ' + esc(s.refund_status) + '</small>' : '') + '</td><td><div class="sh-btns">' + b + '</div></td></tr>';
        }).join('');
        $('#tb').innerHTML = d.rows.length ? '<div style="overflow:auto"><table class="sh-tbl"><thead><tr><th>Shipment ID</th><th>Booking ID</th><th>Customer</th><th>Transporter</th><th>Origin</th><th>Destination</th><th>Failure type</th><th>Cancellation reason</th><th>Failure reason</th><th>Reported</th><th>Reported by</th><th>Resolution</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div>' + pager(d) : '<div class="sh-empty">No cancelled or failed shipments.</div>';
        bindPager($('#tb'), function (p) { q.page = p; load(); });
        var again = function () { load(); };
        Array.prototype.forEach.call($('#tb').querySelectorAll('[data-a]'), function (b) { b.onclick = function () { withShip(b.dataset.id, function (s) { A[b.dataset.a](s, again); }); }; });
        Array.prototype.forEach.call($('#tb').querySelectorAll('[data-rf]'), function (b) { b.onclick = function () { modal('Settle refund', fields([{ n: 'reference', l: 'Refund transaction reference', req: 1, full: 1 }]), function (f) { return api('POST', '/cancellations/' + b.dataset.rf + '/refund', collect(f)).then(function () { toast('Refund recorded as settled.'); again(); }); }, 'Mark refunded'); }; });
        Array.prototype.forEach.call($('#tb').querySelectorAll('[data-ap]'), function (b) { b.onclick = function () { A.decide(b.dataset.ap, 'approve', again); }; });
        Array.prototype.forEach.call($('#tb').querySelectorAll('[data-rj]'), function (b) { b.onclick = function () { A.decide(b.dataset.rj, 'reject', again); }; });
      }).catch(function (e) { $('#tb').innerHTML = '<div class="sh-empty">' + esc(e.message) + '</div>'; });
    }
    $('#fl').onsubmit = function (e) { e.preventDefault(); q = Object.assign({ page: 1 }, collect(e.target)); load(); }; load();
  }

  /* ---------- screen: Activity & Audit ---------- */
  function activityScreen() {
    var q = { page: 1 };
    $('#sh-actions').innerHTML = '<a class="btn btn-primary" id="ex" href="#">Export CSV</a>';
    root.innerHTML = '<div class="sh-kpis" id="k"></div><div class="sh-card"><form class="sh-bar" id="fl"><input name="shipment" placeholder="Shipment ID"><select name="type"></select><input name="user" placeholder="User name"><label style="font-size:12px">From <input type="date" name="from"></label><label style="font-size:12px">To <input type="date" name="to"></label><button class="btn btn-primary">Apply</button><button type="button" class="btn" id="rs">Reset</button></form><div id="tb"><div class="sh-load">Loading…</div></div></div>';
    ref().then(function (r) { $('[name=type]').innerHTML = opts(r.activityTypes, '', 'All activity types'); });
    $('#ex').onclick = function (e) { e.preventDefault(); location.href = BASE + '/activity/export?' + qs(q); };
    function load() {
      api('GET', '/activity?' + qs(q)).then(function (d) {
        $('#k').innerHTML = [['Total activities', d.stats.total], ['Shipments with activity', d.stats.shipments], ['Users involved', d.stats.users], ['Last 24 hours', d.stats.last_24h]].map(function (k) { return '<div class="sh-kpi"><b>' + k[1] + '</b><span>' + k[0] + '</span></div>'; }).join('');
        $('#tb').innerHTML = d.rows.length ? '<div class="sh-tl">' + d.rows.map(function (x) { return '<div><b>' + esc(x.activity_type) + '</b> · <a href="' + DETAIL + x.shipment_id + '?tab=activity">' + esc(x.shipment_number) + '</a>' + (x.previous_status || x.new_status ? ' · ' + (x.previous_status ? pill(x.previous_status) + ' → ' : '') + pill(x.new_status) : '') + '<br>' + esc(x.description) + '<br><small>#' + x.id + ' · ' + dt(x.created_at) + ' · ' + esc(x.user_name) + (x.user_role ? ' (' + esc(x.user_role) + ')' : '') + (x.location ? ' · ' + esc(x.location) : '') + (x.ip_address ? ' · IP ' + esc(x.ip_address) : '') + '</small>' + (x.document_id ? '<br>' + docLink(x.document_id, x.document_name || 'Document', 1) : '') + (x.old_values || x.new_values ? '<details><summary style="cursor:pointer;font-size:12px;color:#1765C0">Old / new values</summary><div class="sh-diff">Old: ' + esc(JSON.stringify(x.old_values)) + '\nNew: ' + esc(JSON.stringify(x.new_values)) + '</div></details>' : '') + '</div>'; }).join('') + '</div>' + pager(d) : '<div class="sh-empty">No activity matches these filters.</div>';
        bindPager($('#tb'), function (p) { q.page = p; load(); });
      }).catch(function (e) { $('#tb').innerHTML = '<div class="sh-empty">' + esc(e.message) + '</div>'; });
    }
    $('#fl').onsubmit = function (e) { e.preventDefault(); q = Object.assign({ page: 1 }, collect(e.target)); load(); };
    $('#rs').onclick = function () { $('#fl').reset(); q = { page: 1 }; load(); }; load();
  }

  if (MODE === 'create' || MODE === 'edit') formScreen();
  else if (MODE === 'detail') detailScreen();
  else if (SLUG === 'shipment-details') pickerScreen();
  else if (SLUG === 'cancelled-failed') cfScreen();
  else if (SLUG === 'activity-audit') activityScreen();
  else listScreen();
})();
