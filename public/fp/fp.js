/* Transporters & Fleet Partners - client for /admin/fp-api. One script drives all nine screens (data-slug). */
(function () {
  'use strict';
  var root = document.getElementById('fp-root'); if (!root) return;
  var SLUG = root.dataset.slug, BASE = root.dataset.base, TOKEN = root.dataset.token, QS = new URLSearchParams(location.search);
  var REF = null;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var d10 = function (v) { return v ? String(v).slice(0, 10) : '—'; };
  var dtZone = function (v) { if (!v) return '—'; var d = new Date(v); return Number.isNaN(d.getTime()) ? String(v) : new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d); };
  var money = function (v) { return Number(v || 0).toLocaleString(undefined, { maximumFractionDigits: 2 }); };
  var PILL = { Active: 'green', Approved: 'green', Verified: 'green', Available: 'green', Paid: 'green', Delivered: 'green', Pending: 'amber', 'Pending Verification': 'amber', 'Under Review': 'blue', 'Additional Documents Required': 'amber', 'Additional Required': 'amber', Draft: 'amber', Maintenance: 'amber', 'On Trip': 'blue', 'On Leave': 'amber', Renewed: 'blue', Rejected: 'red', Suspended: 'red', Expired: 'red', Terminated: 'red', Inactive: 'red', 'Not Submitted': '' };
  var pill = function (s) { return '<span class="fp-pill ' + (PILL[s] || '') + '">' + esc(s || '—') + '</span>'; };

  function toast(msg, bad) { var t = $('#fp-toast'), n = document.createElement('div'); n.textContent = msg; n.style.background = bad ? '#b42318' : '#14753a'; t.appendChild(n); setTimeout(function () { n.remove(); }, 4500); }
  function api(method, path, body, isForm) {
    var o = { method: method, cache: 'no-store', headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' };
    if (body) { if (isForm) o.body = body; else { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); } }
    return fetch(BASE + path, o).then(function (r) {
      return r.json().catch(function () { return { success: false, message: 'Unexpected response (' + r.status + ').' }; }).then(function (j) {
        if (!r.ok || !j.success) { var e = new Error(j.message || 'Request failed (' + r.status + ').'); e.errors = j.errors; e.status = r.status; throw e; }
        return j.data;
      });
    });
  }
  var qstr = function (o) { var p = new URLSearchParams(); Object.keys(o).forEach(function (k) { if (o[k] !== '' && o[k] != null) p.set(k, o[k]); }); return p.toString(); };
  var fail = function (e) { toast(e.message || 'Something went wrong.', true); };
  var link = function (slug, id) { return '/admin/transporters/' + slug + (id ? '?id=' + id : ''); };

  /* ---------- UI helpers ---------- */
  function opts(list, sel, blank) { return (blank === false ? '' : '<option value="">' + esc(blank || 'Select…') + '</option>') + list.map(function (o) { var v = typeof o === 'object' ? o.v : o, l = typeof o === 'object' ? o.l : o; return '<option value="' + esc(v) + '"' + (String(v).toLowerCase() === String(sel == null ? '' : sel).toLowerCase() ? ' selected' : '') + '>' + esc(l) + '</option>'; }).join(''); }
  function field(f, vals) {
    var v = vals[f.n] == null ? '' : vals[f.n], req = f.req ? ' *' : '', c = f.full ? ' class="full"' : '', inner;
    if (f.t === 'select') inner = '<select name="' + f.n + '">' + opts(f.o || [], v) + '</select>';
    else if (f.t === 'textarea') inner = '<textarea name="' + f.n + '">' + esc(v) + '</textarea>';
    else inner = '<input name="' + f.n + '" type="' + (f.t || 'text') + '" value="' + esc(Array.isArray(v) ? v.join(', ') : f.t === 'date' ? (v ? String(v).slice(0, 10) : '') : v) + '"' + (f.ph ? ' placeholder="' + esc(f.ph) + '"' : '') + (f.t === 'number' ? ' min="0" step="any"' : '') + '>';
    return '<label' + c + ' data-f="' + f.n + '">' + esc(f.l) + req + inner + '<span class="err"></span>' + (f.hint ? '<small style="font-weight:400;color:#6b7a90">' + esc(f.hint) + '</small>' : '') + '</label>';
  }
  function fields(fs, vals) { return '<div class="fp-f">' + fs.map(function (f) { return field(f, vals || {}); }).join('') + '</div>'; }
  function collect(form) { var o = {}; new FormData(form).forEach(function (v, k) { o[k] = typeof v === 'string' ? v.trim() : v; }); return o; }
  function showErrors(form, e) {
    form.querySelectorAll('.bad').forEach(function (l) { l.classList.remove('bad'); l.querySelector('.err').textContent = ''; });
    var first = null; Object.keys(e.errors || {}).forEach(function (k) { var l = form.querySelector('[data-f="' + k + '"]'); if (l) { l.classList.add('bad'); l.querySelector('.err').textContent = e.errors[k]; first = first || l; } });
    if (first) first.scrollIntoView({ block: 'center' });
  }
  function modal(html, wide) {
    var m = document.createElement('div'); m.className = 'fp-modal'; m.innerHTML = '<div class="fp-box"' + (wide ? ' style="max-width:1000px"' : '') + '>' + html + '</div>';
    m.addEventListener('mousedown', function (e) { if (e.target === m) m.remove(); }); document.body.appendChild(m); m.close = function () { m.remove(); }; return m;
  }
  /** Form dialog; onSave(values) returns a promise. Prevents double submit, shows field errors. */
  function formDialog(title, fs, vals, onSave, label) {
    var m = modal('<h2>' + esc(title) + '</h2><form novalidate>' + fields(fs, vals) + '<div style="margin-top:16px;display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn" data-x>Cancel</button><button class="btn btn-primary" type="submit">' + esc(label || 'Save') + '</button></div></form>');
    var f = $('form', m), b = $('[type=submit]', m); $('[data-x]', m).onclick = m.close;
    f.addEventListener('submit', function (ev) {
      ev.preventDefault(); if (b.disabled) return; b.disabled = true; var t = b.textContent; b.textContent = 'Saving…';
      Promise.resolve(onSave(collect(f))).then(function () { m.close(); }).catch(function (e) { showErrors(f, e); fail(e); b.disabled = false; b.textContent = t; });
    });
    return m;
  }
  /** Confirmation dialog, optional mandatory reason. */
  function confirmBox(msg, o) {
    o = o || {};
    return new Promise(function (res) {
      var m = modal('<h2>' + esc(o.title || 'Please confirm') + '</h2><p>' + esc(msg) + '</p>' + (o.reason ? '<div class="fp-f"><label class="full">' + esc(o.reason) + ' *<textarea id="fp-r"></textarea><span class="err" id="fp-re"></span></label></div>' : '') + '<div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end"><button class="btn" data-n>Cancel</button><button class="btn btn-primary" data-y>' + esc(o.ok || 'Confirm') + '</button></div>');
      $('[data-n]', m).onclick = function () { m.close(); res(null); };
      $('[data-y]', m).onclick = function () { var r = o.reason ? $('#fp-r', m).value.trim() : ''; if (o.reason && !r) { $('#fp-re', m).textContent = 'A reason is required.'; return; } m.close(); res({ reason: r }); };
    });
  }
  function act(promise, ok, after) { return promise.then(function (r) { toast(ok); if (after) return after(r); }).catch(fail); }
  function table(cols, rows, empty) {
    if (!rows || !rows.length) return '<div class="fp-empty">' + esc(empty || 'No records found.') + '</div>';
    return '<div style="overflow:auto"><table class="fp-tbl"><thead><tr>' + cols.map(function (c) { return '<th>' + esc(c.h) + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.map(function (r, i) { return '<tr>' + cols.map(function (c) { return '<td>' + c.f(r, i) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
  }
  var btn = function (cls, label, extra) { return '<button class="btn btn-sm ' + cls + '" style="padding:4px 10px;font-size:12.5px;margin:1px" ' + extra + '>' + esc(label) + '</button>'; };
  var kpis = function (a) { return '<div class="fp-kpis">' + a.map(function (k) { return '<div class="fp-kpi"><b>' + esc(k[1]) + '</b><span>' + esc(k[0]) + '</span></div>'; }).join('') + '</div>'; };
  var chartN = 0, PAL = ['#1765C0', '#F5B800', '#2E9E5B', '#7A4FD0', '#2BA8D8', '#D9468F', '#E07B2F', '#6B7A90'];
  function bars(items, title, kind) {
    if (window.Chart) {
      var cid = 'fpc' + (++chartN); setTimeout(function () {
        var c = document.getElementById(cid); if (!c || !items.length) return;
        new window.Chart(c, { type: kind || 'bar', data: { labels: items.map(function (i) { return i.label; }), datasets: [{ data: items.map(function (i) { return i.value; }), backgroundColor: kind === 'doughnut' ? PAL : '#1765C0', borderRadius: 4 }] },
          options: { maintainAspectRatio: false, plugins: { legend: { display: kind === 'doughnut', position: 'bottom' } }, scales: kind === 'doughnut' ? {} : { y: { beginAtZero: true, ticks: { precision: 0 } } } } });
      }, 0);
      return '<div class="fp-card"><h3>' + esc(title) + '</h3>' + (items.length ? '<div style="height:240px"><canvas id="' + cid + '"></canvas></div>' : '<div class="fp-empty">No data yet.</div>') + '</div>';
    }
    var max = Math.max.apply(null, items.map(function (i) { return i.value; }).concat([1]));
    return '<div class="fp-card"><h3>' + esc(title) + '</h3>' + (items.length ? items.map(function (i) { return '<div class="fp-bar-row"><span class="lbl" title="' + esc(i.label) + '">' + esc(i.label) + '</span><span class="b"><i style="width:' + (i.value / max * 100) + '%"></i></span><b>' + i.value + '</b></div>'; }).join('') : '<div class="fp-empty">No data yet.</div>') + '</div>';
  }
  function pager(el, d, go) {
    el.innerHTML = '<span>' + d.total + ' record(s) · page ' + d.page + ' of ' + d.pages + '</span>' + btn('', 'Prev', (d.page <= 1 ? 'disabled' : '') + ' data-p="-1"') + btn('', 'Next', (d.page >= d.pages ? 'disabled' : '') + ' data-p="1"');
    el.querySelectorAll('[data-p]').forEach(function (b) { b.onclick = function () { go(d.page + Number(b.dataset.p)); }; });
  }
  function onClick(scope, sel, fn) { scope.querySelectorAll(sel).forEach(function (b) { b.onclick = function () { fn(b, b.dataset); }; }); }
  function setActions(html) { var a = $('#fp-actions'); if (a) a.innerHTML = html; }
  function transporterPicker(cur, nextSlug) {
    return '<div class="fp-bar"><select id="fp-tp">' + opts(REF.transporters.map(function (t) { return { v: t.id, l: t.code + ' · ' + t.name }; }), cur, 'Select a transporter…') + '</select></div>';
  }
  function bindPicker(slug) { var s = $('#fp-tp'); if (s) s.onchange = function () { location.href = link(slug, s.value); }; }
  var tOpts = function () { return REF.transporters.map(function (t) { return { v: t.id, l: t.code + ' · ' + t.name }; }); };
  function csv(name, head, rows) {
    var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
    var b = new Blob([[head].concat(rows).map(function (r) { return r.map(q).join(','); }).join('\r\n')], { type: 'text/csv' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  /* ---------- Documents panel (upload / preview / download / verify) ---------- */
  function docsPanel(host, type, id, docs, types, reload, opt) {
    opt = opt || {};
    host.innerHTML = '<div class="fp-card"><h3>Documents</h3>' + table([
      { h: 'Type', f: function (d) { return esc(d.doc_type); } }, { h: 'File', f: function (d) { return esc(d.filename) + '<br><small>' + Math.round(d.size / 1024) + ' KB</small>'; } },
      { h: 'Status', f: function (d) { return pill(d.status) + (d.reject_reason ? '<br><small>' + esc(d.reject_reason) + '</small>' : ''); } }, { h: 'Expires', f: function (d) { return d10(d.expires_on); } },
      { h: 'Actions', f: function (d) {
        return '<a class="btn btn-sm" style="padding:4px 10px;font-size:12.5px" target="_blank" rel="noopener" href="' + BASE + '/documents/' + d.id + '/file">Preview</a> <a class="btn btn-sm" style="padding:4px 10px;font-size:12.5px" href="' + BASE + '/documents/' + d.id + '/file?download=1">Download</a>' +
          (opt.verify ? btn('', 'Verify', 'data-dv="Verified" data-id="' + d.id + '"') + btn('', 'Reject', 'data-dv="Rejected" data-id="' + d.id + '"') + btn('', 'Need more', 'data-dv="Additional Required" data-id="' + d.id + '"') + btn('', 'Mark pending', 'data-dv="Pending Verification" data-id="' + d.id + '"') : '') + btn('', 'Delete', 'data-dd="' + d.id + '"');
      } }], docs, opt.appCount ? 'No admin-uploaded documents (see Transporter app documents below).' : 'No documents uploaded yet.') +
      '<form id="fp-up" style="margin-top:12px" class="fp-bar"><select name="doc_type">' + opts(types, '', false) + '</select><input type="file" name="file" required accept=".pdf,.jpg,.jpeg,.png,.doc,.docx,.xlsx"><input type="date" name="expires_on" title="Expiry date (optional)"><button class="btn btn-primary">Upload</button></form><small style="color:#6b7a90">PDF, JPG, PNG, DOC, DOCX or XLSX · max 10 MB</small></div>';
    $('#fp-up', host).onsubmit = function (ev) {
      ev.preventDefault(); var f = ev.target, b = $('button', f); if (b.disabled) return; var fd = new FormData(f); fd.append('owner_type', type); fd.append('owner_id', id); fd.append('_token', TOKEN);
      b.disabled = true; b.textContent = 'Uploading…'; act(api('POST', '/documents', fd, true), 'Document uploaded.', reload).then(function () { b.disabled = false; b.textContent = 'Upload'; });
    };
    onClick(host, '[data-dd]', function (b) { confirmBox('Delete this document?', { ok: 'Delete' }).then(function (c) { if (c) act(api('DELETE', '/documents/' + b.dataset.dd), 'Document deleted.', reload); }); });
    onClick(host, '[data-dv]', function (b) {
      var st = b.dataset.dv, need = st === 'Rejected' || st === 'Additional Required';
      (need ? confirmBox('Tell the transporter why.', { reason: 'Reason', ok: st }) : Promise.resolve({})).then(function (c) { if (c) act(api('PATCH', '/documents/' + b.dataset.id, { status: st, reason: c.reason }), 'Document marked ' + st + '.', reload); });
    });
  }

  /* ---------- 1. Transporter Directory ---------- */
  function directory() {
    var st = { page: 1, size: 10, sort: 'date', dir: 'desc' };
    setActions('<button class="btn" id="fp-exp">Export CSV</button> <button class="btn" id="fp-pdf">Export PDF</button> <a class="btn btn-primary" href="' + link('transporter-onboarding') + '">+ Register Transporter</a>');
    var geo = REF.geo, uniq = function (k) { return geo.map(function (g) { return g[k]; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; }); };
    root.innerHTML = '<div id="k"></div><div class="fp-bar"><input id="q" placeholder="Search name, company, phone, email, ID" style="min-width:260px">' +
      '<select id="status">' + opts(['Active', 'Inactive', 'Pending', 'Suspended', 'Verified'], '', 'All statuses') + '</select><select id="country">' + opts(uniq('country'), '', 'All countries') + '</select><select id="state">' + opts(uniq('state'), '', 'All states') + '</select><select id="city">' + opts(uniq('city'), '', 'All cities') + '</select>' +
      '<label>From <input type="date" id="from"></label><label>To <input type="date" id="to"></label>' +
      '<select id="sort">' + opts([{ v: 'date', l: 'Sort: Registration date' }, { v: 'name', l: 'Sort: Name' }, { v: 'status', l: 'Sort: Status' }, { v: 'performance', l: 'Sort: Performance' }], 'date', false) + '</select><select id="dir">' + opts([{ v: 'desc', l: 'Desc' }, { v: 'asc', l: 'Asc' }], 'desc', false) + '</select><select id="size">' + opts([10, 25, 50, 100], 10, false) + '</select></div><div class="fp-card" id="list"></div><div class="fp-pg" id="pg"></div>';
    var ids = ['q', 'status', 'country', 'state', 'city', 'from', 'to', 'sort', 'dir', 'size'], t;
    ids.forEach(function (i) { $('#' + i).oninput = function () { clearTimeout(t); t = setTimeout(function () { st.page = 1; load(); }, i === 'q' ? 350 : 0); }; });
    function params(extra) { var o = { page: st.page }; ids.forEach(function (i) { o[i] = $('#' + i).value; }); return qstr(Object.assign(o, extra || {})); }
    function load() {
      $('#list').innerHTML = '<div class="fp-load">Loading…</div>';
      api('GET', '/transporters?' + params()).then(function (d) {
        var k = d.kpis || {}; $('#k').innerHTML = kpis([['Total Transporters', k.total || 0], ['Active', k.active || 0], ['Pending Onboarding', k.pending || 0], ['KYC Verified', k.verified || 0], ['Suspended', k.suspended || 0]]);
        $('#list').innerHTML = table([
          { h: 'ID', f: function (r) { return esc(r.code); } }, { h: 'Transporter', f: function (r) { return '<b>' + esc(r.name) + '</b><br><small>' + esc(r.company_name || r.transporter_type) + '</small>'; } },
          { h: 'Contact', f: function (r) { return esc(r.phone || '') + '<br><small>' + esc(r.email || '') + '</small>'; } }, { h: 'Location', f: function (r) { return esc([r.city, r.state, r.country].filter(Boolean).join(', ') || '—'); } },
          { h: 'Status', f: function (r) { return pill(r.status) + '<br><small>' + esc(r.onboarding_status) + '</small>'; } }, { h: 'KYC', f: function (r) { return pill(r.kyc_status); } },
          { h: 'Fleet', f: function (r) { return r.vehicles + ' veh · ' + r.drivers + ' drv'; } }, { h: 'Rating', f: function (r) { return r.rating ? r.rating + ' ★' : '—'; } },
          { h: 'Registered', f: function (r) { return d10(r.registered_on); } },
          { h: 'Actions', f: function (r) {
            var a = '<a class="btn btn-sm" style="padding:4px 10px;font-size:12.5px" href="' + link('transporter-profile', r.id) + '">View</a> <a class="btn btn-sm" style="padding:4px 10px;font-size:12.5px" href="' + link('transporter-onboarding', r.id) + '">Edit</a>';
            if (r.onboarding_status === 'Draft') return a + btn('', 'Delete', 'data-a="delete" data-id="' + r.id + '" data-n="' + esc(r.name) + '"');
            if (r.status === 'Suspended') a += btn('', 'Reactivate', 'data-a="Active" data-id="' + r.id + '"'); else if (r.status === 'Active') a += btn('', 'Deactivate', 'data-a="Inactive" data-id="' + r.id + '"') + btn('', 'Suspend', 'data-a="Suspended" data-id="' + r.id + '"'); else if (r.status === 'Inactive' && r.onboarding_status === 'Approved') a += btn('', 'Activate', 'data-a="Active" data-id="' + r.id + '"');
            return a + btn('', 'Delete', 'data-a="delete" data-id="' + r.id + '" data-n="' + esc(r.name) + '"');
          } }], d.rows, 'No transporters match your filters. Register one to get started.');
        pager($('#pg'), d, function (p) { st.page = p; load(); });
        onClick($('#list'), '[data-a]', function (b, ds) {
          if (ds.a === 'delete') return confirmBox('Delete ' + ds.n + '? This cannot be undone and is blocked while vehicles, drivers, active contracts or dispatches exist.', { ok: 'Delete', title: 'Delete transporter' }).then(function (c) { if (c) act(api('DELETE', '/transporters/' + ds.id), 'Transporter deleted.', load); });
          var need = ds.a !== 'Active'; (need ? confirmBox('Change status to ' + ds.a + '.', { reason: 'Reason', ok: ds.a }) : confirmBox('Activate this transporter?')).then(function (c) { if (c) act(api('POST', '/transporters/' + ds.id + '/status', { status: ds.a, reason: c.reason }), 'Status updated.', load); });
        });
      }).catch(function (e) { $('#list').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    var exp = function (fmt) { var b = ids.reduce(function (o, i) { o[i] = $('#' + i).value; return o; }, {}); delete b.size; delete b.sort; delete b.dir; b.sort = $('#sort').value; b.dir = $('#dir').value; window.location = BASE + '/transporters/export/' + fmt + '?' + qstr(b); };
    $('#fp-exp').onclick = function () { exp('csv'); }; $('#fp-pdf').onclick = function () { exp('pdf'); };
    load();
  }

  /* ---------- 2. Registration & Onboarding (6-step wizard, drafts) ---------- */
  var STEPS = ['Basic Information', 'Business Information', 'Operational Information', 'Bank Information', 'Documents', 'Review & Submit'];
  var SF = [
    [{ n: 'transporter_type', l: 'Transporter Type', t: 'select', o: ['Company', 'Individual'], req: 1 }, { n: 'name', l: 'Transporter Name', req: 1 }, { n: 'company_name', l: 'Company Name', hint: 'Required for companies' }, { n: 'contact_person', l: 'Contact Person', req: 1 }, { n: 'email', l: 'Email Address', t: 'email', req: 1 }, { n: 'phone', l: 'Mobile Number', req: 1 }, { n: 'alt_phone', l: 'Alternate Mobile Number' }, { n: 'website', l: 'Website', ph: 'https://' }],
    [{ n: 'business_reg_no', l: 'Business Registration Number', req: 1 }, { n: 'business_type', l: 'Business Type', t: 'select', o: ['Sole Proprietorship', 'Partnership', 'Private Limited', 'Public Limited', 'Cooperative', 'Other'], req: 1 }, { n: 'gst_no', l: 'GST Number' }, { n: 'pan_no', l: 'PAN Number' }, { n: 'tax_id', l: 'Tax Identification Number' }, { n: 'address', l: 'Business Address', t: 'textarea', full: 1, req: 1 }, { n: 'country', l: 'Country', t: 'select', req: 1 }, { n: 'state', l: 'State', t: 'select', req: 1 }, { n: 'city', l: 'City', t: 'select', req: 1 }, { n: 'postal_code', l: 'Postal Code', req: 1 }],
    [{ n: 'service_areas', l: 'Service Areas', req: 1, full: 1, hint: 'Comma-separated, e.g. Douala, Yaoundé, Libreville' }, { n: 'transport_categories', l: 'Transport Categories', req: 1, full: 1, hint: 'e.g. General Cargo, Refrigerated, Hazardous' }, { n: 'vehicle_types', l: 'Available Vehicle Types', full: 1, hint: 'e.g. Flatbed, Box Truck, Tanker' }, { n: 'fleet_size', l: 'Fleet Size', t: 'number' }, { n: 'operating_locations', l: 'Operating Locations' }, { n: 'years_experience', l: 'Years of Experience', t: 'number' }, { n: 'capacity', l: 'Transport Capacity', ph: 'e.g. 500 tonnes / month' }],
    [{ n: 'bank_holder', l: 'Account Holder Name', req: 1 }, { n: 'bank_name', l: 'Bank Name', req: 1 }, { n: 'bank_account', l: 'Account Number', req: 1 }, { n: 'bank_code', l: 'IFSC / SWIFT Code', req: 1 }, { n: 'bank_branch', l: 'Branch Name' }]
  ];
  function onboarding() {
    var id = Number(QS.get('id')) || null, data = { transporter_type: 'Company' }, step = 1, doneSteps = {};
    function start() {
      if (!id) return draw();
      api('GET', '/transporters/' + id).then(function (t) {
        var p = t.profile || {}; data = Object.assign({}, t, p); if (p.business_type_label) { var bo = SF[1][1].o; var hit = bo.filter(function (x) { return String(x).toLowerCase() === String(p.business_type_label).toLowerCase(); })[0]; if (!hit) bo.push(p.business_type_label); data.business_type = hit || p.business_type_label; } if (t.onboarding_status !== 'Draft') step = 1; else step = Math.min(6, t.reg_step || 1); data.id = id; draw();
      }).catch(function (e) { root.innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    function geoField(f) {
      var g = REF.geo, v = data;
      var u = function (k, where) { return g.filter(function (x) { return !where || Object.keys(where).every(function (w) { return x[w] === where[w]; }); }).map(function (x) { return x[k]; }).filter(function (a, i, arr) { return a && arr.indexOf(a) === i; }); };
      var list = f.n === 'country' ? u('country') : f.n === 'state' ? u('state', v.country ? { country: v.country } : null) : u('city', Object.assign({}, v.country ? { country: v.country } : {}, v.state ? { state: v.state } : {}));
      if (v[f.n] && list.indexOf(v[f.n]) < 0) list.push(v[f.n]);
      return '<label data-f="' + f.n + '">' + esc(f.l) + ' *<input name="' + f.n + '" list="dl-' + f.n + '" value="' + esc(v[f.n] || '') + '" autocomplete="off"><datalist id="dl-' + f.n + '">' + list.map(function (x) { return '<option value="' + esc(x) + '">'; }).join('') + '</datalist><span class="err"></span><small style="font-weight:400;color:#6b7a90">Pick a known value or type a new one</small></label>';
    }
    function stepForm() {
      return '<form novalidate><div class="fp-f">' + SF[step - 1].map(function (f) { return ['country', 'state', 'city'].indexOf(f.n) >= 0 ? geoField(f) : field(f, data); }).join('') + '</div></form>';
    }
    function review() {
      var all = [].concat.apply([], SF), rows = all.map(function (f) { var v = data[f.n]; if (f.n === 'bank_account' && v) v = String(v).replace(/.(?=.{4})/g, '•'); return '<dt>' + esc(f.l) + '</dt><dd>' + esc(Array.isArray(v) ? v.join(', ') : v || '—') + '</dd>'; }).join('');
      return '<div class="fp-card"><h3>Review your application</h3><dl class="fp-kv">' + rows + '</dl></div><div class="fp-card"><h3>Documents</h3><div id="docs"></div></div>';
    }
    function draw() {
      var pct = Math.round(((step - 1) / 6) * 100);
      root.innerHTML = '<div class="fp-card"><b>' + (id ? 'Transporter ' + esc(data.code || '') + (data.onboarding_status && data.onboarding_status !== 'Draft' ? ' · editing registered record' : ' · draft') : 'New registration') + '</b><div class="fp-prog"><i style="width:' + pct + '%"></i></div><div class="fp-steps">' + STEPS.map(function (s, i) { return '<button data-s="' + (i + 1) + '" class="' + (step === i + 1 ? 'on' : step > i + 1 ? 'done' : '') + '">' + (i + 1) + '. ' + s + '</button>'; }).join('') + '</div>' +
        (step <= 4 ? stepForm() : step === 5 ? '<div id="docs"></div>' : review()) +
        '<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between"><div>' + (step > 1 ? '<button class="btn" id="back">← Back</button>' : '') + '</div><div style="display:flex;gap:8px"><button class="btn" id="draft">Save draft</button>' + (step < 6 ? '<button class="btn btn-primary" id="next">Save & continue →</button>' : '<button class="btn btn-primary" id="submit">' + (data.onboarding_status && data.onboarding_status !== 'Draft' ? 'Save changes' : 'Submit registration') + '</button>') + '</div></div></div>' +
        '<h3 style="margin-top:24px">Applications</h3><div class="fp-card" id="apps"></div>';
      onClick(root, '[data-s]', function (b) { grab(); if (Number(b.dataset.s) >= 5 && !id) { save(false, Number(b.dataset.s)); } else { step = Number(b.dataset.s); draw(); } });
      var bk = $('#back'); if (bk) bk.onclick = function () { grab(); step--; draw(); };
      $('#draft').onclick = function () { save(false); }; var nx = $('#next'); if (nx) nx.onclick = function () { save(false, step + 1); };
      var sb = $('#submit'); if (sb) sb.onclick = function () { save(true); };
      if (step === 5 || step === 6) docsStep();
      apps();
    }
    function grab() { var f = $('form', root); if (f) Object.assign(data, collect(f)); }
    function docsStep() {
      var h = $('#docs'); if (!id) { h.innerHTML = '<div class="fp-card fp-empty">Save the draft first (use “Save draft”) to upload documents.</div>'; return; }
      var reload = function () { api('GET', '/transporters/' + id).then(function (t) { docsPanel(h, 'transporter', id, t.documents, REF.docTypes.transporter, reload); }); }; reload();
    }
    function save(submit, goto) {
      grab(); var body = Object.assign({}, data, { reg_step: goto ? Math.max(goto - 1, 1) : step, submit: submit ? true : undefined });
      ['service_areas', 'transport_categories', 'vehicle_types'].forEach(function (k) { if (Array.isArray(body[k])) body[k] = body[k].join(','); });
      var b = $(submit ? '#submit' : '#next') || $('#draft'); if (b) { if (b.disabled) return; b.disabled = true; }
      var wasRegistered = data.onboarding_status && data.onboarding_status !== 'Draft';
      api(id ? 'PUT' : 'POST', '/transporters' + (id ? '/' + id : ''), body).then(function (t) {
        id = t.id; Object.assign(data, t, t.profile || {}); history.replaceState(null, '', link('transporter-onboarding', id));
        if (submit) { toast(wasRegistered ? 'Changes saved.' : 'Registration submitted. ID ' + t.code + ' · status Pending.'); setTimeout(function () { location.href = link('transporter-profile', id); }, 900); return; }
        toast(goto ? 'Saved.' : 'Draft saved.'); if (goto) step = goto; draw();
      }).catch(function (e) {
        if (b) b.disabled = false; var errs = e.errors || {}, keys = Object.keys(errs);
        if (!keys.length) return fail(e);
        if (errs.documents) { step = 5; draw(); return toast(errs.documents, true); }
        var onCur = step <= 4 && keys.some(function (k) { return SF[step - 1].some(function (f) { return f.n === k; }); });
        if (!onCur) { for (var i = 0; i < 4; i++) if (keys.some(function (k) { return SF[i].some(function (f) { return f.n === k; }); })) { step = i + 1; break; } draw(); }
        var fm = $('form', root); if (fm) showErrors(fm, e);
        toast(errs[keys[0]] + (keys.length > 1 ? ' (+' + (keys.length - 1) + ' more field(s) to complete)' : ''), true);
      });
    }
    function apps() {
      api('GET', '/transporters?' + qstr({ drafts: 1, size: 100, sort: 'id' })).then(function (d) {
        var rows = d.rows.filter(function (r) { return r.onboarding_status !== 'Approved'; });
        $('#apps').innerHTML = table([{ h: 'ID', f: function (r) { return esc(r.code); } }, { h: 'Name', f: function (r) { return esc(r.name); } }, { h: 'Progress', f: function (r) { return r.progress_label ? esc(r.progress_label) : r.onboarding_status === 'Draft' ? 'Step ' + (r.reg_step || 1) + ' of 6' : 'Submitted'; } }, { h: 'Onboarding', f: function (r) { return pill(r.onboarding_status); } },
          { h: 'Actions', f: function (r) { return '<a class="btn btn-sm" style="padding:4px 10px;font-size:12.5px" href="' + link('transporter-onboarding', r.id) + '">' + (r.onboarding_status === 'Draft' ? 'Resume' : 'Edit') + '</a>' + (r.onboarding_status === 'Pending' ? btn('', 'Approve', 'data-d="approve" data-id="' + r.id + '"') + btn('', 'Reject', 'data-d="reject" data-id="' + r.id + '"') : ''); } }], rows, 'No drafts or pending applications.');
        onClick($('#apps'), '[data-d]', function (b, ds) {
          (ds.d === 'reject' ? confirmBox('Reject this application?', { reason: 'Rejection reason', ok: 'Reject' }) : confirmBox('Approve and activate this transporter? KYC must still be completed separately.')).then(function (c) { if (c) act(api('POST', '/transporters/' + ds.id + '/onboarding', { decision: ds.d, reason: c.reason }), 'Application ' + (ds.d === 'reject' ? 'rejected' : 'approved') + '.', apps); });
        });
      });
    }
    start();
  }

  /* ---------- 3. Business Profile ---------- */
  function profile() {
    var id = Number(QS.get('id')); if (!id) { root.innerHTML = '<div class="fp-card">' + transporterPicker('') + '<div class="fp-empty">Select a transporter to view its business profile, or open one from the <a href="' + link('transporter-directory') + '">directory</a>.</div></div>'; bindPicker('transporter-profile'); return; }
    var tab = 'Overview';
    function load() {
      api('GET', '/transporters/' + id + '/profile').then(function (d) { draw(d); }).catch(function (e) { root.innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    document.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-lanes]'); if (!b) return;
      var txt = window.prompt('Preferred lanes, one per line. Use "Delhi <-> Mumbai" for both ways, "Delhi -> Mumbai" for one way.', b.getAttribute('data-cur') || ''); if (txt === null) return;
      var lanes = txt.split(/\n/).map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) { var both = l.indexOf('<->') >= 0 || l.indexOf('↔') >= 0; var parts = l.split(/<->|->|↔|→/); return { origin_city: (parts[0] || '').trim(), destination_city: (parts[1] || '').trim(), both_ways: both }; });
      api('PUT', '/transporters/' + b.getAttribute('data-lanes') + '/lanes', { lanes: lanes }).then(function () { location.reload(); }, function (err) { alert(err.message); });
    });
    function mapPin(lat, lng) { if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) return '<span style="color:#6b7a90">No pin saved</span>'; var d = 0.005; var bbox = [lng - d, lat - d, +lng + d, +lat + d].join('%2C'); return '<iframe title="Map pin" loading="lazy" style="width:100%;height:160px;border:0;border-radius:8px" src="https://www.openstreetmap.org/export/embed.html?bbox=' + bbox + '&layer=mapnik&marker=' + lat + '%2C' + lng + '"></iframe><a target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lng + '#map=17/' + lat + '/' + lng + '">Open map · ' + Number(lat).toFixed(5) + ', ' + Number(lng).toFixed(5) + '</a>'; }
    function kv(a) { return '<dl class="fp-kv">' + a.map(function (x) { return '<dt>' + esc(x[0]) + '</dt><dd>' + (x[2] ? x[1] : esc(x[1] == null || x[1] === '' ? '—' : x[1])) + '</dd>'; }).join('') + '</dl>'; }
    function draw(d) {
      var t = d.transporter, p = t.profile || {}, perf = d.performance, isChad = ['TD', 'CHAD'].includes(String(t.country || '').toUpperCase());
      setActions('<a class="btn" href="' + link('transporter-kyc', id) + '">KYC</a> <a class="btn btn-primary" href="' + link('transporter-onboarding', id) + '">Edit Profile</a>');
      var tabs = ['Overview', 'Fleet', 'Drivers', 'Contract & Commission', 'Documents', 'Wallet', 'Performance', 'Activity'];
      var body = {
        Overview: '<div class="fp-grid"><div class="fp-card"><h3>Business details</h3>' + kv([['Type', t.transporter_type], ['Company', t.company_name], [({ India: 'Registration No. / Udyam', IN: 'Registration No. / Udyam', Chad: 'Registration No. / RCCM', TD: 'Registration No. / RCCM' })[t.country] || 'Registration No.', p.business_reg_no], ['Business type', p.business_type_label || p.business_type], [isChad ? 'NIU / NIF' : 'GST', p.gst_no || p.tax_id], ...(isChad ? [['RCCM', p.business_reg_no]] : [['PAN', p.pan_no]]), ['Experience', p.years_experience ? p.years_experience + ' yrs' : ''], ['Capacity', p.capacity != null && p.capacity !== '' && !isNaN(p.capacity) ? p.capacity + ' t' : p.capacity], ['Registered', d10(p.signup_created_at)], ['Phone verified (Firebase)', p.firebase_verified_at ? 'Yes · ' + d10(p.firebase_verified_at) : (p.phone_verified_at ? 'Phone verified by code · ' + d10(p.phone_verified_at) : 'No')]]) + '</div>' +
          '<div class="fp-card"><h3>Contact & address</h3>' + kv([['Contact person', t.contact_person], ['Representative', p.representative ? p.representative.name + (p.representative.position ? ' · ' + p.representative.position : '') : ''], ['Representative ID', p.representative ? (p.representative.id_type || '') + ' ' + (p.representative.id_number || '') : ''], ['Email', t.email], ['Account mobile', t.account_phone], ['Business phone', t.phone], ['Alt. mobile', t.alt_phone], ['Website', t.website], ['Address', t.address], ['Building', t.building], ['Landmark', t.landmark], ['City', t.city], ['State', t.state], ['Country', isChad ? 'Chad' : t.country], ['Postal code (PIN)', t.postal_code], ['Map pin', mapPin(t.lat, t.lng) + (p.pin_warning ? '<div style="margin-top:6px;padding:8px 10px;border-radius:8px;background:#fff3d6;color:#8a5b00;font-size:12.5px">⚠ ' + esc(p.pin_warning) + '</div>' : ''), 1]]) + '</div>' +
          '<div class="fp-card"><h3>Operations</h3>' + kv([['Service areas / coverage', (p.service_areas || []).join(', ') || p.operating_coverage], ['Categories', (p.transport_categories || []).join(', ')], ['Vehicle types', (p.vehicle_types || []).join(', ')], ['Declared fleet', p.fleet_size], ['Operating locations', Array.isArray(p.operating_locations) ? p.operating_locations.join(', ') : p.operating_locations], ['Preferred lanes', esc((p.preferred_lanes || []).map(function (x) { return x.origin_city + (x.both_ways ? ' ↔ ' : ' → ') + x.destination_city; }).join(', ') || '—') + ' <button type="button" class="btn btn-sm" data-lanes="' + t.id + '" data-cur="' + esc((p.preferred_lanes || []).map(function (x) { return x.origin_city + (x.both_ways ? ' <-> ' : ' -> ') + x.destination_city; }).join('\n')) + '">Edit</button>', 1], ['Payment preferences', p.payment_preferences ? [p.payment_preferences.payout_method, p.payment_preferences.frequency, p.payment_preferences.auto_invoice ? 'Auto invoice' : '', p.payment_preferences.attach_invoice ? 'Attach invoice' : ''].filter(Boolean).join(' · ') : '']]) + '</div>' +
          '<div class="fp-card"><h3>Bank & payout</h3>' + kv([['Holder', p.bank_holder], ['Bank', p.bank_name], ['Account', p.bank_account], ['Mobile Money payout', (p.payout_accounts || []).filter(function (x) { return x.type === 'mobile_money'; }).map(function (x) { return (x.provider_label || x.provider || '') + ' ' + (x.account_number || ''); }).join(', ')], ['Code', p.bank_code], ['Branch', p.bank_branch]]) + '<h4 style="margin:12px 0 6px">Payout accounts</h4>' + table([{ h: 'Account', f: function (a) { return esc((a.bank_label || a.provider_label || a.type || '') + ' ' + (a.account_number || '')); } }, { h: 'Verification', f: function (a) { return pill(a.verification); } }, { h: '', f: function (a) { var rv = '<button class="btn" data-rv="' + a.id + '" title="Logged in the audit trail">Reveal</button> '; return rv + (a.verification === 'verified' ? '<button class="btn" data-po="failed" data-id="' + a.id + '">Reject</button>' : '<button class="btn btn-primary" data-po="verified" data-id="' + a.id + '">Verify</button> <button class="btn" data-po="failed" data-id="' + a.id + '">Reject</button>'); } }], p.payout_accounts || [], 'No payout accounts saved in the Transporter app.') + '</div></div>',
        Fleet: '<div class="fp-card"><h3>Vehicles (' + d.vehicles.length + ')</h3>' + table([{ h: 'ID', f: function (v) { return esc(v.code); } }, { h: 'Plate', f: function (v) { return esc(v.plate); } }, { h: 'Type', f: function (v) { return esc(v.type); } }, { h: 'Status', f: function (v) { return pill(v.status); } }, { h: 'Verification', f: function (v) { return pill(v.verification_status); } }, { h: 'Insurance expiry', f: function (v) { return d10(v.insurance_expiry); } }], d.vehicles, 'No vehicles registered for this transporter.') + '<p><a class="btn btn-primary" href="' + link('vehicle-directory') + '?transporter_id=' + id + '">Manage vehicles</a></p></div>',
        Drivers: '<div class="fp-card"><h3>Drivers (' + d.drivers.length + ')</h3>' + table([{ h: 'ID', f: function (v) { return esc(v.code); } }, { h: 'Name', f: function (v) { return esc(v.name); } }, { h: 'Phone', f: function (v) { return esc(v.phone); } }, { h: 'Status', f: function (v) { return pill(v.status); } }, { h: 'Licence expiry', f: function (v) { return d10(v.licence_expiry); } }], d.drivers, 'No drivers registered.') + '<p><a class="btn btn-primary" href="' + link('driver-directory') + '?transporter_id=' + id + '">Manage drivers</a></p></div>',
        'Contract & Commission': '<div class="fp-card"><h3>Contracts</h3>' + table([{ h: 'No.', f: function (c) { return esc(c.number); } }, { h: 'Period', f: function (c) { return d10(c.start_date) + ' → ' + d10(c.end_date); } }, { h: 'Commission', f: function (c) { return c.commission_type === 'Fixed' ? money(c.fixed_amount) + ' fixed' : c.commission_pct + '%'; } }, { h: 'Status', f: function (c) { return pill(c.status); } }], d.contracts, 'No contracts yet.') + '<h3 style="margin-top:14px">Commission summary</h3>' + table([{ h: 'Status', f: function (c) { return pill(c.status); } }, { h: 'Count', f: function (c) { return c.n; } }, { h: 'Amount', f: function (c) { return money(c.amount); } }], d.commissionSummary, 'No commission transactions yet.') + '<p><a class="btn btn-primary" href="' + link('transporter-contracts') + '?transporter_id=' + id + '">Manage contracts</a></p></div>',
        Documents: '<div id="docs"></div><div class="fp-card"><h3>KYC history</h3>' + table([{ h: 'Date', f: function (k) { return d10(k.created_at); } }, { h: 'Action', f: function (k) { return esc(k.action); } }, { h: 'From → To', f: function (k) { return esc(k.from_status + ' → ' + k.to_status); } }, { h: 'Reason', f: function (k) { return esc(k.reason || ''); } }], d.kycHistory, 'No KYC activity yet.') + '</div>',
        Wallet: '<div class="fp-card"><h3>Transporter app payout accounts</h3>' + table([{ h: 'Method', f: function (a) { return esc(a.bank || a.provider || a.type); } }, { h: 'Account name', f: function (a) { return esc(a.account_name); } }, { h: 'Account', f: function (a) { return esc(a.account_number || '—'); } }, { h: 'Currency', f: function (a) { return esc(a.currency || ''); } }, { h: 'Default', f: function (a) { return a.is_default ? 'Yes' : 'No'; } }, { h: 'Verification', f: function (a) { return pill(a.verification); } }], p.payout_accounts || [], 'No payout accounts saved in the Transporter app.') + '</div><div id="fp-wallet"></div>',
        Performance: '<div class="fp-card"><h3>Performance</h3>' + kpis([['Orders', perf.orders], ['Completed', perf.completed], ['On-time %', perf.onTimePct == null ? 'n/a' : perf.onTimePct + '%'], ['Avg rating', perf.avgRating == null ? 'n/a' : perf.avgRating + ' ★'], ['Complaints', perf.complaints]]) + '<h3>Ratings & reviews</h3>' + table([{ h: 'Date', f: function (r) { return d10(r.created_at); } }, { h: 'Rating', f: function (r) { return r.rating + ' ★'; } }, { h: 'Review', f: function (r) { return esc(r.review || ''); } }, { h: 'By', f: function (r) { return esc(r.rater || ''); } }], d.ratings, 'No ratings yet.') + '<p><a class="btn btn-primary" href="' + link('transporter-performance', id) + '">Full performance & rating</a></p></div>',
        Activity: '<div class="fp-card"><h3>Activity history</h3>' + table([{ h: 'When (local zone)', f: function (a) { return esc(dtZone(a.created_at)); } }, { h: 'Action', f: function (a) { return esc(a.action); } }, { h: 'Detail', f: function (a) { return esc(a.detail || ''); } }], d.activity, 'No activity recorded.') + '</div>'
      }[tab];
      root.innerHTML = '<div class="fp-card"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px"><div><h2 style="margin:0">' + esc(t.name) + '</h2><small>' + esc(t.code) + ' · ' + esc(t.company_name || t.transporter_type) + '</small></div><div><small>Account</small> ' + pill(t.status) + ' <small>Onboarding</small> ' + pill(t.onboarding_status) + ' <small>KYC</small> ' + pill(t.kyc_status || 'Not Submitted') + '</div></div>' +
        (t.status_reason && t.status !== 'Active' ? '<p style="color:#b42318">Reason: ' + esc(t.status_reason) + '</p>' : '') + (t.kyc_status !== 'Approved' ? '<p style="color:#8a5b00">KYC is ' + esc(t.kyc_status) + ' — this transporter is not verified.</p>' : '') + '</div>' +
        '<div class="fp-tabs">' + tabs.map(function (x) { return '<button data-t="' + x + '" class="' + (x === tab ? 'on' : '') + '">' + x + '</button>'; }).join('') + '</div>' + body;
      onClick(root, '[data-t]', function (b) { tab = b.dataset.t; draw(d); });
      onClick(root, '[data-rv]', function (b) {
        confirmBox('Reveal the full account number? This use is logged with your name.', { reason: 'Purpose (e.g. payout reference)', ok: 'Reveal' }).then(function (c) { if (!c) return; api('POST', '/transporters/' + id + '/payout-accounts/' + b.dataset.rv + '/reveal', { purpose: c.reason }).then(function (r) { modal('<h2>Account number</h2><p style="font-size:18px;letter-spacing:1px"><b>' + esc(r.account_number || '—') + '</b></p>' + (r.ifsc ? '<p>IFSC: ' + esc(r.ifsc) + '</p>' : '') + '<small>This view was recorded in the audit log.</small>'); }).catch(fail); });
      });
      onClick(root, '[data-po]', function (b) {
        var u = '/transporters/' + id + '/payout-accounts/' + b.dataset.id, ok = b.dataset.po === 'verified';
        (ok ? confirmBox('Mark this payout account as verified? The partner is notified.', { ok: 'Verify' }) : confirmBox('Reject this payout account.', { reason: 'Reason shown to the partner', ok: 'Reject' })).then(function (c) { if (c) act(api('PATCH', u, { decision: ok ? 'verify' : 'reject', reason: c.reason }), ok ? 'Payout account verified.' : 'Payout account rejected.', load); });
      });
      if (tab === 'Documents') { docsPanel($('#docs'), 'transporter', id, t.documents, REF.docTypes.transporter, load); $('#docs').insertAdjacentHTML('beforeend', '<div class="fp-card"><h3>Transporter app documents</h3>' + table([{ h: 'Type', f: function (x) { return esc(x.name || x.type || 'Document') + (x.legacy ? ' <span class="pill" style="background:#fff3d6;color:#8a5b00">Legacy type</span>' : ''); } }, { h: 'Expiry', f: function (x) { return d10(x.expiry_date); } }, { h: 'Status', f: function (x) { return pill(x.status); } }], p.app_documents || [], 'No app documents submitted.') + '</div>'); }
      if (tab === 'Wallet') { var go = function () { window.AshiaWalletPanel.mount($('#fp-wallet'), { type: 'partner', id: id, token: TOKEN }); }; if (window.AshiaWalletPanel) go(); else { var sc = document.createElement('script'); sc.src = '/wallets/panel.js?v=1'; sc.onload = go; document.head.appendChild(sc); } }
    }
    load();
  }

  /* ---------- 4. KYC & Compliance ---------- */
  function kyc() {
    var id = Number(QS.get('id'));
    if (id) return kycDetail(id);
    var st = { page: 1 };
    root.innerHTML = '<div id="c"></div><div class="fp-bar"><input id="q" placeholder="Search name or ID"><select id="k">' + opts(REF.kyc, '', 'All KYC statuses') + '</select></div><div class="fp-card" id="list"></div><div class="fp-pg" id="pg"></div><h3>Expiry alerts (next 30 days)</h3><div id="al"></div>';
    var t; $('#q').oninput = function () { clearTimeout(t); t = setTimeout(function () { st.page = 1; load(); }, 350); }; $('#k').onchange = function () { st.page = 1; load(); };
    function load() {
      api('GET', '/kyc?' + qstr({ page: st.page, q: $('#q').value, kyc: $('#k').value })).then(function (d) {
        $('#c').innerHTML = kpis(REF.kyc.map(function (s) { var c = d.counts.filter(function (x) { return x.status === s; })[0]; return [s, c ? c.n : 0]; }));
        $('#list').innerHTML = table([{ h: 'ID', f: function (r) { return esc(r.code); } }, { h: 'Transporter', f: function (r) { return esc(r.name); } }, { h: 'Documents', f: function (r) { return r.docs; } }, { h: 'KYC', f: function (r) { return pill(r.kyc_status); } }, { h: 'Account', f: function (r) { return pill(r.status); } }, { h: '', f: function (r) { return '<a class="btn btn-sm btn-primary" style="padding:4px 10px;font-size:12.5px" href="' + link('transporter-kyc', r.id) + '">Review</a>'; } }], d.rows, 'No transporters to verify yet.');
        pager($('#pg'), d, function (p) { st.page = p; load(); });
      }).catch(fail);
    }
    api('GET', '/alerts').then(function (a) {
      var rows = a.documents.map(function (x) { return ['Document', (x.owner_label || (x.owner_type + ' #' + x.owner_id)) + ' · ' + String(x.doc_type || '').replace(/_/g, ' '), x.expires_on, x.status]; }).concat(a.contracts.map(function (x) { return ['Contract', x.number + ' · ' + x.name, x.end_date, x.status]; }), a.insurance.map(function (x) { return ['Insurance', x.plate, x.insurance_expiry, 'Expiring']; }), a.licences.map(function (x) { return ['Licence', x.name, x.licence_expiry, 'Expiring']; }));
      $('#al').innerHTML = '<div class="fp-card">' + table([{ h: 'Kind', f: function (r) { return r[0]; } }, { h: 'Item', f: function (r) { return esc(r[1]); } }, { h: 'Expires', f: function (r) { return d10(r[2]); } }, { h: 'Status', f: function (r) { return pill(r[3]); } }], rows, 'No documents, contracts, insurance or licences expiring soon.') + '</div>';
    }).catch(fail);
    load();
  }
  function kycDetail(id) {
    function load() {
      api('GET', '/transporters/' + id + '/kyc').then(function (d) {
        var t = d.transporter; setActions('<a class="btn" href="' + link('transporter-kyc') + '">← All KYC</a> <a class="btn" href="' + link('transporter-profile', id) + '">Profile</a>');
        var A = function (a, l, c) { return '<button class="btn ' + (c || '') + '" data-k="' + a + '">' + l + '</button> '; };
        var cl = d.requiredChecklist || [], notOk = cl.filter(function (c) { return c.status !== 'approved'; }), blocked = d.appManaged && notOk.length > 0, why = notOk.length + ' required document(s) not yet Verified: ' + notOk.map(function (c) { return c.label + ' (' + (c.status === 'missing' ? 'not uploaded' : c.status.replace('_', ' ')) + ')'; }).join('; ');
        var clHtml = cl.length ? '<div class="fp-card"><h3>Required documents</h3>' + table([{ h: 'Document', f: function (c) { return esc(c.label); } }, { h: 'Status', f: function (c) { return c.status === 'missing' ? '<span style="color:#b42318">Not uploaded</span>' : pill(c.status); } }, { h: 'File', f: function (c) { return c.file_url ? '<a href="' + esc(c.file_url) + '" target="_blank">Open file</a>' : '—'; } }], cl, '') + '</div>' : '';
        root.innerHTML = '<div class="fp-card"><h2 style="margin:0">' + esc(t.name) + ' <small>' + esc(t.code) + '</small></h2><p>KYC status: ' + pill(t.kyc_status || 'Not Submitted') + ' · Account: ' + pill(t.status) + ' · Onboarding: ' + pill(t.onboarding_status || 'Not Submitted') + '</p><div>' + A('submit', 'Submit for verification') + A('review', 'Start review') + (cl.length ? A('verify_all', 'Verify all required documents') : '') + (blocked ? '<button class="btn btn-primary" disabled style="opacity:.5;cursor:not-allowed" title="' + esc(why) + '">Approve KYC</button> ' : A('approve', 'Approve KYC', 'btn-primary')) + (t.kyc_status === 'Approved' && t.status !== 'Active' ? A('activate', 'Activate account', 'btn-primary') : '') + A('request_documents', 'Request additional documents') + A('reject', 'Reject KYC') + '</div>' + (blocked ? '<p style="color:#8a5b00;margin:8px 0 0">Approve KYC is disabled: ' + esc(why) + '</p>' : '') + (t.kyc_status === 'Approved' && t.status !== 'Active' ? '<p style="color:#8a5b00">KYC approved, account not yet active. Use Activate account.</p>' : '') + '<div id="kerr" style="color:#b42318;margin-top:8px;white-space:normal"></div></div>' + clHtml + '<div id="docs"></div>' +
          '<div class="fp-card"><h3>Verification history</h3>' + table([{ h: 'Date (local zone)', f: function (k) { return esc(dtZone(k.created_at)); } }, { h: 'Action', f: function (k) { return esc(k.action); } }, { h: 'Change', f: function (k) { return esc(k.from_status + ' → ' + k.to_status); } }, { h: 'Reason', f: function (k) { return esc(k.reason || ''); } }, { h: 'By', f: function (k) { return esc(k.actor || 'System'); } }], d.history, 'No verification history yet.') + '</div>';
        if (d.representative) { var rp = d.representative; $('#docs').insertAdjacentHTML('beforebegin', '<div class="fp-card"><h3>Authorised representative</h3>' + '<dl class="fp-kv">' + [['Name', rp.name], ['Designation', rp.position], ['ID type', rp.id_type], ['ID number', rp.id_number], ['Date of birth', rp.date_of_birth], ['Phone', rp.phone ? (String(rp.phone).charAt(0) === '+' ? rp.phone : rp.phone + ' (no country code — ask the partner to re-enter)') : '']].map(function (x) { return '<dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1] || '—') + '</dd>'; }).join('') + '</dl>' + '</div>'); }
        docsPanel($('#docs'), 'transporter', id, d.documents, d.requiredTypes, load, { verify: true, appCount: (d.appDocuments || []).length });
        if (d.appDocuments && d.appDocuments.length) $('#docs').insertAdjacentHTML('beforeend', '<div class="fp-card"><h3>Transporter app documents</h3>' + table([{ h: 'Type', f: function (x) { return esc(x.type || 'Document'); } }, { h: 'Expiry', f: function (x) { return d10(x.expiry_date); } }, { h: 'Status', f: function (x) { return pill(x.status) + (x.rejection_reason ? ' <small>' + esc(x.rejection_reason) + '</small>' : ''); } }, { h: 'File', f: function (x) { return x.file_url ? '<a href="' + esc(x.file_url) + '" target="_blank">View</a>' : ''; } }, { h: '', f: function (x) { if (x.superseded) return '<button class="btn" data-ad="delete" data-id="' + x.id + '">Purge</button>'; if (x.status === 'approved') return '<b style="color:#157347">✓ Verified</b> <button class="btn" data-ad="reject" data-id="' + x.id + '">Reject</button>'; return '<button class="btn" data-ad="approve" data-id="' + x.id + '">Verify</button>' + (x.status === 'rejected' ? '' : ' <button class="btn" data-ad="reject" data-id="' + x.id + '">Reject</button>') + ' <button class="btn" data-ad="delete" data-id="' + x.id + '">Delete</button>'; } }], d.appDocuments, '') + '</div>');
        onClick(root, '[data-ad]', function (b) {
          var a = b.dataset.ad, u = '/transporters/' + id + '/app-documents/' + b.dataset.id;
          if (a === 'approve') return confirmBox('Verify this document as genuine and valid?', { ok: 'Verify' }).then(function (c) { if (c) act(api('PATCH', u, { decision: 'approve' }), 'Document verified.', load); });
          if (a === 'delete') return confirmBox('Delete this document? This is recorded in the audit log.').then(function (c) { if (c) act(api('DELETE', u), 'Document deleted.', load); });
          confirmBox('Reject this document.', { reason: 'Rejection reason', ok: 'Reject' }).then(function (c) { if (c) act(api('PATCH', u, { decision: 'reject', reason: c.reason }), 'Document rejected.', load); });
        });
        onClick(root, '[data-k]', function (b) {
          var a = b.dataset.k, need = a === 'reject' || a === 'request_documents';
          if (a === 'activate') return confirmBox('Activate this account?', { ok: 'Activate' }).then(function (c) { if (c) act(api('POST', '/transporters/' + id + '/status', { status: 'Active' }), 'Account activated.', load); });
          (need ? confirmBox(a === 'reject' ? 'Reject this KYC submission.' : 'Describe which additional documents are needed.', { reason: a === 'reject' ? 'Rejection reason' : 'Documents required', ok: 'Send' }) : confirmBox('Proceed with: ' + b.textContent + '?')).then(function (c) { if (c) api('POST', '/transporters/' + id + '/kyc', { action: a, reason: c.reason }).then(function () { toast(a === 'verify_all' ? 'All required documents verified.' : 'KYC updated.'); load(); }).catch(function (e) { var k = $('#kerr'); if (k) k.textContent = e.message || 'Something went wrong.'; fail(e); }); });
        });
      }).catch(function (e) { root.innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    load();
  }

  /* ---------- 5. Fleet Overview ---------- */
  function fleet() {
    var tid = QS.get('id') || '';
    root.innerHTML = transporterPicker(tid).replace('Select a transporter…', 'All transporters') + '<div id="k"></div><div class="fp-grid" id="ch"></div><div id="al"></div>';
    $('#fp-tp').onchange = function () { location.href = link('transporter-fleet', $('#fp-tp').value); };
    api('GET', '/fleet?' + qstr({ transporter_id: tid })).then(function (d) {
      var k = d.kpis; $('#k').innerHTML = kpis([['Total Transporters', k.transporters], ['Total Vehicles', k.vehicles], ['Active Vehicles', k.active], ['Inactive Vehicles', k.inactive], ['Under Maintenance', k.maintenance], ['Registered Drivers', k.drivers], ['Available Drivers', k.availableDrivers], ['Vehicles Pending Verification', k.pendingVerification]]);
      $('#ch').innerHTML = bars(d.byType, 'Fleet distribution by vehicle type', 'doughnut') + bars(d.byStatus, 'Vehicles by status', 'doughnut') + bars(d.byTransporter, 'Vehicles per transporter');
    }).catch(fail);
    api('GET', '/alerts').then(function (a) {
      $('#al').innerHTML = '<div class="fp-card"><h3>Expiring within 30 days</h3>' + kpis([['Vehicle insurance', a.insurance.length], ['Driver licences', a.licences.length], ['Contracts', a.contracts.length], ['Documents', a.documents.length]]) + '</div>';
    });
  }

  /* ---------- 6. Vehicles ---------- */
  var VF = function () { return [{ n: 'transporter_id', l: 'Transporter', t: 'select', o: tOpts(), req: 1 }, { n: 'plate', l: 'Registration Number', req: 1 }, { n: 'type', l: 'Vehicle Type', req: 1, ph: 'Flatbed, Box Truck, Tanker…' }, { n: 'category', l: 'Vehicle Category' }, { n: 'manufacturer', l: 'Manufacturer' }, { n: 'model', l: 'Model' }, { n: 'year', l: 'Manufacturing Year', t: 'number' }, { n: 'fuel_type', l: 'Fuel Type', t: 'select', o: ['Diesel', 'Petrol', 'CNG', 'Electric', 'Hybrid'] }, { n: 'capacity', l: 'Load Capacity', ph: 'e.g. 20 t' }, { n: 'dimensions', l: 'Vehicle Dimensions' }, { n: 'engine_no', l: 'Engine Number' }, { n: 'chassis_no', l: 'Chassis Number' }, { n: 'insurance_no', l: 'Insurance Number' }, { n: 'insurance_expiry', l: 'Insurance Expiry', t: 'date' }, { n: 'fitness_cert', l: 'Fitness Certificate No.' }, { n: 'fitness_expiry', l: 'Fitness Expiry', t: 'date' }, { n: 'permit_details', l: 'Permit Details' }, { n: 'pollution_cert', l: 'Pollution Certificate No.' }, { n: 'pollution_expiry', l: 'Pollution Expiry', t: 'date' }, { n: 'location', l: 'Current Location' }, { n: 'status', l: 'Vehicle Status', t: 'select', o: REF.vehicleStatuses }]; };
  function vehicles() {
    var st = { page: 1 }, pre = QS.get('transporter_id') || '';
    setActions('<button class="btn btn-primary" id="add">+ Add Vehicle</button>');
    root.innerHTML = '<div id="k"></div><div class="fp-bar"><input id="q" placeholder="Search plate, ID, make, model"><select id="transporter_id">' + opts(tOpts(), pre, 'All transporters') + '</select><select id="status">' + opts(REF.vehicleStatuses, '', 'All statuses') + '</select><select id="type">' + opts(REF.vehicleTypes, '', 'All types') + '</select><select id="verification_status">' + opts(['Pending', 'Verified', 'Rejected'], '', 'Any verification') + '</select><label><input type="checkbox" id="expiring" style="height:auto"> Insurance expiring ≤30d</label></div><div class="fp-card" id="list"></div><div class="fp-pg" id="pg"></div>';
    var t; ['q', 'transporter_id', 'status', 'type', 'verification_status', 'expiring'].forEach(function (i) { $('#' + i).oninput = function () { clearTimeout(t); t = setTimeout(function () { st.page = 1; load(); }, 300); }; });
    function load() {
      var p = { page: st.page }; ['q', 'transporter_id', 'status', 'type', 'verification_status'].forEach(function (i) { p[i] = $('#' + i).value; }); if ($('#expiring').checked) p.expiring = 1;
      api('GET', '/vehicles?' + qstr(p)).then(function (d) {
        var k = d.kpis; $('#k').innerHTML = kpis([['Total', k.vehicles], ['Active', k.active], ['Inactive', k.inactive], ['Maintenance', k.maintenance], ['Pending verification', k.pendingVerification]]);
        $('#list').innerHTML = table([{ h: 'ID', f: function (v) { return esc(v.code || v.id); } }, { h: 'Plate', f: function (v) { return '<b>' + esc(v.plate) + '</b>'; } }, { h: 'Transporter', f: function (v) { return esc(v.transporter_name || '—'); } }, { h: 'Type', f: function (v) { return esc(v.type) + '<br><small>' + esc([v.manufacturer, v.model].filter(Boolean).join(' ')) + '</small>'; } }, { h: 'Driver', f: function (v) { return esc(v.driver_name || 'Unassigned'); } }, { h: 'Status', f: function (v) { return pill(v.status); } }, { h: 'Verification', f: function (v) { return pill(v.verification_status); } }, { h: 'Insurance', f: function (v) { return d10(v.insurance_expiry); } },
          { h: 'Actions', f: function (v) { return btn('', 'View', 'data-v="' + v.id + '"') + btn('', 'Edit', 'data-e="' + v.id + '"') + btn('', 'Delete', 'data-x="' + v.id + '" data-n="' + esc(v.plate) + '"'); } }], d.rows, 'No vehicles found. Add the first vehicle.');
        pager($('#pg'), d, function (p) { st.page = p; load(); });
        onClick($('#list'), '[data-v]', function (b, ds) { view(ds.v); }); onClick($('#list'), '[data-e]', function (b, ds) { edit(ds.e); });
        onClick($('#list'), '[data-x]', function (b, ds) { confirmBox('Delete vehicle ' + ds.n + '? Blocked while a driver is assigned.', { ok: 'Delete' }).then(function (c) { if (c) act(api('DELETE', '/vehicles/' + ds.x), 'Vehicle deleted.', load); }); });
      }).catch(function (e) { $('#list').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    function edit(id) { (id ? api('GET', '/vehicles/' + id) : Promise.resolve({ transporter_id: pre })).then(function (v) { if (v && v.fuel_type) { var FO = ['Diesel', 'Petrol', 'CNG', 'Electric', 'Hybrid']; v.fuel_type = FO.filter(function (o) { return o.toLowerCase() === String(v.fuel_type).toLowerCase(); })[0] || v.fuel_type; } formDialog(id ? 'Edit vehicle ' + v.code : 'Add vehicle', VF(), v, function (b) { return api(id ? 'PUT' : 'POST', '/vehicles' + (id ? '/' + id : ''), b).then(function (r) { var vc = r && (r.code || r.plate); toast('Vehicle saved' + (vc && vc !== 'null' ? ' (' + vc + ')' : '') + '.'); load(); if (!id) view(r.id); }); }); }).catch(fail); }
    function view(id) {
      api('GET', '/vehicles/' + id).then(function (v) {
        var m = modal('<h2>' + esc(v.plate) + ' <small>' + esc(v.code) + '</small></h2><p>' + pill(v.status) + ' ' + pill(v.verification_status) + ' · Transporter: <a href="' + link('transporter-profile', v.transporter_id) + '">' + esc(v.transporter_name) + '</a> · Driver: ' + esc(v.driver ? v.driver.name : 'Unassigned') + '</p>' +
          '<dl class="fp-kv">' + [['Type', v.type], ['Category', v.category], ['Make / model', [v.manufacturer, v.model, v.year].filter(Boolean).join(' ')], ['Fuel', v.fuel_type], ['Capacity', v.capacity], ['Dimensions', v.dimensions], ['Engine no.', v.engine_no], ['Chassis no.', v.chassis_no], ['Insurance', (v.insurance_no || '—') + ' · exp ' + d10(v.insurance_expiry)], ['Fitness', (v.fitness_cert || '—') + ' · exp ' + d10(v.fitness_expiry)], ['Pollution', (v.pollution_cert || '—') + ' · exp ' + d10(v.pollution_expiry)], ['Permit', v.permit_details], ['Location', v.location]].map(function (x) { return '<dt>' + x[0] + '</dt><dd>' + esc(x[1] || '—') + '</dd>'; }).join('') + '</dl>' +
          '<div style="margin:10px 0">' + btn('', 'Mark verified', 'data-vv="Verified"') + btn('', 'Mark pending', 'data-vv="Pending"') + btn('', 'Reject', 'data-vv="Rejected"') + '</div><div id="docs"></div><div class="fp-card"><h3>Assignment history</h3>' + table([{ h: 'Driver', f: function (a) { return esc(a.driver_name); } }, { h: 'Assigned', f: function (a) { return d10(a.assigned_at); } }, { h: 'Released', f: function (a) { return d10(a.released_at); } }], v.history, 'Never assigned.') + '</div><div style="text-align:right"><button class="btn" data-x>Close</button></div>', true);
        $('[data-x]', m).onclick = m.close;
        onClick(m, '[data-vv]', function (b) { act(api('POST', '/vehicles/' + id + '/verification', { status: b.dataset.vv }), 'Verification updated.', function () { m.close(); load(); view(id); }); });
        var rl = function () { api('GET', '/vehicles/' + id).then(function (x) { docsPanel($('#docs', m), 'vehicle', id, x.documents, REF.docTypes.vehicle, rl, { verify: true, appCount: x.app_document_count }); }); }; docsPanel($('#docs', m), 'vehicle', id, v.documents, REF.docTypes.vehicle, rl, { verify: true, appCount: v.app_document_count });
        function appDocs() {
          api('GET', '/vehicles/' + id + '/app-documents').then(function (rows) {
            var host = $('#app-docs', m); if (!host) return;
            host.innerHTML = '<div class="fp-card"><h3>Transporter app documents</h3>' + table([
              { h: 'Type', f: function (d) { return esc(d.type || 'Document'); } },
              { h: 'File', f: function (d) { return d.file_url ? '<a target="_blank" rel="noopener" href="' + esc(d.file_url) + '">' + esc(d.filename || 'View') + '</a>' : '—'; } },
              { h: 'Number', f: function (d) { return esc(d.number || '—'); } },
              { h: 'Issuer', f: function (d) { return esc(d.authority || '—'); } },
              { h: 'Issued', f: function (d) { return d10(d.issue_date); } },
              { h: 'Expires', f: function (d) { return d10(d.expiry_date); } },
              { h: 'Status', f: function (d) { return pill(d.status) + (d.rejection_reason ? '<br><small>' + esc(d.rejection_reason) + '</small>' : ''); } },
              { h: 'Actions', f: function (d) { if (['deleted', 'superseded'].includes(d.status)) return ''; var vb = '<button class="btn" data-vad="verify" data-id="' + d.id + '">Verify</button>', rb = '<button class="btn" data-vad="reject" data-id="' + d.id + '">Reject</button>'; return d.status === 'approved' ? rb : d.status === 'rejected' ? vb : vb + ' ' + rb; } }
            ], rows, 'No app vehicle documents submitted.') + '</div>';
            onClick(host, '[data-vad]', function (b) {
              var action = b.dataset.vad, req = action === 'reject' ? confirmBox('Reject this vehicle document.', { reason: 'Rejection reason', ok: 'Reject' }) : Promise.resolve({});
              req.then(function (c) { if (c) act(api('PATCH', '/vehicles/' + id + '/app-documents/' + b.dataset.id, { decision: action, reason: c.reason }), action === 'verify' ? 'Vehicle document verified.' : 'Vehicle document rejected.', function () { appDocs(); load(); }); });
            });
          }).catch(function (e) { var host = $('#app-docs', m); if (host) host.innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
        }
        $('#docs', m).insertAdjacentHTML('afterend', '<div id="app-docs"></div>'); appDocs();
      }).catch(fail);
    }
    $('#add').onclick = function () { edit(null); }; load();
  }

  /* ---------- 7. Drivers ---------- */
  function drivers() {
    var st = { page: 1 }, pre = QS.get('transporter_id') || '';
    setActions('<button class="btn btn-primary" id="add">+ Add Driver</button>');
    root.innerHTML = '<div id="k"></div><div class="fp-bar"><input id="q" placeholder="Search name, ID, phone, licence"><select id="transporter_id">' + opts(tOpts(), pre, 'All transporters') + '</select><select id="status">' + opts(REF.driverStatuses, '', 'All statuses') + '</select><label><input type="checkbox" id="unassigned" style="height:auto"> Unassigned only</label><label><input type="checkbox" id="expiring" style="height:auto"> Licence expiring ≤30d</label></div><div class="fp-card" id="list"></div><div class="fp-pg" id="pg"></div>';
    var t; ['q', 'transporter_id', 'status', 'unassigned', 'expiring'].forEach(function (i) { $('#' + i).oninput = function () { clearTimeout(t); t = setTimeout(function () { st.page = 1; load(); }, 300); }; });
    function load() {
      var p = { page: st.page, q: $('#q').value, transporter_id: $('#transporter_id').value, status: $('#status').value }; if ($('#unassigned').checked) p.unassigned = 1; if ($('#expiring').checked) p.expiring = 1;
      api('GET', '/drivers?' + qstr(p)).then(function (d) {
        var k = d.kpis; $('#k').innerHTML = kpis([['Registered drivers', k.drivers], ['Available', k.availableDrivers], ['Vehicles', k.vehicles]]);
        $('#list').innerHTML = table([{ h: 'ID', f: function (r) { return esc(r.code); } }, { h: 'Driver', f: function (r) { return '<b>' + esc(r.name) + '</b><br><small>' + esc(r.phone) + '</small>'; } }, { h: 'Transporter', f: function (r) { return esc(r.transporter_name || '—'); } }, { h: 'Vehicle', f: function (r) { return esc(r.vehicle_plate || 'Unassigned'); } }, { h: 'Licence', f: function (r) { return esc(r.licence) + '<br><small>exp ' + d10(r.licence_expiry) + '</small>'; } }, { h: 'Status', f: function (r) { return pill(r.status); } }, { h: 'Verified', f: function (r) { return pill(r.verification_status); } },
          { h: 'Actions', f: function (r) { return btn('', 'View', 'data-v="' + r.id + '"') + btn('', 'Edit', 'data-e="' + r.id + '"') + btn('', r.vehicle_id ? 'Reassign' : 'Assign', 'data-a="' + r.id + '"') + (r.status === 'Inactive' ? btn('', 'Activate', 'data-s="Available" data-id="' + r.id + '"') : btn('', 'Deactivate', 'data-s="Inactive" data-id="' + r.id + '"')) + btn('', 'Delete', 'data-x="' + r.id + '" data-n="' + esc(r.name) + '"'); } }], d.rows, 'No drivers found. Add the first driver.');
        pager($('#pg'), d, function (p) { st.page = p; load(); });
        onClick($('#list'), '[data-v]', function (b, ds) { view(ds.v); }); onClick($('#list'), '[data-e]', function (b, ds) { edit(ds.e); }); onClick($('#list'), '[data-a]', function (b, ds) { assign(ds.a); });
        onClick($('#list'), '[data-s]', function (b, ds) { act(api('POST', '/drivers/' + ds.id + '/status', { status: ds.s }), 'Driver ' + (ds.s === 'Inactive' ? 'deactivated' : 'activated') + '.', load); });
        onClick($('#list'), '[data-x]', function (b, ds) { confirmBox('Delete driver ' + ds.n + '?', { ok: 'Delete' }).then(function (c) { if (c) act(api('DELETE', '/drivers/' + ds.x), 'Driver deleted.', load); }); });
      }).catch(function (e) { $('#list').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    function vehOpts(tid) { return api('GET', '/vehicles?' + qstr({ transporter_id: tid, size: 100 })).then(function (d) { return d.rows.filter(function (v) { return ['Available', 'On Trip'].indexOf(v.status) >= 0; }).map(function (v) { return { v: v.id, l: v.plate + (v.driver_name ? ' (assigned: ' + v.driver_name + ')' : '') }; }); }); }
    function edit(id) {
      (id ? api('GET', '/drivers/' + id) : Promise.resolve({ transporter_id: pre })).then(function (v) {
        vehOpts(v.transporter_id || pre || '0').then(function (vo) {
          var fs = [{ n: 'transporter_id', l: 'Transporter', t: 'select', o: tOpts(), req: 1 }, { n: 'vehicle_id', l: 'Assigned Vehicle', t: 'select', o: vo, hint: 'Vehicles of the selected transporter' }, { n: 'name', l: 'Full Name', req: 1 }, { n: 'email', l: 'Email', t: 'email' }, { n: 'phone', l: 'Mobile Number', req: 1 }, { n: 'password', l: 'Driver App Password', t: 'password', ph: 'At least 8 characters', hint: id ? 'Leave blank to keep the current password.' : 'Set an initial password for Driver app sign-in; leave blank to create a profile without app access.' }, { n: 'dob', l: 'Date of Birth', t: 'date' }, { n: 'address', l: 'Address', t: 'textarea', full: 1 }, { n: 'licence', l: 'Driving Licence Number', req: 1 }, { n: 'licence_type', l: 'Licence Type', t: 'select', o: ['LMV', 'HMV', 'HGMV', 'HPMV', 'Trailer', 'Other'] }, { n: 'licence_expiry', l: 'Licence Expiry Date', t: 'date', req: 1 }, { n: 'experience', l: 'Experience (years)', t: 'number' }, { n: 'emergency_contact', l: 'Emergency Contact' }, { n: 'status', l: 'Driver Status', t: 'select', o: REF.driverStatuses }];
          var m = formDialog(id ? 'Edit driver ' + v.code : 'Add driver', fs, v, function (b) { return api(id ? 'PUT' : 'POST', '/drivers' + (id ? '/' + id : ''), b).then(function (r) { toast('Driver saved (' + r.code + '). Upload photo and documents from the profile.'); load(); if (!id) view(r.id); }); });
          var ts = $('[name=transporter_id]', m), vs = $('[name=vehicle_id]', m);
          ts.onchange = function () { vehOpts(ts.value || '0').then(function (o) { vs.innerHTML = opts(o, ''); }); };
        });
      }).catch(fail);
    }
    function assign(id) {
      api('GET', '/drivers/' + id).then(function (d) { return vehOpts(d.transporter_id).then(function (o) { formDialog((d.vehicle_id ? 'Reassign ' : 'Assign vehicle to ') + d.name, [{ n: 'vehicle_id', l: 'Vehicle', t: 'select', o: o, req: 1 }], { vehicle_id: d.vehicle_id }, function (b) { return api('POST', '/drivers/' + id + '/assign', { vehicle_id: b.vehicle_id }).then(function () { toast('Vehicle assigned.'); load(); }); }, 'Assign'); }); }).catch(fail);
    }
    function view(id) {
      api('GET', '/drivers/' + id).then(function (v) {
        var m = modal('<h2>' + esc(v.name) + ' <small>' + esc(v.code) + '</small></h2><p>' + pill(v.status) + ' ' + pill(v.verification_status) + ' · Transporter: <a href="' + link('transporter-profile', v.transporter_id) + '">' + esc(v.transporter_name) + '</a> · Vehicle: ' + esc(v.vehicle_plate || 'Unassigned') + '</p><dl class="fp-kv">' + [['Phone', v.phone], ['Email', v.email], ['Date of birth', d10(v.dob)], ['Address', v.address], ['Licence', v.licence + ' (' + (v.licence_type || '—') + ') exp ' + d10(v.licence_expiry)], ['Experience', v.experience ? v.experience + ' yrs' : ''], ['Emergency contact', v.emergency_contact]].map(function (x) { return '<dt>' + x[0] + '</dt><dd>' + esc(x[1] || '—') + '</dd>'; }).join('') + '</dl><div style="margin:10px 0">' + (v.vehicle_id ? btn('', 'Release vehicle', 'data-rel="1"') : '') + btn('', 'Mark verified', 'data-vv="Verified"') + btn('', 'Mark pending', 'data-vv="Pending"') + btn('', 'Reject', 'data-vv="Rejected"') + '</div><div id="docs"></div><div class="fp-card"><h3>Vehicle assignment history</h3>' + table([{ h: 'Vehicle', f: function (a) { return esc(a.plate); } }, { h: 'Assigned', f: function (a) { return d10(a.assigned_at); } }, { h: 'Released', f: function (a) { return d10(a.released_at); } }], v.history, 'Never assigned.') + '</div><div style="text-align:right"><button class="btn" data-x>Close</button></div>', true);
        $('[data-x]', m).onclick = m.close;
        onClick(m, '[data-rel]', function () { act(api('POST', '/drivers/' + id + '/release'), 'Vehicle released.', function () { m.close(); load(); }); });
        onClick(m, '[data-vv]', function (b) { act(api('POST', '/drivers/' + id + '/verification', { status: b.dataset.vv }), 'Verification updated.', function () { m.close(); load(); view(id); }); });
        var rl = function () { api('GET', '/drivers/' + id).then(function (x) { docsPanel($('#docs', m), 'driver', id, x.documents, REF.docTypes.driver, rl, { verify: true }); }); }; docsPanel($('#docs', m), 'driver', id, v.documents, REF.docTypes.driver, rl, { verify: true });
      }).catch(fail);
    }
    $('#add').onclick = function () { edit(null); }; load();
  }

  /* ---------- 8. Contracts & Commissions ---------- */
  function contracts() {
    var st = { page: 1 }, pre = QS.get('transporter_id') || '';
    var CF = function () { return [{ n: 'transporter_id', l: 'Transporter', t: 'select', o: tOpts(), req: 1 }, { n: 'contract_type', l: 'Contract Type', t: 'select', o: ['Standard', 'Exclusive', 'Spot', 'Annual', 'Project'] }, { n: 'start_date', l: 'Contract Start Date', t: 'date', req: 1 }, { n: 'end_date', l: 'Contract End Date', t: 'date', req: 1 }, { n: 'service_categories', l: 'Service Categories' }, { n: 'commission_type', l: 'Commission Type', t: 'select', o: ['Percentage', 'Fixed'], req: 1 }, { n: 'commission_pct', l: 'Commission Percentage (%)', t: 'number' }, { n: 'fixed_amount', l: 'Fixed Commission Amount', t: 'number' }, { n: 'operational_terms', l: 'Operational Terms', t: 'textarea', full: 1 }, { n: 'payment_terms', l: 'Payment Terms', t: 'textarea', full: 1 }]; };
    setActions('<button class="btn btn-primary" id="add">+ New Contract</button>');
    root.innerHTML = '<div id="k"></div><div class="fp-bar"><input id="q" placeholder="Search contract no. or transporter"><select id="transporter_id">' + opts(tOpts(), pre, 'All transporters') + '</select><select id="status">' + opts(['Draft', 'Active', 'Expired', 'Terminated', 'Renewed'], '', 'All statuses') + '</select></div><div class="fp-card" id="list"></div><div class="fp-pg" id="pg"></div>' +
      '<h2 style="margin-top:26px">Commission management</h2><div class="fp-bar"><select id="cst">' + opts(['Pending', 'Approved', 'Paid'], '', 'All commission statuses') + '</select><button class="btn btn-primary" id="calc">Calculate commissions from delivered shipments</button></div><div id="cs"></div><div class="fp-card" id="cl"></div><div class="fp-pg" id="cp"></div>';
    var t; ['q', 'transporter_id', 'status'].forEach(function (i) { $('#' + i).oninput = function () { clearTimeout(t); t = setTimeout(function () { st.page = 1; load(); }, 300); }; });
    function load() {
      api('GET', '/contracts?' + qstr({ page: st.page, q: $('#q').value, transporter_id: $('#transporter_id').value, status: $('#status').value })).then(function (d) {
        $('#k').innerHTML = kpis([['Active contracts', d.kpis.active], ['Expiring in 60 days', d.kpis.expiring], ['Avg. commission %', d.kpis.avgCommission == null ? 'n/a' : d.kpis.avgCommission + '%']]);
        $('#list').innerHTML = table([{ h: 'No.', f: function (c) { return esc(c.number); } }, { h: 'Transporter', f: function (c) { return esc(c.transporter_name); } }, { h: 'Type', f: function (c) { return esc(c.contract_type); } }, { h: 'Period', f: function (c) { return d10(c.start_date) + ' → ' + d10(c.end_date); } }, { h: 'Commission', f: function (c) { return c.commission_type === 'Fixed' ? money(c.fixed_amount) + ' fixed' : c.commission_pct + '%'; } }, { h: 'Docs', f: function (c) { return c.documents; } }, { h: 'Status', f: function (c) { return pill(c.status); } },
          { h: 'Actions', f: function (c) { var a = btn('', 'View', 'data-v="' + c.id + '"'); if (c.status === 'Draft') a += btn('', 'Edit', 'data-e="' + c.id + '"') + btn('', 'Activate', 'data-o="activate" data-id="' + c.id + '"') + btn('', 'Delete', 'data-o="delete" data-id="' + c.id + '"'); if (c.status === 'Active') a += btn('', 'Edit', 'data-e="' + c.id + '"') + btn('', 'Renew', 'data-o="renew" data-id="' + c.id + '"') + btn('', 'Terminate', 'data-o="terminate" data-id="' + c.id + '"'); if (c.status === 'Expired') a += btn('', 'Renew', 'data-o="renew" data-id="' + c.id + '"'); return a; } }], d.rows, 'No contracts yet. Create the first contract.');
        pager($('#pg'), d, function (p) { st.page = p; load(); });
        onClick($('#list'), '[data-v]', function (b, ds) { view(ds.v); }); onClick($('#list'), '[data-e]', function (b, ds) { edit(ds.e); });
        onClick($('#list'), '[data-o]', function (b, ds) {
          var o = ds.o, id = ds.id;
          if (o === 'activate') return confirmBox('Activate this contract? Any other active contract for the transporter will be superseded.').then(function (c) { if (c) act(api('POST', '/contracts/' + id + '/activate'), 'Contract activated.', load); });
          if (o === 'delete') return confirmBox('Delete this draft contract?', { ok: 'Delete' }).then(function (c) { if (c) act(api('DELETE', '/contracts/' + id), 'Contract deleted.', load); });
          if (o === 'terminate') return confirmBox('Terminate this contract.', { reason: 'Termination reason', ok: 'Terminate' }).then(function (c) { if (c) act(api('POST', '/contracts/' + id + '/terminate', { reason: c.reason }), 'Contract terminated.', load); });
          formDialog('Renew contract', [{ n: 'start_date', l: 'New start date', t: 'date', hint: 'Leave blank to start the day after the current end' }, { n: 'end_date', l: 'New end date', t: 'date', req: 1 }, { n: 'commission_pct', l: 'Commission %', t: 'number', hint: 'Blank keeps current' }], {}, function (v) { Object.keys(v).forEach(function (k) { if (v[k] === '') delete v[k]; }); return api('POST', '/contracts/' + id + '/renew', v).then(function () { toast('Contract renewed.'); load(); }); }, 'Renew');
        });
      }).catch(function (e) { $('#list').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    function edit(id) { (id ? api('GET', '/contracts/' + id) : Promise.resolve({ transporter_id: pre, commission_type: 'Percentage' })).then(function (c) { formDialog(id ? 'Edit contract ' + c.number : 'New contract', CF(), c, function (b) { return api(id ? 'PUT' : 'POST', '/contracts' + (id ? '/' + id : ''), b).then(function (r) { toast('Contract saved (' + r.number + ').'); load(); }); }); }).catch(fail); }
    function view(id) {
      api('GET', '/contracts/' + id).then(function (c) {
        var m = modal('<h2>' + esc(c.number) + '</h2><p>' + pill(c.status) + ' · ' + esc(c.transporter_name) + ' · KYC ' + pill(c.kyc_status) + '</p><dl class="fp-kv">' + [['Type', c.contract_type], ['Period', d10(c.start_date) + ' → ' + d10(c.end_date)], ['Commission', c.commission_type === 'Fixed' ? money(c.fixed_amount) + ' fixed per shipment' : c.commission_pct + '% of shipment value'], ['Categories', c.service_categories], ['Operational terms', c.operational_terms], ['Payment terms', c.payment_terms], ['End reason', c.end_reason]].map(function (x) { return '<dt>' + x[0] + '</dt><dd>' + esc(x[1] || '—') + '</dd>'; }).join('') + '</dl><div id="docs"></div><div class="fp-card"><h3>Contract history</h3>' + table([{ h: 'No.', f: function (h) { return esc(h.number); } }, { h: 'Period', f: function (h) { return d10(h.start_date) + ' → ' + d10(h.end_date); } }, { h: 'Status', f: function (h) { return pill(h.status); } }], c.history, 'No history.') + '</div><div style="text-align:right"><button class="btn" data-x>Close</button></div>', true);
        $('[data-x]', m).onclick = m.close;
        var rl = function () { api('GET', '/contracts/' + id).then(function (x) { docsPanel($('#docs', m), 'contract', id, x.documents, REF.docTypes.contract, rl); load(); }); }; docsPanel($('#docs', m), 'contract', id, c.documents, REF.docTypes.contract, rl);
      }).catch(fail);
    }
    var cp = 1;
    function loadC() {
      api('GET', '/commissions?' + qstr({ page: cp, status: $('#cst').value, transporter_id: $('#transporter_id').value })).then(function (d) {
        $('#cs').innerHTML = kpis(['Pending', 'Approved', 'Paid'].map(function (s) { var r = d.summary.filter(function (x) { return x.status === s; })[0]; return [s + ' commissions', r ? r.n + ' · ' + money(r.amount) : '0']; }));
        $('#cl').innerHTML = table([{ h: 'No.', f: function (c) { return esc(c.number); } }, { h: 'Transporter', f: function (c) { return esc(c.transporter_name); } }, { h: 'Shipment', f: function (c) { return esc(c.shipment_number || '—'); } }, { h: 'Base', f: function (c) { return money(c.base_amount); } }, { h: 'Basis', f: function (c) { return esc(c.basis); } }, { h: 'Commission', f: function (c) { return '<b>' + money(c.commission_amount) + '</b>'; } }, { h: 'Status', f: function (c) { return pill(c.status) + (c.paid_on ? '<br><small>' + d10(c.paid_on) + '</small>' : ''); } },
          { h: '', f: function (c) { return c.status === 'Pending' ? btn('', 'Approve', 'data-c="Approved" data-id="' + c.id + '"') : c.status === 'Approved' ? btn('', 'Mark paid', 'data-c="Paid" data-id="' + c.id + '"') : ''; } }], d.rows, 'No commission transactions yet. They are generated from delivered shipments covered by a contract.');
        pager($('#cp'), d, function (p) { cp = p; loadC(); });
        onClick($('#cl'), '[data-c]', function (b, ds) { confirmBox('Mark commission as ' + ds.c + '?').then(function (c) { if (c) act(api('POST', '/commissions/' + ds.id + '/status', { status: ds.c }), 'Commission ' + ds.c + '.', loadC); }); });
      }).catch(function (e) { $('#cl').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    $('#cst').onchange = function () { cp = 1; loadC(); };
    $('#calc').onclick = function () { var b = this; b.disabled = true; api('POST', '/commissions/calculate').then(function (r) { toast(r.created + ' commission(s) created' + (r.skippedNoContract.length ? '; ' + r.skippedNoContract.length + ' shipment(s) have no covering contract.' : '.')); loadC(); }).catch(fail).then(function () { b.disabled = false; }); };
    $('#add').onclick = function () { edit(null); }; load(); loadC();
  }

  /* ---------- 9. Performance & Rating ---------- */
  function performance() {
    var id = Number(QS.get('id'));
    root.innerHTML = '<div class="fp-bar"><label>From <input type="date" id="from"></label><label>To <input type="date" id="to"></label><button class="btn" id="go">Apply</button></div><div id="body"></div>';
    $('#go').onclick = load; if (id) setActions('<a class="btn" href="' + link('transporter-performance') + '">← Leaderboard</a>');
    function load() {
      var r = { from: $('#from').value, to: $('#to').value };
      if (!id) return api('GET', '/performance?' + qstr(r)).then(function (rows) {
        $('#body').innerHTML = '<div class="fp-card">' + table([{ h: 'Transporter', f: function (t) { return '<a href="' + link('transporter-performance', t.id) + '">' + esc(t.name) + '</a><br><small>' + esc(t.code) + '</small>'; } }, { h: 'Orders', f: function (t) { return t.orders; } }, { h: 'Completed', f: function (t) { return t.completed; } }, { h: 'Cancelled', f: function (t) { return t.cancelled; } }, { h: 'On-time', f: function (t) { return t.onTimePct == null ? 'n/a' : t.onTimePct + '%'; } }, { h: 'Delayed', f: function (t) { return t.delayed; } }, { h: 'Avg days', f: function (t) { return t.avgDeliveryDays == null ? 'n/a' : t.avgDeliveryDays; } }, { h: 'Acceptance', f: function (t) { return t.acceptanceRate == null ? 'n/a' : t.acceptanceRate + '%'; } }, { h: 'Complaints', f: function (t) { return t.complaints; } }, { h: 'Rating', f: function (t) { return t.avgRating == null ? 'n/a' : t.avgRating + ' ★ (' + t.ratingCount + ')'; } }], rows, 'No approved transporters yet. Metrics appear once transporters are approved and handle shipments.') + '</div>';
      }).catch(fail);
      Promise.all([api('GET', '/transporters/' + id + '/performance?' + qstr(r)), api('GET', '/transporters/' + id + '/ratings'), api('GET', '/transporters/' + id), api('GET', '/transporters/' + id + '/shipments')]).then(function (a) {
        var p = a[0], t = a[2], na = function (v, s) { return v == null ? 'n/a' : v + (s || ''); };
        $('#body').innerHTML = '<h2>' + esc(t.name) + ' <small>' + esc(t.code) + '</small></h2>' + kpis([['Total orders', p.orders], ['Completed', p.completed], ['Cancelled', p.cancelled], ['On-time delivery', na(p.onTimePct, '%')], ['Delayed deliveries', p.delayed], ['Avg delivery time', na(p.avgDeliveryDays, ' days')], ['Order acceptance', na(p.acceptanceRate, '%')], ['Complaints', p.complaints], ['Avg rating', na(p.avgRating, ' ★')]]) +
          '<div class="fp-grid">' + bars(p.trend.map(function (m) { return { label: m.month + ' (orders)', value: m.orders }; }), 'Monthly orders trend') + bars(p.trend.map(function (m) { return { label: m.month + ' (done)', value: m.completed }; }), 'Monthly completed') + bars(p.distribution.map(function (x) { return { label: x.label + ' star', value: x.value }; }), 'Rating distribution') + '</div>' +
          '<div class="fp-card"><div style="display:flex;justify-content:space-between"><h3>Rating history</h3><button class="btn btn-primary" id="rate">Rate transporter</button></div>' + table([{ h: 'Date', f: function (r) { return d10(r.created_at); } }, { h: 'Rating', f: function (r) { return r.rating + ' ★'; } }, { h: 'Review', f: function (r) { return esc(r.review || ''); } }, { h: 'Shipment', f: function (r) { return r.shipment_id ? '#' + r.shipment_id : '—'; } }, { h: 'By', f: function (r) { return esc(r.rater || ''); } }], a[1], 'No ratings yet.') + '</div>';
        $('#rate').onclick = function () { formDialog('Rate ' + t.name, [{ n: 'rating', l: 'Rating (1-5)', t: 'select', o: [5, 4, 3, 2, 1], req: 1 }, { n: 'shipment_id', l: 'Shipment (optional)', t: 'select', o: a[3].map(function (s) { return { v: s.id, l: s.number + ' · ' + s.status }; }) }, { n: 'review', l: 'Review', t: 'textarea', full: 1 }], {}, function (b) { return api('POST', '/transporters/' + id + '/ratings', b).then(function () { toast('Rating saved.'); load(); }); }, 'Submit rating'); };
      }).catch(function (e) { $('#body').innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
    }
    load();
  }

  var PAGES = { 'transporter-directory': directory, 'transporter-onboarding': onboarding, 'transporter-profile': profile, 'transporter-kyc': kyc, 'transporter-fleet': fleet, 'vehicle-directory': vehicles, 'driver-directory': drivers, 'transporter-contracts': contracts, 'transporter-performance': performance };
  api('GET', '/reference').then(function (r) {
    REF = r; var fn = PAGES[SLUG];
    if (!fn) { root.innerHTML = '<div class="fp-empty">This screen has no interactive view.</div>'; return; }
    fn();
  }).catch(function (e) { root.innerHTML = '<div class="fp-empty">' + esc(e.message) + '</div>'; });
})();
