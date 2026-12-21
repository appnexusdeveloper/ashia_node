/* Users, Roles & Permissions UI: one script drives the 8 screens. All data comes from /admin/iam-api. */
(function () {
  'use strict';
  var root = document.getElementById('iam-root'); if (!root) return;
  var TOKEN = root.dataset.token, CFG = JSON.parse(root.dataset.cfg || '{}'), API = '/admin/iam-api', SCREEN = CFG.screen, Q = CFG.query || {};
  var body = document.getElementById('iam-body'), acts = document.getElementById('iam-actions'), REF = null;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var dt = function (v) {
    if (!v) return '—'; var t = String(v);
    if (/(Z|[+-]\d\d:?\d\d)$/.test(t)) { var d = new Date(t); if (!isNaN(d)) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); } }   // timestamps with a timezone are shown in the viewer's local time
    return t.replace('T', ' ').slice(0, 16);
  };
  var qs = function (o) { var p = []; Object.keys(o || {}).forEach(function (k) { if (o[k] !== '' && o[k] != null) p.push(encodeURIComponent(k) + '=' + encodeURIComponent(o[k])); }); return p.length ? '?' + p.join('&') : ''; };
  function msg(t, ok) { var m = $('#iam-msg'); m.innerHTML = '<div class="sp-msg ' + (ok ? 'ok' : 'err') + '">' + esc(t) + '</div>'; window.scrollTo(0, 0); clearTimeout(msg.t); if (ok) msg.t = setTimeout(function () { m.innerHTML = ''; }, 6000); }
  function call(method, path, data) {
    var o = { method: method, headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' };
    if (data !== undefined && method !== 'GET') { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(data); }
    return fetch(API + path, o).then(function (r) { return r.json().catch(function () { return { success: false, message: 'Unexpected response (' + r.status + ').' }; }).then(function (j) { if (!j.success) { var e = new Error(j.message || 'Request failed'); e.errors = j.errors; e.status = r.status; throw e; } return j.data; }); });
  }
  var pill = function (s) { var c = { active: 'g', Active: 'g', success: 'g', pending: 'a', revoked: 'r', suspended: 'r', deactivated: 'r', failed: 'r', denied: 'r', Inactive: 'r', ended: '', expired: 'a', warning: 'a' }[s] || ''; return '<span class="sp-pill ' + c + '">' + esc(s) + '</span>'; };
  function modal(title, html) { $('#iam-mt').textContent = title; $('#iam-mb').innerHTML = html; $('#iam-modal').hidden = false; }
  function closeModal() { $('#iam-modal').hidden = true; } $('#iam-mx').onclick = closeModal;
  function confirmDo(text, fn) {
    var ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(10,20,40,.45);display:flex;align-items:center;justify-content:center;z-index:9999';
    ov.innerHTML = '<div style="background:#fff;border-radius:12px;padding:18px 20px;max-width:380px;box-shadow:0 10px 40px rgba(0,0,0,.25)"><p style="margin:0 0 16px;font-size:13.5px">' + esc(text) + '</p><div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn" id="cf-no">Cancel</button><button type="button" class="btn btn-primary" id="cf-yes">Confirm</button></div></div>';
    document.body.appendChild(ov);
    var close = function () { if (ov.parentNode) ov.parentNode.removeChild(ov); };
    ov.querySelector('#cf-no').onclick = close;
    ov.querySelector('#cf-yes').onclick = function () { close(); fn(); };
  }
  function promptDo(fields, text, fn) {
    var ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(10,20,40,.45);display:flex;align-items:center;justify-content:center;z-index:9999';
    var inputs = fields.map(function (f, i) { return '<label style="display:block;margin:10px 0 0;font-size:12.5px">' + esc(f.l) + '<input type="' + (f.type || 'text') + '" id="pf-' + i + '" style="display:block;width:100%;margin-top:4px" autocomplete="off"></label>'; }).join('');
    ov.innerHTML = '<div style="background:#fff;border-radius:12px;padding:18px 20px;max-width:380px;width:90%;box-shadow:0 10px 40px rgba(0,0,0,.25)"><p style="margin:0;font-size:13.5px">' + esc(text) + '</p>' + inputs + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button type="button" class="btn" id="pf-no">Cancel</button><button type="button" class="btn btn-primary" id="pf-yes">Confirm</button></div></div>';
    document.body.appendChild(ov);
    var close = function () { if (ov.parentNode) ov.parentNode.removeChild(ov); };
    ov.querySelector('#pf-no').onclick = close;
    var first = ov.querySelector('#pf-0'); if (first) first.focus();
    ov.querySelector('#pf-yes').onclick = function () {
      var vals = fields.map(function (f, i) { return ov.querySelector('#pf-' + i).value; });
      close(); fn.apply(null, vals);
    };
  }
  function fail(e) { msg(e.message || 'Request failed', false); }
  function opts(list, val, k, lab, blank) { return (blank === false ? '' : '<option value="">' + esc(blank || 'All') + '</option>') + list.map(function (x) { var v = typeof x === 'object' ? x[k || 'id'] : x, l = typeof x === 'object' ? x[lab || 'name'] : x; return '<option value="' + esc(v) + '"' + (String(v) === String(val) ? ' selected' : '') + '>' + esc(l) + '</option>'; }).join(''); }
  function table(cols, rows, onclickKey) { if (!rows.length) return '<div class="muted" style="padding:14px">No records found.</div>'; return '<div style="overflow:auto"><table class="sp-t" style="width:100%"><thead><tr>' + cols.map(function (c) { return '<th>' + esc(c[0]) + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.map(function (r) { return '<tr class="' + (onclickKey ? 'row' : '') + '"' + (onclickKey ? ' data-k="' + esc(r[onclickKey]) + '"' : '') + '>' + cols.map(function (c) { return '<td>' + (c[2] ? c[2](r) : esc(r[c[1]] == null ? '' : r[c[1]])) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>'; }
  function pager(d, id) { return '<div class="sp-pg"><span>' + d.total + ' record(s) · page ' + d.page + ' of ' + d.pages + '</span><button class="btn" data-pg="' + id + '" data-p="' + (d.page - 1) + '"' + (d.page <= 1 ? ' disabled' : '') + '>Prev</button><button class="btn" data-pg="' + id + '" data-p="' + (d.page + 1) + '"' + (d.page >= d.pages ? ' disabled' : '') + '>Next</button></div>'; }
  function kpis(list) { return '<div class="sp-kpis">' + list.map(function (k) { return '<div class="sp-kpi ' + (k[2] || '') + '"><b>' + esc(k[1]) + '</b><small>' + esc(k[0]) + '</small></div>'; }).join('') + '</div>'; }
  function formField(f, v) {
    var val = v != null ? v : (f.v != null ? f.v : ''), id = 'f_' + f.n, req = f.req ? ' <span class="req">*</span>' : '', ih;
    if (f.t === 'select') ih = '<select name="' + f.n + '" id="' + id + '" data-no-search>' + opts(f.o || [], val, f.k, f.lab, '— Select —') + '</select>';
    else if (f.t === 'multi') ih = '<select name="' + f.n + '" id="' + id + '" multiple size="5">' + (f.o || []).map(function (x) { return '<option value="' + x.id + '"' + ((val || []).map(String).indexOf(String(x.id)) >= 0 ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('') + '</select>';
    else if (f.t === 'textarea') ih = '<textarea name="' + f.n + '" id="' + id + '" rows="3">' + esc(val) + '</textarea>';
    else if (f.t === 'check') return '<label class="chk"><input type="checkbox" name="' + f.n + '"' + (val === true || val === 'true' || val === 1 ? ' checked' : '') + '> ' + esc(f.l) + '</label>';
    else ih = '<input type="' + (f.t || 'text') + '" name="' + f.n + '" id="' + id + '" value="' + esc(f.t === 'date' ? String(val).slice(0, 10) : val) + '"' + (f.min != null ? ' min="' + f.min + '"' : '') + '>';
    return '<label' + (f.full ? ' class="full"' : '') + '><span>' + esc(f.l) + req + '</span>' + ih + '<small class="sp-err" data-e="' + f.n + '"></small></label>';
  }
  function collect(form, fields) { var o = {}; fields.forEach(function (f) { var el = form.elements[f.n]; if (!el) return; if (f.t === 'check') o[f.n] = el.checked; else if (f.t === 'multi') o[f.n] = Array.prototype.filter.call(el.options, function (x) { return x.selected; }).map(function (x) { return Number(x.value); }); else if (f.t === 'number') o[f.n] = el.value === '' ? '' : Number(el.value); else o[f.n] = el.value === '' ? null : el.value; }); return o; }
  function showErr(form, e) { form.querySelectorAll('[data-e]').forEach(function (n) { n.textContent = ''; }); Object.keys(e.errors || {}).forEach(function (k) { var n = form.querySelector('[data-e="' + k + '"]'); if (n) n.textContent = e.errors[k]; }); }
  function formHtml(fields, vals, label) { return '<form id="iam-form" class="sp-f" novalidate>' + fields.map(function (f) { return formField(f, vals && vals[f.n]); }).join('') + '<div style="grid-column:1/-1;display:flex;gap:8px"><button class="btn btn-primary" type="submit">' + esc(label || 'Save') + '</button></div></form>'; }
  function bindForm(fields, submit, scope) { var form = $('#iam-form', scope); form.onsubmit = function (ev) { ev.preventDefault(); form.querySelectorAll('[data-e]').forEach(function (n) { n.textContent = ''; }); var cr = document.getElementById('c-result'); if (cr) cr.innerHTML = ''; var b = form.querySelector('button[type=submit]'); b.disabled = true; Promise.resolve(submit(collect(form, fields))).catch(function (e) { showErr(form, e); fail(e); }).then(function () { b.disabled = false; }); }; }
  function bindPager(fn) { body.querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { fn(Number(b.dataset.p)); }; }); }
  function setActions(l) { acts.innerHTML = l.join(''); }
  var btn = function (label, id, primary) { return '<button type="button" class="btn' + (primary ? ' btn-primary' : '') + '" data-a="' + id + '">' + esc(label) + '</button>'; };
  var loading = function (el) { (el || body).innerHTML = '<div class="card"><div class="card-b">Loading…</div></div>'; };
  var perm = function (p) { return REF && (REF.me.perms.indexOf('*') >= 0 || REF.me.perms.indexOf('users:' + p) >= 0); };

  /* ---------------- 1. System Users Directory ---------------- */
  var UF = { page: 1, per_page: 15 };
  function filtersBar() {
    return '<div class="sp-tools"><input id="u-q" placeholder="Search name, email, username, phone" value="' + esc(UF.q || '') + '" style="min-width:260px">' +
      '<select id="u-source"><option value="">All identities</option><option value="staff"' + (UF.source === 'staff' ? ' selected' : '') + '>Staff / admin</option><option value="app"' + (UF.source === 'app' ? ' selected' : '') + '>Customer / driver / transporter</option></select>' +
      '<select id="u-type">' + opts(REF.user_types, UF.user_type, null, null, 'All types') + '</select><select id="u-role">' + opts(REF.roles, UF.role, 'code', 'name', 'All roles') + '</select><select id="u-dept">' + opts(REF.departments, UF.department_id, 'id', 'name', 'All departments') + '</select><select id="u-branch">' + opts(REF.branches, UF.branch_id, 'id', 'name', 'All branches') + '</select>' +
      '<select id="u-status">' + opts(REF.statuses, UF.status, null, null, 'All statuses') + '</select><select id="u-tfa"><option value="">2FA: any</option><option value="enabled"' + (UF.tfa === 'enabled' ? ' selected' : '') + '>2FA enabled</option><option value="disabled"' + (UF.tfa === 'disabled' ? ' selected' : '') + '>2FA off</option></select><button class="btn" id="u-go">Apply</button><button class="btn" id="u-clear">Clear</button></div>';
  }
  function usersScreen() {
    setActions([perm('export') || perm('view') ? '<a class="btn" id="u-export" href="#">Export CSV</a>' : '', perm('create') ? '<a class="btn btn-primary" href="/admin/users/create-user">Add Admin User</a>' : '']);
    $('#u-export') && ($('#u-export').onclick = function (e) { e.preventDefault(); location.href = API + '/users/export' + qs(UF); });
    call('GET', '/summary').then(function (s) {
      body.innerHTML = kpis([['Staff accounts', s.staff], ['App accounts', s.app_accounts], ['2FA enabled', s.tfa], ['Suspended', s.suspended, 'pink'], ['Locked', s.locked, 'pink'], ['Active sessions', s.active_sessions]]) + filtersBar() + '<div class="card"><div class="card-b" id="u-list">Loading…</div></div>';
      var go = function () { UF = { page: 1, per_page: 15, q: $('#u-q').value, source: $('#u-source').value, user_type: $('#u-type').value, role: $('#u-role').value, department_id: $('#u-dept').value, branch_id: $('#u-branch').value, status: $('#u-status').value, tfa: $('#u-tfa').value }; loadUsers(); };
      $('#u-go').onclick = go; $('#u-q').onkeydown = function (e) { if (e.key === 'Enter') go(); }; $('#u-clear').onclick = function () { UF = { page: 1, per_page: 15 }; usersScreen(); };
      loadUsers(); if (Q.id) openUser(Q.id);
    }).catch(fail);
  }
  function loadUsers() {
    loading($('#u-list')); call('GET', '/users' + qs(UF)).then(function (d) {
      $('#u-list').innerHTML = table([['User ID', 'uid'], ['Name', 'name'], ['Username', 'username'], ['Email', 'email'], ['Phone', 'phone'], ['Type', 'user_type'], ['Role', 'role'], ['Department', 'department'], ['Designation', 'designation'], ['Branch', 'branch'], ['Status', 'account_status', function (r) { return pill(r.account_status); }], ['2FA', 'tfa_enabled', function (r) { return r.source === 'app' ? '—' : (r.tfa_enabled ? 'On' : 'Off'); }], ['Last login', 'last_login_at', function (r) { return dt(r.last_login_at); }], ['Created', 'created_at', function (r) { return dt(r.created_at); }]], d.rows, 'uid') + pager(d, 'users');
      $('#u-list').querySelectorAll('tr.row').forEach(function (tr) { tr.onclick = function () { openUser(tr.dataset.k); }; }); $('#u-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { UF.page = Number(b.dataset.p); loadUsers(); }; });
    }).catch(fail);
  }
  function openUser(uid) {
    call('GET', '/users/' + uid).then(function (d) {
      var u = d.user, staff = d.source === 'staff';
      var info = '<div class="sp-info">' + [['Name', u.name], ['Email', u.email], ['Phone', u.phone], ['Role', u.role], ['User type', u.user_type || u.account_type], ['Department', u.department], ['Designation', u.designation], ['Primary branch', u.branch], ['Status', staff ? u.account_status : (u.is_active ? 'active' : 'deactivated')], ['2FA', staff ? (u.tfa_enabled ? 'Enabled' : 'Off') : '—'], ['Last login', dt(u.last_login_at)], ['Access scope', u.access_scope]].map(function (x) { return '<div><small>' + x[0] + '</small><b>' + esc(x[1] == null || x[1] === '' ? '—' : x[1]) + '</b></div>'; }).join('') + '</div>';
      var a = perm('manage') ? '<div class="sp-actions">' + ['activate', 'deactivate', 'suspend', 'unlock'].map(function (x) { return btn(x[0].toUpperCase() + x.slice(1), 'st-' + x); }).join('') + (staff ? btn('Revoke all sessions', 'rv') + btn('Reset password', 'pw') + btn('Force password reset', 'fpw') + btn('Reset 2FA', 'tf') : '') + (staff && perm('edit') ? '<a class="btn" href="/admin/users/create-user?id=' + uid + '">Edit</a><a class="btn" href="/admin/users/access-control?id=' + u.id + '">Access scope</a>' : '') + '</div>' : '';
      var tabs = { Overview: info + a };
      if (staff) {
        tabs['Permissions (' + d.permissions.length + ')'] = '<p class="muted">Effective permissions of role <b>' + esc(u.role) + '</b></p><div style="display:flex;flex-wrap:wrap;gap:6px">' + (d.permissions.length ? d.permissions.map(function (p) { return '<span class="sp-pill">' + esc(p) + '</span>'; }).join('') : '<span class="muted">None</span>') + '</div>';
        tabs['Sessions'] = table([['Device', 'device'], ['Browser', 'browser'], ['IP', 'ip'], ['Login', 'login_at', function (r) { return dt(r.login_at); }], ['Last activity', 'last_activity', function (r) { return dt(r.last_activity); }], ['Status', 'status', function (r) { return pill(r.status); }]], d.sessions);
        tabs['Login history'] = table([['When', 'event_at', function (r) { return dt(r.event_at); }], ['IP', 'ip'], ['Browser', 'browser'], ['OS', 'os'], ['Status', 'status', function (r) { return pill(r.status); }], ['Reason', 'reason']], d.logins);
        tabs['Account history'] = table([['When', 'event_at', function (r) { return dt(r.event_at); }], ['Action', 'action'], ['By', 'actor_name'], ['Result', 'result', function (r) { return pill(r.result); }], ['Description', 'description']], d.history);
      }
      var names = Object.keys(tabs); modal(u.name + ' · ' + uid, '<div class="sp-tabs">' + names.map(function (n, i) { return '<button data-t="' + i + '" class="' + (i ? '' : 'on') + '">' + esc(n) + '</button>'; }).join('') + '</div>' + names.map(function (n, i) { return '<div data-p="' + i + '"' + (i ? ' hidden' : '') + '>' + tabs[n] + '</div>'; }).join(''));
      var mb = $('#iam-mb'); mb.querySelectorAll('.sp-tabs button').forEach(function (b) { b.onclick = function () { mb.querySelectorAll('.sp-tabs button').forEach(function (x) { x.classList.toggle('on', x === b); }); mb.querySelectorAll('[data-p]').forEach(function (p) { p.hidden = p.dataset.p !== b.dataset.t; }); }; });
      var act = function (path, text, label) { return function () { confirmDo(text, function () { call('POST', '/users/' + uid + path, {}).then(function (r) { closeModal(); msg(label + (r && r.reset_link ? ' Link (shown once): ' + location.origin + r.reset_link : ''), true); loadUsers(); }).catch(fail); }); }; };
      mb.querySelectorAll('[data-a]').forEach(function (b) { var id = b.dataset.a; b.onclick = id.indexOf('st-') === 0 ? act('/' + id.slice(3), 'Confirm: ' + id.slice(3) + ' ' + u.name + '?', 'Account updated.') : id === 'rv' ? act('/revoke-sessions', 'Revoke all sessions of ' + u.name + '?', 'Sessions revoked.') : id === 'pw' ? act('/password-reset', 'Issue a password-reset link?', 'Reset initiated.') : id === 'fpw' ? act('/force-password-reset', 'Force reset and sign the user out everywhere?', 'Forced reset issued.') : act('/2fa/reset', 'Reset 2FA for this user? They must re-enrol.', '2FA reset.'); });
    }).catch(fail);
  }

  /* ---------------- 2. Create & Edit Admin Users ---------------- */
  function createScreen() {
    var id = Q.id; var load = id ? call('GET', '/users/' + id) : Promise.resolve(null);
    load.then(function (d) {
      var u = d ? d.user : {}; var fields = [
        { n: 'name', l: 'Full name', req: 1 }, { n: 'username', l: 'Username' }, { n: 'email', l: 'Email', req: 1, t: 'email' }, { n: 'phone', l: 'Phone' },
        { n: 'user_type', l: 'User type', t: 'select', o: REF.user_types }, { n: 'role', l: 'Assigned role', t: 'select', o: REF.roles.filter(function (r) { return r.status === 'Active'; }), k: 'code', lab: 'name', req: 1 },
        { n: 'department_id', l: 'Department', t: 'select', o: REF.departments }, { n: 'designation', l: 'Designation' }, { n: 'branch_id', l: 'Primary branch', t: 'select', o: REF.branches }, { n: 'extra_branches', l: 'Additional authorised branches', t: 'multi', o: REF.branches },
        { n: 'reporting_manager_id', l: 'Reporting manager', t: 'select', o: REF.managers.filter(function (m) { return String(m.id) !== String(u.id); }) }, { n: 'expires_at', l: 'Account expiry date', t: 'date' }, { n: 'login_policy', l: 'Login access policy (e.g. office hours / IP note)' },
        { n: 'require_2fa', l: 'Require 2FA', t: 'check' }, { n: 'must_change_password', l: 'Require password change on first login', t: 'check', v: true }];
      if (id) fields = fields.filter(function (f) { return f.n !== 'extra_branches'; });
      setActions([id ? '<a class="btn" href="/admin/users/system-users?id=' + id + '">View user</a>' : '', '<a class="btn" href="/admin/users/system-users">Directory</a>']);
      body.innerHTML = '<div class="card"><div class="card-b"><div class="sp-note">No password is collected. A single-use secure invitation link is issued (valid 72 hours); the user sets their own password and the account activates after setup.</div>' + formHtml(fields, u, id ? 'Save changes' : 'Create user') + '</div></div><div id="c-result"></div>';
      bindForm(fields, function (v) {
        if (v.user_type === null) delete v.user_type;
        return call(id ? 'PUT' : 'POST', id ? '/users/' + id : '/users', v).then(function (r) {
          if (!id) { $('#c-result').innerHTML = '<div class="sp-msg ok"><b>User created (status: pending).</b> Share this one-time invitation link: <code>' + esc(location.origin + r.invitation_link) + '</code></div>'; $('#iam-form').reset(); msg('Admin user created and invitation issued.', true); }
          else msg('User updated.', true);
        });
      });
    }).catch(fail);
  }

  /* ---------------- 3. Role Management ---------------- */
  var RF = { page: 1, per_page: 15 };
  function rolesScreen() {
    setActions([perm('manage') ? btn('Create role', 'new', true) : '', btn('Compare roles', 'cmp')]);
    body.innerHTML = '<div class="sp-tools"><input id="r-q" placeholder="Search roles" value="' + esc(RF.q || '') + '"><select id="r-s"><option value="">All statuses</option><option>Active</option><option>Inactive</option></select><button class="btn" id="r-go">Apply</button></div><div class="card"><div class="card-b" id="r-list"></div></div>';
    $('#r-go').onclick = function () { RF.q = $('#r-q').value; RF.status = $('#r-s').value; RF.page = 1; loadRoles(); }; loadRoles();
    acts.querySelectorAll('[data-a]').forEach(function (b) { b.onclick = function () { b.dataset.a === 'new' ? roleForm(null) : compare(); }; }); if (Q.id) openRole(Q.id);
  }
  function loadRoles() {
    call('GET', '/roles' + qs(RF)).then(function (d) {
      $('#r-list').innerHTML = table([['Role', 'name', function (r) { return '<b>' + esc(r.name) + '</b><br><small class="muted">' + esc(r.code) + '</small>'; }], ['Category', 'category'], ['Members', 'members'], ['Permissions', 'permission_count'], ['Status', 'status', function (r) { return pill(r.status) + (r.is_system ? ' <span class="sp-pill p">system</span>' : ''); }], ['Created', 'created_at', function (r) { return dt(r.created_at); }]], d.rows, 'id') + pager(d, 'roles');
      $('#r-list').querySelectorAll('tr.row').forEach(function (tr) { tr.onclick = function () { openRole(tr.dataset.k); }; }); $('#r-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { RF.page = Number(b.dataset.p); loadRoles(); }; });
    }).catch(fail);
  }
  function roleForm(r) {
    var fields = [{ n: 'name', l: 'Role name', req: 1 }, { n: 'code', l: 'Role code (lowercase, no spaces)' }, { n: 'category', l: 'Role category', t: 'select', o: ['System', 'Operational', 'Finance', 'HR', 'Support', 'External', 'Custom'] }, { n: 'parent_id', l: 'Inherits permissions from', t: 'select', o: REF.roles.filter(function (x) { return !r || x.id !== r.id; }) }, { n: 'department_scope', l: 'Department scope' }, { n: 'branch_scope', l: 'Branch scope' }, { n: 'description', l: 'Description', t: 'textarea', full: 1 }];
    modal(r ? 'Edit role' : 'Create role', formHtml(fields, r || {}, r ? 'Save role' : 'Create role') + '<p class="muted">Permissions are assigned in the <a href="/admin/users/permission-matrix">Permission Matrix</a>.</p>');
    bindForm(fields, function (v) { if (v.parent_id) v.parent_id = Number(v.parent_id); return call(r ? 'PUT' : 'POST', r ? '/roles/' + r.id : '/roles', v).then(function () { closeModal(); msg('Role saved.', true); loadRoles(); }); });
  }
  function openRole(id) {
    Promise.all([call('GET', '/roles/' + id), call('GET', '/roles/' + id + '/users')]).then(function (x) {
      var r = x[0], m = x[1];
      modal(r.name, '<div class="sp-info"><div><small>Code</small><b>' + esc(r.code) + '</b></div><div><small>Category</small><b>' + esc(r.category) + '</b></div><div><small>Status</small><b>' + esc(r.status) + '</b></div><div><small>Permissions</small><b>' + r.permissions.length + '</b></div></div><p>' + esc(r.description || '') + '</p>' +
        '<div class="sp-actions">' + (perm('manage') ? btn('Edit', 'e') + btn('Duplicate', 'd') + btn(r.status === 'Active' ? 'Deactivate' : 'Activate', 'tg') : '') + '<a class="btn" href="/admin/users/permission-matrix?role=' + r.id + '">Permissions</a></div>' +
        '<h4>Members (' + m.length + ')</h4>' + table([['Name', 'name'], ['Email', 'email'], ['Status', 'account_status', function (u) { return pill(u.account_status); }], ['', 'id', function (u) { return perm('assign') ? '<button class="btn" data-rm="' + u.id + '">Remove</button>' : ''; }]], m) +
        (perm('assign') ? '<div class="sp-tools" style="margin-top:8px"><input id="ra-id" type="number" placeholder="User ID to assign"><button class="btn btn-primary" id="ra-go">Assign user</button></div>' : '') +
        '<h4>History</h4>' + table([['When', 'event_at', function (h) { return dt(h.event_at); }], ['Action', 'action'], ['By', 'actor_name'], ['Result', 'result']], r.history));
      var mb = $('#iam-mb'); mb.querySelectorAll('[data-a]').forEach(function (b) { b.onclick = function () { var a = b.dataset.a; if (a === 'e') roleForm(r); else if (a === 'd') call('POST', '/roles/' + id + '/duplicate', {}).then(function () { closeModal(); msg('Role duplicated.', true); loadRoles(); }).catch(fail); else confirmDo((r.status === 'Active' ? 'Deactivate' : 'Activate') + ' this role?', function () { call('POST', '/roles/' + id + (r.status === 'Active' ? '/deactivate' : '/activate'), {}).then(function () { closeModal(); msg('Role updated.', true); loadRoles(); }).catch(fail); }); }; });
      mb.querySelectorAll('[data-rm]').forEach(function (b) { b.onclick = function () { confirmDo('Remove this user from the role? They fall back to the read-only Viewer role.', function () { call('DELETE', '/roles/' + id + '/users/' + b.dataset.rm).then(function () { openRole(id); msg('Member removed.', true); loadRoles(); }).catch(fail); }); }; });
      if ($('#ra-go')) $('#ra-go').onclick = function () { call('POST', '/roles/' + id + '/users', { user_id: Number($('#ra-id').value) }).then(function () { openRole(id); msg('Role assigned.', true); loadRoles(); }).catch(fail); };
    }).catch(fail);
  }
  function compare() {
    modal('Compare roles', '<div class="sp-tools"><select id="c-a">' + opts(REF.roles, '', 'id', 'name', 'Role A') + '</select><select id="c-b">' + opts(REF.roles, '', 'id', 'name', 'Role B') + '</select><button class="btn btn-primary" id="c-go">Compare</button></div><div id="c-out"></div>');
    $('#c-go').onclick = function () { call('GET', '/roles/compare' + qs({ a: $('#c-a').value, b: $('#c-b').value })).then(function (d) { var l = function (a) { return a.length ? a.map(function (p) { return '<span class="sp-pill">' + esc(p) + '</span>'; }).join(' ') : '<span class="muted">none</span>'; }; $('#c-out').innerHTML = '<p>' + d.common + ' permissions in common.</p><h4>Only ' + esc(d.a.name) + '</h4>' + l(d.only_a) + '<h4>Only ' + esc(d.b.name) + '</h4>' + l(d.only_b); }).catch(fail); };
  }

  /* ---------------- 4. Permission Matrix ---------------- */
  var MX = null;
  function matrixScreen() {
    body.innerHTML = '<div class="sp-tools"><label>Role <select id="m-role">' + opts(REF.roles, Q.role, 'id', 'name', '— Select role —') + '</select></label><span id="m-tools" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"></span></div><div id="m-body"><div class="card"><div class="card-b muted">Select a role to edit its permissions.</div></div></div>';
    $('#m-role').onchange = function () { loadMatrix($('#m-role').value); }; if (Q.role) loadMatrix(Q.role);
  }
  function loadMatrix(id) {
    if (!id) return; loading($('#m-body'));
    call('GET', '/permission-matrix/' + id).then(function (m) {
      MX = m; var ro = !perm('configure') || m.protected;
      $('#m-tools').innerHTML = ro ? '<span class="sp-pill a">' + (m.protected ? 'Protected role: always full access' : 'Read-only') + '</span>' : '<button class="btn" id="m-all">Select all</button><button class="btn" id="m-none">Deselect all</button><select id="m-copy" data-no-search>' + opts(REF.roles.filter(function (r) { return String(r.id) !== String(id); }), '', 'id', 'name', 'Copy from role…') + '</select><button class="btn btn-primary" id="m-save">Save changes</button><label class="sp-chk"><input type="checkbox" id="m-force"> force re-login of members</label><button class="btn" id="m-hist">History</button>';
      var rows = m.modules.map(function (x) { return '<tr><td><b>' + esc(x.title) + '</b><br><small class="muted">' + x.screens.length + ' screens · ' + esc(x.key) + '</small></td>' + m.actions.map(function (a) { return '<td><input type="checkbox" data-k="' + esc(x.key + ':' + a) + '"' + (x.granted.indexOf(a) >= 0 ? ' checked' : '') + (ro ? ' disabled' : '') + '></td>'; }).join('') + '<td><input type="checkbox" data-row="' + esc(x.key) + '"' + (m.actions.every(function (a) { return x.granted.indexOf(a) >= 0; }) ? ' checked' : '') + (ro ? ' disabled' : '') + '></td></tr>'; }).join('');
      $('#m-body').innerHTML = '<div class="card"><div class="card-b" style="overflow:auto"><table class="sp-t sp-mx" style="width:100%"><thead><tr><th>Module</th>' + m.actions.map(function (a) { return '<th>' + esc(a.replace('_', ' ')) + '</th>'; }).join('') + '<th>All</th></tr></thead><tbody>' + rows + '</tbody></table></div></div><p class="muted">Effective permissions after inheritance: ' + m.effective.length + '.</p>';
      var boxes = function () { return $('#m-body').querySelectorAll('input[data-k]'); };
      var syncRows = function () { $('#m-body').querySelectorAll('input[data-row]').forEach(function (c) { var bs = $('#m-body').querySelectorAll('input[data-k^="' + c.dataset.row + ':"]'); c.checked = bs.length > 0 && Array.prototype.every.call(bs, function (b) { return b.checked; }); }); };
      boxes().forEach(function (b) { b.addEventListener('change', syncRows); });
      $('#m-body').querySelectorAll('input[data-row]').forEach(function (c) { c.onchange = function () { $('#m-body').querySelectorAll('input[data-k^="' + c.dataset.row + ':"]').forEach(function (b) { b.checked = c.checked; }); }; });
      if (!ro) {
        $('#m-all').onclick = function () { boxes().forEach(function (b) { b.checked = true; }); syncRows(); }; $('#m-none').onclick = function () { boxes().forEach(function (b) { b.checked = false; }); syncRows(); };
        $('#m-save').onclick = function () { var keys = []; boxes().forEach(function (b) { if (b.checked) keys.push(b.dataset.k); }); call('PUT', '/permission-matrix/' + id, { permissions: keys, force_relogin: $('#m-force').checked }).then(function () { msg('Permission matrix saved. Cache refreshed.', true); loadMatrix(id); }).catch(fail); };
        $('#m-copy').onchange = function () { var s = $('#m-copy').value; if (!s) return; confirmDo('Replace this role\'s permissions with those of the selected role?', function () { call('PUT', '/permission-matrix/' + id, { copy_from: Number(s) }).then(function () { msg('Permissions copied.', true); loadMatrix(id); }).catch(fail); }); };
        $('#m-hist').onclick = function () { call('GET', '/permission-matrix/' + id + '/history').then(function (h) { modal('Permission history', table([['When', 'event_at', function (r) { return dt(r.event_at); }], ['By', 'actor_name'], ['Description', 'description']], h.rows)); }).catch(fail); };
      }
    }).catch(fail);
  }

  /* ---------------- 5. Department & Branch Access ---------------- */
  var AF = { page: 1, per_page: 15 };
  function accessScreen() {
    body.innerHTML = '<div class="sp-tools"><input id="a-q" placeholder="Search user" value="' + esc(AF.q || '') + '"><select id="a-d">' + opts(REF.departments, AF.department_id, 'id', 'name', 'All departments') + '</select><select id="a-s">' + opts(REF.scopes, AF.access_scope, null, null, 'All scopes') + '</select><button class="btn" id="a-go">Apply</button></div><div class="card"><div class="card-b" id="a-list"></div></div>';
    $('#a-go').onclick = function () { AF.q = $('#a-q').value; AF.department_id = $('#a-d').value; AF.access_scope = $('#a-s').value; AF.page = 1; loadAccess(); }; loadAccess(); if (Q.id) openAccess(Q.id);
  }
  function loadAccess() {
    call('GET', '/access' + qs(AF)).then(function (d) {
      $('#a-list').innerHTML = table([['User', 'name'], ['Role', 'role'], ['Department', 'department'], ['Designation', 'designation'], ['Primary branch', 'primary_branch'], ['Branches', 'branch_count'], ['Scope', 'access_scope'], ['Effective', 'scope_effective_from', function (r) { return dt(r.scope_effective_from); }], ['Expires', 'scope_expires_at', function (r) { return dt(r.scope_expires_at); }], ['Status', 'account_status', function (r) { return pill(r.account_status); }]], d.rows, 'id') + pager(d, 'access');
      $('#a-list').querySelectorAll('tr.row').forEach(function (tr) { tr.onclick = function () { openAccess(tr.dataset.k); }; }); $('#a-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { AF.page = Number(b.dataset.p); loadAccess(); }; });
    }).catch(fail);
  }
  function openAccess(uid) {
    call('GET', '/users/' + uid + '/access-scope').then(function (s) {
      var active = s.branches.filter(function (b) { return b.status === 'Active'; });
      var fields = [{ n: 'department_id', l: 'Department', t: 'select', o: REF.departments }, { n: 'designation', l: 'Designation' }, { n: 'primary_branch_id', l: 'Primary branch', t: 'select', o: REF.branches }, { n: 'branch_ids', l: 'Additional authorised branches', t: 'multi', o: REF.branches }, { n: 'access_scope', l: 'Access scope', t: 'select', o: REF.scopes }, { n: 'reporting_manager_id', l: 'Reporting manager', t: 'select', o: REF.managers.filter(function (m) { return m.id !== s.user_id; }) }, { n: 'effective_from', l: 'Effective date', t: 'date' }, { n: 'expires_at', l: 'Expiry date', t: 'date' }];
      var vals = { department_id: s.department_id, designation: s.designation, primary_branch_id: s.primary_branch_id, branch_ids: active.map(function (b) { return b.branch_id; }), access_scope: s.access_scope, reporting_manager_id: s.reporting_manager_id, effective_from: s.effective_from, expires_at: s.expires_at };
      modal('Access · ' + s.name + ' (' + s.role + ')', '<p class="muted">Status: ' + esc(s.status) + ' · enforced server-side in directory, session and role queries.</p>' + (perm('manage') ? formHtml(fields, vals, 'Save access') + '<div class="sp-actions">' + btn('Revoke all branch access', 'rv') + '</div>' : '') +
        '<h4>Branch assignments</h4>' + table([['Branch', 'name'], ['Primary', 'is_primary', function (b) { return b.is_primary ? 'Yes' : ''; }], ['Status', 'status', function (b) { return pill(b.status === 'Revoked' ? 'revoked' : 'active'); }], ['', 'branch_id', function (b) { return perm('manage') && b.status === 'Active' && !b.is_primary ? '<button class="btn" data-rb="' + b.branch_id + '">Remove</button>' : ''; }]], s.branches) + '<h4>Access history</h4>' + table([['When', 'event_at', function (h) { return dt(h.event_at); }], ['By', 'actor_name'], ['Action', 'action']], s.history));
      if (perm('manage')) { bindForm(fields, function (v) { return call('PUT', '/users/' + uid + '/access-scope', v).then(function () { msg('Access saved.', true); openAccess(uid); loadAccess(); }); }); }
      $('#iam-mb').querySelectorAll('[data-rb]').forEach(function (b) { b.onclick = function () { confirmDo('Remove access to this branch?', function () { call('DELETE', '/users/' + uid + '/branches/' + b.dataset.rb).then(function () { msg('Branch access removed.', true); openAccess(uid); loadAccess(); }).catch(fail); }); }; });
      var rv = $('#iam-mb [data-a=rv]'); if (rv) rv.onclick = function () { confirmDo('Revoke ALL branch access for this user?', function () { call('POST', '/users/' + uid + '/access/revoke', {}).then(function () { msg('Access revoked.', true); openAccess(uid); loadAccess(); }).catch(fail); }); };
    }).catch(fail);
  }

  /* ---------------- 6. Login History & Active Sessions ---------------- */
  var SF = { page: 1, per_page: 15 }, LF = { page: 1, per_page: 15 }, tab = 'sessions';
  function sessionsScreen() {
    setActions([btn('Revoke my other sessions', 'ro'), '<a class="btn" id="l-export" href="#">Export login report</a>']);
    $('#l-export').onclick = function (e) { e.preventDefault(); location.href = API + '/login-history/export' + qs(LF); };
    acts.querySelector('[data-a=ro]').onclick = function () { confirmDo('Sign out all your other sessions?', function () { call('POST', '/sessions/revoke-others', {}).then(function (r) { msg(r.revoked + ' session(s) revoked.', true); drawSessions(); }).catch(fail); }); };
    call('GET', '/summary').then(function (s) {
      body.innerHTML = kpis([['Active sessions', s.active_sessions], ['Logins (24h)', s.logins_24h, 'green'], ['Failed attempts (24h)', s.failed_24h, 'pink'], ['Locked accounts', s.locked, 'pink']]) + '<div class="sp-tabs"><button data-t="sessions" class="on">Active sessions</button><button data-t="history">Login history</button></div><div id="l-body"></div>';
      body.querySelectorAll('.sp-tabs button').forEach(function (b) { b.onclick = function () { tab = b.dataset.t; body.querySelectorAll('.sp-tabs button').forEach(function (x) { x.classList.toggle('on', x === b); }); tab === 'sessions' ? drawSessions() : drawLogins(); }; }); drawSessions();
    }).catch(fail);
  }
  function drawSessions() {
    $('#l-body').innerHTML = '<div class="sp-tools"><input id="s-q" placeholder="Search user / IP" value="' + esc(SF.q || '') + '"><select id="s-st"><option value="">Active only</option><option value="revoked">Revoked</option><option value="expired">Expired</option><option value="ended">Ended (logout)</option></select><button class="btn" id="s-go">Apply</button></div><div class="card"><div class="card-b" id="s-list">Loading…</div></div>';
    $('#s-go').onclick = function () { SF.q = $('#s-q').value; SF.status = $('#s-st').value; SF.page = 1; drawSessions(); };
    call('GET', '/sessions' + qs(SF)).then(function (d) {
      $('#s-list').innerHTML = table([['Session', 'id'], ['User', 'user_name'], ['Device', 'device'], ['Browser / OS', 'browser', function (r) { return esc(r.browser + ' · ' + r.os); }], ['IP', 'ip'], ['Login', 'login_at', function (r) { return dt(r.login_at); }], ['Last activity', 'last_activity', function (r) { return dt(r.last_activity); }], ['Expiry', 'expires_at', function (r) { return dt(r.expires_at); }], ['Status', 'status', function (r) { return pill(r.status); }], ['', 'id', function (r) { return r.status === 'active' && perm('manage') ? '<div style="display:flex;gap:6px;flex-wrap:nowrap;white-space:nowrap"><button class="btn" data-rs="' + r.id + '">Revoke</button><button class="btn" data-fu="' + r.user_id + '">Force logout</button></div>' : esc(r.revoked_reason || ''); }]], d.rows) + pager(d, 's');
      $('#s-list').querySelectorAll('[data-rs]').forEach(function (b) { b.onclick = function () { confirmDo('Revoke this session? It stops working immediately.', function () { call('POST', '/sessions/' + b.dataset.rs + '/revoke', {}).then(function () { msg('Session revoked.', true); drawSessions(); }).catch(fail); }); }; });
      $('#s-list').querySelectorAll('[data-fu]').forEach(function (b) { b.onclick = function () { confirmDo('Force logout this user from every session?', function () { call('POST', '/users/' + b.dataset.fu + '/force-logout', {}).then(function (r) { msg(r.revoked + ' session(s) revoked.', true); drawSessions(); }).catch(fail); }); }; });
      $('#s-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { SF.page = Number(b.dataset.p); drawSessions(); }; });
    }).catch(fail);
  }
  function drawLogins() {
    $('#l-body').innerHTML = '<div class="sp-tools"><input id="h-q" placeholder="Search username / IP" value="' + esc(LF.q || '') + '"><select id="h-st"><option value="">All results</option><option value="success"' + (LF.status === 'success' ? ' selected' : '') + '>Successful</option><option value="failed"' + (LF.status === 'failed' ? ' selected' : '') + '>Failed</option></select><label>From <input type="date" id="h-f" value="' + esc(LF.from || '') + '"></label><label>To <input type="date" id="h-t" value="' + esc(LF.to || '') + '"></label><button class="btn" id="h-go">Apply</button></div><div class="card"><div class="card-b" id="h-list">Loading…</div></div>';
    $('#h-go').onclick = function () { LF.q = $('#h-q').value; LF.status = $('#h-st').value; LF.from = $('#h-f').value; LF.to = $('#h-t').value; LF.page = 1; drawLogins(); };
    call('GET', '/login-history' + qs(LF)).then(function (d) {
      $('#h-list').innerHTML = table([['Event', 'id'], ['Username', 'username'], ['Date / time', 'event_at', function (r) { return dt(r.event_at); }], ['IP', 'ip'], ['Device', 'device'], ['Browser', 'browser'], ['OS', 'os'], ['Status', 'status', function (r) { return pill(r.status); }], ['Reason', 'reason', function (r) { return r.reason ? esc(r.reason) : ''; }]], d.rows) + pager(d, 'h');
      $('#h-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { LF.page = Number(b.dataset.p); drawLogins(); }; });
    }).catch(fail);
  }

  /* ---------------- 7. Security Events & Audit Logs ---------------- */
  var EF = { page: 1, per_page: 15 }, evOnly = false;
  function auditScreen() {
    setActions(['<a class="btn" id="e-export" href="#">Export report</a>']); $('#e-export').onclick = function (e) { e.preventDefault(); location.href = API + (evOnly ? '/security-events/export' : '/audit-logs/export') + qs(EF); };
    call('GET', '/summary').then(function (s) {
      body.innerHTML = kpis([['Events (24h)', s.events_24h], ['Failed logins (24h)', s.failed_24h, 'pink'], ['Active sessions', s.active_sessions], ['Locked accounts', s.locked, 'pink']]) + '<div class="sp-tabs"><button data-t="0" class="on">All audit logs</button><button data-t="1">Security events</button></div><div class="sp-tools"><input id="e-q" placeholder="Search description / user / action" value="' + esc(EF.q || '') + '"><select id="e-m"><option value="">All modules</option><option>users</option><option>auth</option></select><input id="e-a" placeholder="Event type (e.g. role_created)" value="' + esc(EF.action || '') + '"><select id="e-r"><option value="">Any result</option><option value="success">Success</option><option value="failure">Failure</option><option value="denied">Denied</option></select><label>From <input type="date" id="e-f"></label><label>To <input type="date" id="e-t"></label><button class="btn" id="e-go">Apply</button></div><div class="card"><div class="card-b" id="e-list"></div></div>';
      body.querySelectorAll('.sp-tabs button').forEach(function (b) { b.onclick = function () { evOnly = b.dataset.t === '1'; body.querySelectorAll('.sp-tabs button').forEach(function (x) { x.classList.toggle('on', x === b); }); EF.page = 1; loadAudit(); }; });
      $('#e-go').onclick = function () { EF = { page: 1, per_page: 15, q: $('#e-q').value, module: $('#e-m').value, action: $('#e-a').value, result: $('#e-r').value, from: $('#e-f').value, to: $('#e-t').value }; loadAudit(); }; loadAudit(); if (Q.id) openAudit(Q.id);
    }).catch(fail);
  }
  function loadAudit() {
    loading($('#e-list')); call('GET', (evOnly ? '/security-events' : '/audit-logs') + qs(EF)).then(function (d) {
      $('#e-list').innerHTML = table([['Event', 'id'], ['When', 'event_at', function (r) { return dt(r.event_at); }], ['User', 'actor_name'], ['Role', 'actor_role'], ['Action', 'action'], ['Module', 'module'], ['Resource', 'resource_type', function (r) { return esc((r.resource_type || '') + (r.resource_id ? ' #' + r.resource_id : '')); }], ['Result', 'result', function (r) { return pill(r.result); }], ['IP', 'ip'], ['Description', 'description']], d.rows, 'id') + pager(d, 'e');
      $('#e-list').querySelectorAll('tr.row').forEach(function (tr) { tr.onclick = function () { openAudit(tr.dataset.k); }; }); $('#e-list').querySelectorAll('[data-pg]').forEach(function (b) { b.onclick = function () { EF.page = Number(b.dataset.p); loadAudit(); }; });
    }).catch(fail);
  }
  function openAudit(id) {
    call('GET', '/audit-logs/' + id).then(function (a) {
      var js = function (v) { return '<pre style="white-space:pre-wrap;background:#f4f7fb;padding:8px;border-radius:8px;font-size:12px">' + esc(v == null ? '—' : JSON.stringify(v, null, 2)) + '</pre>'; };
      modal('Event #' + a.id + ' · ' + a.action, '<div class="sp-info">' + [['When', dt(a.event_at)], ['User', a.actor_name], ['Role', a.actor_role], ['Module', a.module], ['Resource', (a.resource_type || '') + ' ' + (a.resource_id || '')], ['Result', a.result], ['IP', a.ip], ['Device', a.device]].map(function (x) { return '<div><small>' + x[0] + '</small><b>' + esc(x[1] || '—') + '</b></div>'; }).join('') + '</div><p>' + esc(a.description || '') + '</p><h4>Previous value</h4>' + js(a.previous_value) + '<h4>New value</h4>' + js(a.new_value) + '<p class="muted">Audit records are append-only; secrets are never stored.</p>');
    }).catch(fail);
  }

  /* ---------------- 8. Security Policies & 2FA ---------------- */
  function policiesScreen() {
    Promise.all([call('GET', '/security-policies'), call('GET', '/2fa/status')]).then(function (x) {
      var p = x[0], t = x[1]; var ro = !perm('configure');
      var fields = [{ n: 'min_length', l: 'Minimum password length', t: 'number' }, { n: 'expiry_days', l: 'Password expiry (days, 0 = never)', t: 'number' }, { n: 'reuse_blocked', l: 'Block reuse of last N passwords', t: 'number' }, { n: 'failed_threshold', l: 'Failed-login threshold', t: 'number' }, { n: 'lockout_minutes', l: 'Lockout duration (minutes)', t: 'number' }, { n: 'session_timeout_min', l: 'Session timeout (idle minutes)', t: 'number' }, { n: 'max_sessions', l: 'Max concurrent sessions', t: 'number' },
        { n: 'enforce_2fa_roles', l: 'Roles that must use 2FA', t: 'multi', o: REF.roles.map(function (r) { return { id: r.code, name: r.name }; }) },
        { n: 'require_upper', l: 'Require upper + lower case', t: 'check' }, { n: 'require_number', l: 'Require a number', t: 'check' }, { n: 'require_symbol', l: 'Require a symbol', t: 'check' }, { n: 'login_notifications', l: 'Login notifications', t: 'check' }, { n: 'suspicious_alerts', l: 'Suspicious login alerts', t: 'check' }, { n: 'privileged_require_2fa', l: 'Require 2FA for Super Admins', t: 'check' }];
      body.innerHTML = '<div class="sp-grid"><div class="card"><div class="card-h" style="padding:12px 16px"><b>Password & account policy</b></div><div class="card-b">' + (ro ? '<div class="sp-note">Read-only: you lack users:configure.</div>' : '') + formHtml(fields, p, 'Save policy') + '<p class="muted">Safe recovery: a Super Admin can unlock accounts from the directory, or run <code>node scripts/iam-unlock.js &lt;email&gt;</code> on the server. 2FA enforcement requires your own authenticator first.</p></div></div>' +
        '<div class="card"><div class="card-h" style="padding:12px 16px"><b>My two-factor authentication (TOTP)</b></div><div class="card-b" id="tfa"></div></div></div>';
      // multi-select of role codes: set values manually (ids are codes)
      var sel = $('#f_enforce_2fa_roles'); if (sel) Array.prototype.forEach.call(sel.options, function (o) { o.selected = (p.enforce_2fa_roles || []).indexOf(o.value) >= 0; });
      var form = $('#iam-form'); form.onsubmit = function (ev) { ev.preventDefault(); if (ro) return fail(new Error('Not permitted.')); var v = collect(form, fields); v.enforce_2fa_roles = Array.prototype.filter.call(sel.options, function (o) { return o.selected; }).map(function (o) { return o.value; }); call('PUT', '/security-policies', v).then(function () { msg('Security policy saved.', true); }).catch(function (e) { showErr(form, e); fail(e); }); };
      drawTfa(t);
    }).catch(fail);
  }
  function drawTfa(t) {
    var el = $('#tfa'); el.innerHTML = '<p>Status: ' + (t.enabled ? '<span class="sp-pill g">Enabled</span>' : '<span class="sp-pill r">Not enabled</span>') + (t.required ? ' <span class="sp-pill a">Required for your account</span>' : '') + ' · recovery codes left: ' + t.recovery_codes_left + '</p><div id="tfa-x"></div><div class="sp-actions">' + (t.enabled ? btn('Regenerate recovery codes', 'rg') + (t.required ? '' : btn('Disable 2FA', 'ds')) : btn('Enable authenticator app', 'en', true)) + '</div>';
    var x = $('#tfa-x'); var codes = function (c) { x.innerHTML = '<div class="sp-note"><b>Recovery codes — shown once. Store them safely.</b><pre>' + esc(c.join('\n')) + '</pre></div>'; };
    var go = el.querySelector('[data-a=en]'); if (go) go.onclick = function () { call('POST', '/2fa/enroll', {}).then(function (r) { go.style.display = 'none'; x.innerHTML = '<div class="sp-note">Add this key to your authenticator app (TOTP, 6 digits, 30 s):<br><code style="font-size:14px;word-break:break-all">' + esc(r.secret) + '</code><br><small style="display:block;word-break:break-all;overflow-wrap:anywhere;margin-top:4px">' + esc(r.otpauth) + '</small></div><div class="sp-tools"><input id="tf-c" placeholder="6-digit code" maxlength="6" inputmode="numeric" autocomplete="one-time-code"><button class="btn btn-primary" id="tf-v">Verify & enable</button></div>'; $('#tf-v').onclick = function () { call('POST', '/2fa/verify', { code: $('#tf-c').value }).then(function (v) { msg('2FA enabled.', true); drawTfa({ enabled: true, required: t.required, recovery_codes_left: v.recovery_codes.length }); codes(v.recovery_codes); }).catch(fail); }; }).catch(fail); };
    var rg = el.querySelector('[data-a=rg]'); if (rg) rg.onclick = function () { promptDo([{ l: 'Enter a current authenticator code' }], 'Regenerate recovery codes', function (c) { if (c) call('POST', '/2fa/recovery-codes/regenerate', { code: c }).then(function (v) { codes(v.recovery_codes); msg('New recovery codes generated.', true); }).catch(fail); }); };
    var ds = el.querySelector('[data-a=ds]'); if (ds) ds.onclick = function () { promptDo([{ l: 'Current password', type: 'password' }, { l: 'Current authenticator code' }], 'Disable 2FA', function (pw, c) { if (!pw) return; call('POST', '/2fa/disable', { password: pw, code: c }).then(function () { msg('2FA disabled.', true); drawTfa({ enabled: false, required: false, recovery_codes_left: 0 }); }).catch(fail); }); };
  }

  /* ---------------- boot ---------------- */
  call('GET', '/reference').then(function (r) {
    REF = r; var s = { 'system-users': usersScreen, 'create-user': createScreen, 'role-management': rolesScreen, 'permission-matrix': matrixScreen, 'access-control': accessScreen, 'login-sessions': sessionsScreen, 'security-audit': auditScreen, 'security-policies': policiesScreen }[SCREEN]; if (s) s();
  }).catch(function (e) { body.innerHTML = '<div class="sp-msg err">' + esc(e.status === 403 ? 'You do not have permission to view this page.' : (e.message || 'Failed to load.')) + '</div>'; });
})();
