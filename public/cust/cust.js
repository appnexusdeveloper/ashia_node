/* Customers & Corporate SPA: one script drives the 9 menu pages (list / new / detail / edit). Data comes only from /admin/customers-api. */
(() => {
  const R = document.getElementById('cu-root'); const { base: BASE, token: TOKEN, slug: SLUG, mode: MODE, id: ID } = R.dataset;
  const PAGE = '/admin/customers/'; let REF = null; let PERM = {};
  const $ = (s, r) => (r || document).querySelector(s); const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const d10 = (v) => (v ? String(v).slice(0, 10) : '—'); const dt = (v) => { if (!v) return '—'; var s = String(v); if (/(Z|[+-]\d\d:?\d\d)$/i.test(s)) { var x = new Date(s); if (!isNaN(x.getTime())) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes()); } } return s.replace('T', ' ').slice(0, 16); };
  const money = (v, c) => (v == null || v === '' ? '—' : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${c || 'XAF'}`);
  const PILL = { Active: 'green', Approved: 'green', Verified: 'green', Paid: 'green', Delivered: 'green', Uploaded: 'blue', 'Under Review': 'blue', Pending: 'amber', 'Pending Upload': 'amber', 'Pending Approval': 'amber', 'Info Required': 'amber', 'Additional Information Required': 'amber', Restricted: 'amber', Rejected: 'red', Suspended: 'red', Expired: 'red', Closed: 'grey', Inactive: 'grey', 'Not Submitted': 'grey', None: 'grey', 'Not Applicable': 'grey' };
  const pill = (s) => `<span class="sh-pill ${PILL[s] || ''}">${esc(s || '—')}</span>`;
  const toast = (msg, bad) => { const t = $('#sh-toast'); const n = document.createElement('div'); n.textContent = msg; n.style.background = bad ? '#b42318' : '#14753a'; t.appendChild(n); setTimeout(() => n.remove(), 5000); };
  const qs = (o) => { const p = new URLSearchParams(); Object.keys(o).forEach((k) => { if (o[k] !== '' && o[k] != null) p.set(k, o[k]); }); return p.toString(); };
  const fail = (e) => toast(e.message || 'Something went wrong.', true);
  function api(method, path, body, isForm) {
    const o = { method, headers: { 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, credentials: 'same-origin' };
    if (body) { if (isForm) o.body = body; else { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); } }
    return fetch(BASE + path, o).then((r) => r.json().catch(() => ({ success: false, message: `Unexpected response (${r.status}).` })).then((j) => {
      if (!r.ok || !j.success) { const e = new Error(j.message || `Request failed (${r.status}).`); e.errors = j.errors; e.status = r.status; throw e; } return j.data;
    }));
  }
  const kv = (pairs) => `<dl class="sh-kv">${pairs.map((p) => `<dt>${esc(p[0])}</dt><dd>${p[2] ? p[1] : esc(p[1] == null || p[1] === '' ? '—' : p[1])}</dd>`).join('')}</dl>`;
  const empty = (m) => `<div class="sh-empty">${esc(m)}</div>`;
  const card = (title, body, extra) => `<div class="sh-card">${title ? `<h3>${title}${extra ? `<span style="float:right">${extra}</span>` : ''}</h3>` : ''}${body}</div>`;
  const table = (head, rowsArr, emptyMsg) => (rowsArr.length ? `<table class="sh-tbl"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rowsArr.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>` : empty(emptyMsg || 'No records yet.'));
  const kpis = (arr) => `<div class="sh-kpis">${arr.map((k) => `<div class="sh-kpi"><b>${esc(k[1])}</b><span>${esc(k[0])}</span></div>`).join('')}</div>`;
  const btn = (act, label, extra, primary) => `<button type="button" class="btn${primary ? ' btn-primary' : ''}" data-act="${act}" ${extra || ''}>${esc(label)}</button>`;
  const link = (href, label) => `<a class="btn" href="${href}">${esc(label)}</a>`;
  const timeline = (rows2) => (rows2.length ? `<div class="sh-tl">${rows2.map((h) => `<div><b>${esc(h.action)}</b>${h.from_status || h.to_status ? ` ${h.from_status ? esc(h.from_status) + ' → ' : ''}${pill(h.to_status)}` : ''}${h.entity ? ` <span class="sh-pill grey">${esc(h.entity)}</span>` : ''}${h.remarks ? `<br>${esc(h.remarks)}` : ''}<br><small>${esc(h.actor_name || 'System')} · ${dt(h.created_at)}</small></div>`).join('')}</div>` : empty('No history recorded yet.'));
  const pager = (m) => `<div class="sh-pg"><span>${m.total} record${m.total === 1 ? '' : 's'} · page ${m.page} of ${m.pages}</span><button class="btn" data-pg="${m.page - 1}"${m.page <= 1 ? ' disabled' : ''}>Prev</button><button class="btn" data-pg="${m.page + 1}"${m.page >= m.pages ? ' disabled' : ''}>Next</button></div>`;
  const ref = () => (REF ? Promise.resolve(REF) : api('GET', '/reference').then((r) => { REF = r; return r; }));

  // ── forms ──
  const opt = (o, v) => (o || []).map((x) => { const val = Array.isArray(x) ? x[0] : x; const lab = Array.isArray(x) ? x[1] : x; return `<option value="${esc(val)}"${String(v) === String(val) ? ' selected' : ''}>${esc(lab)}</option>`; }).join('');
  function fields(list, vals) {
    vals = vals || {};
    return `<div class="sh-f">${list.filter((f) => f).map((f) => {
      const v = vals[f.n] == null ? (f.d == null ? '' : f.d) : vals[f.n]; const a = `name="${f.n}"${f.req ? ' required' : ''}${f.dis ? ' disabled' : ''}`; let inp;
      if (f.t === 'select') inp = `<select ${a}><option value="">${f.ph || 'Select…'}</option>${opt(f.o, v)}</select>`;
      else if (f.t === 'textarea') inp = `<textarea ${a}>${esc(v)}</textarea>`;
      else if (f.t === 'checkbox') return `<label class="chk ${f.full ? 'full' : ''}"><input type="checkbox" name="${f.n}"${v === true || v === 1 || v === '1' || v === 'true' ? ' checked' : ''}> ${esc(f.l)}</label>`;
      else if (f.t === 'multi') { const arr = [].concat(v || []); inp = `<div style="display:flex;flex-wrap:wrap;gap:4px 14px;font-weight:400">${(f.o || []).map((x) => `<label class="chk" style="font-weight:400"><input type="checkbox" data-multi="${f.n}" value="${esc(x)}"${arr.includes(x) ? ' checked' : ''}> ${esc(x)}</label>`).join('')}</div>`; }
      else if (f.t === 'file') inp = `<input type="file" ${a} accept=".pdf,.jpg,.jpeg,.png">`;
      else inp = `<input type="${f.t || 'text'}" ${a} value="${esc(v)}"${f.step ? ` step="${f.step}"` : ''}${f.list ? ` list="${f.list}"` : ''}${f.ph ? ` placeholder="${esc(f.ph)}"` : ''}>`;
      return `<label class="${f.full ? 'full' : ''}" data-f="${f.n}">${esc(f.l)}${f.req ? ' *' : ''}${inp}<span class="err"></span></label>`;
    }).join('')}</div>`;
  }
  function collect(f) {
    const o = {}; $$('input,select,textarea', f).forEach((e) => {
      if (!e.name && !e.dataset.multi) return; if (e.dataset.multi) { (o[e.dataset.multi] = o[e.dataset.multi] || []); if (e.checked) o[e.dataset.multi].push(e.value); return; }
      if (e.type === 'checkbox') o[e.name] = e.checked; else if (e.type === 'file') return; else o[e.name] = e.value;
    }); return o;
  }
  function showErrors(f, errors) {
    $$('.err', f).forEach((x) => { x.textContent = ''; }); $$('.bad', f).forEach((x) => x.classList.remove('bad'));
    Object.keys(errors || {}).forEach((k) => { const l = $(`[data-f="${k}"]`, f); if (l) { l.classList.add('bad'); $('.err', l).textContent = [].concat(errors[k]).join(' '); } });
  }
  function modal(title, body, onSubmit, okLabel, wide) {
    const m = document.createElement('div'); m.className = 'sh-modal';
    m.innerHTML = `<form class="sh-box" novalidate${wide ? ' style="max-width:980px"' : ''}><h2>${esc(title)}</h2>${body}<div class="sh-btns" style="justify-content:flex-end;margin-top:16px"><button type="button" class="btn" data-x>Cancel</button><button type="submit" class="btn btn-primary">${esc(okLabel || 'Save')}</button></div></form>`;
    document.body.appendChild(m); const f = $('form', m); const b = $('button[type=submit]', f);
    $('[data-x]', m).onclick = () => m.remove();
    f.onsubmit = (ev) => { ev.preventDefault(); b.disabled = true; b.textContent = 'Working…'; Promise.resolve(onSubmit(f, m)).then((done) => { if (done !== false) m.remove(); else { b.disabled = false; b.textContent = okLabel || 'Save'; } }).catch((e) => { showErrors(f, e.errors); if (e.errors && e.errors.duplicates) { /* shown via message */ } fail(e); b.disabled = false; b.textContent = okLabel || 'Save'; }); };
    return m;
  }
  const confirmBox = (title, text, onYes, label) => modal(title, `<p>${esc(text)}</p>`, onYes, label || 'Confirm');
  const reasonBox = (title, label, onYes, ok, req) => modal(title, fields([{ n: 'reason', l: label, t: 'textarea', req: req !== false, full: 1 }]), (f) => onYes(collect(f)), ok || 'Submit');

  // ── list view ──
  function listView(host, o) {
    const st = { page: 1, sort: o.sort || '', f: Object.assign({}, o.f || {}) }; let data = null;
    const bar = () => `<div class="sh-bar"><input type="search" placeholder="${esc(o.ph || 'Search…')}" data-f="search" value="${esc(st.f.search || '')}" style="min-width:230px">${(o.filters || []).map((f) => `<select data-f="${f.n}"><option value="">${esc(f.l)}</option>${opt(typeof f.o === 'function' ? f.o(data) : f.o, st.f[f.n])}</select>`).join('')}<button class="btn" data-reset>Reset</button><span style="flex:1"></span>${o.bar ? o.bar(data) : ''}</div>`;
    function draw() {
      host.innerHTML = `${o.kpis && data ? kpis(o.kpis(data)) : ''}<div class="sh-card">${bar()}<div data-body>${data ? '' : '<div class="sh-load">Loading…</div>'}</div></div>`;
      const body = $('[data-body]', host); if (data) body.innerHTML = `${data.rows.length ? `<table class="sh-tbl"><thead><tr>${o.cols.map((c) => `<th${c[2] ? ` data-sort="${c[2]}" style="cursor:pointer"` : ''}>${esc(c[0])}${st.sort.split(':')[0] === c[2] ? (st.sort.endsWith(':asc') ? ' ▲' : ' ▼') : ''}</th>`).join('')}<th></th></tr></thead><tbody>${data.rows.map((r, i) => `<tr data-i="${i}">${o.cols.map((c) => `<td>${c[1](r)}</td>`).join('')}<td><div class="sh-btns">${o.actions ? o.actions(r) : ''}</div></td></tr>`).join('')}</tbody></table>` : empty(o.empty || 'No records match your filters.')}${pager(data.meta)}`;
      wire();
    }
    function load() { return api('GET', `${o.ep}?${qs(Object.assign({}, st.f, { page: st.page, sort: st.sort, per_page: 15 }))}`).then((d) => { data = d; draw(); }).catch((e) => { host.innerHTML = card('', empty(e.message)); fail(e); }); }
    let timer;
    function wire() {
      $$('[data-f]', host).forEach((e) => { if (!e.matches('input,select')) return; e.onchange = () => { st.f[e.dataset.f] = e.value; st.page = 1; load(); }; if (e.type === 'search') { e.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { st.f.search = e.value; st.page = 1; load().then(() => { const s = $('[data-f=search]', host); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }); }, 350); }; } });
      $$('[data-pg]', host).forEach((b) => { b.onclick = () => { st.page = Number(b.dataset.pg); load(); }; });
      $$('[data-sort]', host).forEach((th) => { th.onclick = () => { const k = th.dataset.sort; st.sort = st.sort === `${k}:asc` ? `${k}:desc` : `${k}:asc`; load(); }; });
      const rs = $('[data-reset]', host); if (rs) rs.onclick = () => { st.f = {}; st.page = 1; load(); };
      $$('[data-act]', host).forEach((b) => { b.onclick = () => { const tr = b.closest('tr'); o.on(b.dataset.act, tr ? data.rows[Number(tr.dataset.i)] : null, load, b); }; });
    }
    draw(); return load();
  }

  // ── customer picker ──
  function pickCustomer(cb, type, title) {
    const m = modal(title || 'Select customer', '<div class="sh-bar"><input type="search" placeholder="Search by name, Customer ID, email or phone" data-q style="flex:1"></div><div data-res></div>', () => false, 'Close');
    $('button[type=submit]', m).style.display = 'none'; const res = $('[data-res]', m); let t;
    const go = () => api('GET', `/?${qs({ search: $('[data-q]', m).value, customer_type: type, per_page: 8 })}`).then((d) => { res.innerHTML = d.rows.length ? table(['ID', 'Name', 'Type', 'Status', ''], d.rows.map((r) => [esc(r.code), esc(r.name), esc(r.customer_type), pill(r.status), `<button type="button" class="btn" data-pick="${r.id}">Select</button>`])) : empty('No customers found.'); $$('[data-pick]', res).forEach((b) => { b.onclick = () => { m.remove(); cb(Number(b.dataset.pick)); }; }); }).catch(fail);
    $('[data-q]', m).oninput = () => { clearTimeout(t); t = setTimeout(go, 300); }; go();
  }

  // ── field sets ──
  const countries = () => (REF.countries || []).map((c) => [c.name, c.name]);
  const geo = (country) => api('GET', `/cities?${qs({ country })}`).then((g) => { let dl = $('#cu-geo'); if (!dl) { dl = document.createElement('div'); dl.id = 'cu-geo'; document.body.appendChild(dl); } dl.innerHTML = `<datalist id="dl-city">${g.cities.map((c) => `<option value="${esc(c)}">`).join('')}</datalist><datalist id="dl-state">${g.states.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>`; }).catch(() => {});
  const loc = (o) => [{ n: 'country', l: 'Country', t: 'select', o: countries(), req: o && o.req }, { n: 'state', l: 'State / Region', list: 'dl-state' }, { n: 'city', l: 'City', list: 'dl-city' }];
  const indFields = (edit) => [{ n: 'first_name', l: 'First name', req: 1 }, { n: 'middle_name', l: 'Middle name' }, { n: 'last_name', l: 'Last name', req: 1 }, { n: 'dob', l: 'Date of birth', t: 'date' }, { n: 'email', l: 'Email', t: 'email' }, { n: 'phone', l: 'Mobile number', t: 'tel' }, { n: 'alt_phone', l: 'Alternate phone', t: 'tel' }, { n: 'nationality', l: 'Nationality', t: 'select', o: countries() }].concat(loc(), [{ n: 'address', l: 'Address', full: 1 }, { n: 'postal_code', l: 'Postal code' }, { n: 'id_doc_type', l: 'Identity document type', t: 'select', o: REF.id_doc_types }, { n: 'id_doc_number', l: 'Identity document number' }, { n: 'tax_id', l: 'Tax ID (if applicable)' }, { n: 'category', l: 'Customer category' }, { n: 'account_manager', l: 'Assigned account manager' }]);
  const corpFields = () => [{ n: 'name', l: 'Company name', req: 1 }, { n: 'legal_name', l: 'Legal business name' }, { n: 'company_type', l: 'Company type', t: 'select', o: REF.company_types }, { n: 'industry', l: 'Industry' }, { n: 'incorporation_country', l: 'Country of incorporation', t: 'select', o: countries() }, { n: 'reg_no', l: 'Registration number', req: 1 }, { n: 'reg_date', l: 'Registration date', t: 'date' }, { n: 'tax_id', l: 'Tax identification number' }, { n: 'website', l: 'Company website' }]
    .concat([{ n: 'registered_address', l: 'Registered address', full: 1 }, { n: 'operational_address', l: 'Operational address', full: 1 }], loc(), [{ n: 'postal_code', l: 'Postal code' }, { n: 'contact_person', l: 'Primary contact person', req: 1 }, { n: 'designation', l: 'Designation' }, { n: 'email', l: 'Email', t: 'email' }, { n: 'phone', l: 'Phone', t: 'tel' }, { n: 'alt_contact', l: 'Alternate contact' }, { n: 'business_category', l: 'Business category' }, { n: 'services', l: 'Required logistics services', t: 'multi', o: REF.service_options, full: 1 }, { n: 'expected_volume', l: 'Expected shipment volume' }, { n: 'preferred_terms', l: 'Preferred payment terms', t: 'select', o: REF.payment_terms }, { n: 'annual_volume', l: 'Annual business volume', t: 'number', step: '0.01' }, { n: 'account_manager', l: 'Assigned account manager' }]);
  const reqFields = (type) => [{ n: 'customer_type', l: 'Customer type', t: 'select', o: REF.customer_types, req: 1 }, { n: 'name', l: type === 'Corporate' ? 'Company name' : 'Full name', req: 1 }, { n: 'email', l: 'Email', t: 'email' }, { n: 'phone', l: 'Phone', t: 'tel' }, { n: 'country', l: 'Country', t: 'select', o: countries() }, { n: 'address', l: 'Address' }].concat(type === 'Corporate' ? [{ n: 'reg_no', l: 'Registration number', req: 1 }, { n: 'tax_id', l: 'Tax ID' }, { n: 'contact_person', l: 'Contact person', req: 1 }, { n: 'business_category', l: 'Business category' }, { n: 'website', l: 'Company website' }] : [{ n: 'tax_id', l: 'Tax ID (if applicable)' }], [{ n: 'services', l: 'Requested services', t: 'multi', o: REF.service_options, full: 1 }]);
  /** Form whose fields depend on the selected customer type; re-renders (keeping typed values) when the type changes. */
  function typedForm(title, build, init, onSubmit, ok) {
    const m = modal(title, '<div data-fs></div>', (f) => onSubmit(collect(f)), ok, true); const host = $('[data-fs]', m); let vals = Object.assign({}, init);
    const draw = () => { host.innerHTML = fields(build(vals.customer_type), vals); const t = $('[name=customer_type]', host); t.onchange = () => { vals = Object.assign(collect(host.closest('form')), { customer_type: t.value }); draw(); }; const c = $('[name=country]', host);  }; draw(); return m;
  }
  const setActions = (html) => { $('#cu-actions').innerHTML = html; };
  const goto = (u) => { location.href = u; };
  const custLink = (r) => `<a href="${PAGE}customer-directory/${r.customer_id || r.id}"><b>${esc(r.code || r.customer_code)}</b></a>`;

  // ═════════ 1. CUSTOMER APP REQUESTS ═════════
  function newRequest() {
    typedForm('New registration request', reqFields, { customer_type: 'Individual', country: 'Cameroon' }, (b) => api('POST', '/requests', b).then((r) => { toast(`Request ${r.ref} created.`); goto(`${PAGE}customer-app-requests/${r.id}`); return false; }), 'Create request');
  }
  function requestsList() {
    setActions(PERM.write ? btn('new', 'New Request', '', 1) : ''); $('[data-act=new]').onclick = newRequest;
    listView(R, { ep: '/requests', ph: 'Search request ID, name, email, phone…', kpis: (d) => [['Total requests', d.stats.total], ['Pending', d.stats.pending], ['Under review', d.stats.under_review], ['Approved', d.stats.approved], ['Rejected', d.stats.rejected]],
      filters: [{ n: 'customer_type', l: 'All types', o: REF.customer_types }, { n: 'status', l: 'All statuses', o: REF.request_statuses }, { n: 'kyc_status', l: 'All KYC statuses', o: REF.kyc_statuses }], sort: 'created:desc',
      cols: [['Request ID', (r) => `<a href="${PAGE}customer-app-requests/${r.id}"><b>${esc(r.ref)}</b></a>`, 'ref'], ['Customer', (r) => esc(r.name), 'name'], ['Type', (r) => esc(r.customer_type), 'type'], ['Email', (r) => esc(r.email || '—')], ['Phone', (r) => esc(r.phone || '—')], ['Country', (r) => esc(r.country || '—')], ['Registered', (r) => d10(r.created_at), 'created'], ['Source', (r) => esc(r.source)], ['KYC', (r) => pill(r.kyc_status)], ['Approval', (r) => pill(r.status), 'status']],
      actions: (r) => link(`${PAGE}customer-app-requests/${r.id}`, 'View') + (r.customer_id ? link(`${PAGE}customer-directory/${r.customer_id}`, r.customer_code || 'Customer') : ''), on() {} });
  }
  function requestDetail() {
    const load = () => api('GET', `/requests/${ID}`).then((r) => {
      const open = ['Pending', 'Under Review', 'Info Required'].includes(r.status); const A = PERM.approve && open;
      setActions(`<a class="btn" href="${PAGE}customer-app-requests">← All requests</a>${r.customer_id ? link(`${PAGE}customer-directory/${r.customer_id}`, 'Open customer') : ''}`);
      R.innerHTML = `${card(`${esc(r.ref)} · ${esc(r.name)} ${pill(r.status)}`, `<div class="sh-btns">${A && r.status !== 'Under Review' ? btn('review', 'Mark Under Review') : ''}${A ? btn('info', 'Request Additional Information') + btn('approve', 'Accept Request', '', 1) + btn('reject', 'Reject Request') : ''}${A ? '' : '<small>' + (open ? 'You cannot decide requests.' : 'This request is closed.') + '</small>'}</div>`)}
      ${r.duplicates.length ? card('Possible duplicate customers', table(['Customer ID', 'Name', 'Type', 'Match', 'Status'], r.duplicates.map((d) => [`<a href="${PAGE}customer-directory/${d.id}">${esc(d.code)}</a>`, esc(d.name), esc(d.customer_type), esc(d.reasons.join(', ')), pill(d.status)]))) : (open ? card('Duplicate check', '<span class="sh-pill green">No duplicates found</span>') : '')}
      ${card('Registration details (as submitted)', kv([['Customer type', r.customer_type], ['Name', r.name], ['Email', r.email], ['Phone', r.phone], ['Country', r.country], ['Address', r.address], ['Registration number', r.reg_no], ['Tax ID', r.tax_id], ['Contact person', r.contact_person], ['Business category', r.business_category], ['Website', r.website], ['Requested services', (r.services || []).join(', ')], ['Source', r.source], ['KYC status', r.kyc_status], ['Submitted', dt(r.created_at)], ['Customer record', r.customer_id ? `<a href="${PAGE}customer-directory/${r.customer_id}">Open</a>` : 'Not created yet', 1]]))}
      ${card('Submitted documents', (r.documents || []).length ? `<ul>${r.documents.map((d) => `<li>${esc(typeof d === 'string' ? d : d.name || d.type)}</li>`).join('')}</ul>` : empty('No documents were submitted with the request. Documents are uploaded under KYC & Documents after approval.'))}
      ${card('Request history', timeline(r.history))}`;
      $$('[data-act]', R).forEach((b) => { b.onclick = () => ({
        review: () => api('POST', `/requests/${ID}/review`).then(() => { toast('Marked under review.'); load(); }).catch(fail),
        info: () => modal('Request additional information', fields([{ n: 'message', l: 'What information is needed?', t: 'textarea', req: 1, full: 1 }]), (f) => api('POST', `/requests/${ID}/request-information`, collect(f)).then(() => { toast('Information requested.'); load(); })),
        reject: () => reasonBox('Reject request', 'Rejection reason', (v) => api('POST', `/requests/${ID}/reject`, v).then(() => { toast('Request rejected.'); load(); }), 'Reject'),
        approve: () => { const dups = r.duplicates; const body = dups.length ? `<p>Possible duplicates were found. Link this request to an existing customer, or cancel and review them.</p>${fields([{ n: 'link_customer_id', l: 'Link to existing customer', t: 'select', o: dups.map((d) => [d.id, `${d.code} · ${d.name}`]), req: 1 }, { n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }])}` : `<p>This creates a ${esc(r.customer_type)} customer profile with a new Customer ID.</p>${fields([{ n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }])}`;
          modal('Accept request', body, (f) => api('POST', `/requests/${ID}/approve`, collect(f)).then((x) => { toast(x.created ? `Customer ${x.customer.code} created.` : `Linked to ${x.customer.code}.`); load(); }), 'Accept'); },
      }[b.dataset.act])(); });
    }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    load();
  }

  // ═════════ 2/4. DIRECTORIES ═════════
  const custCols = (type) => [['Customer ID', (r) => `<a href="${PAGE}${type === 'Corporate' ? 'corporate-directory' : type === 'Individual' ? 'customer-profile' : 'customer-directory'}/${r.id}"><b>${esc(r.code)}</b></a>`, 'code'], ['Name', (r) => esc(r.name), 'name'], ['Type', (r) => esc(r.customer_type)]];
  function directory(type) {
    const slug = type === 'Corporate' ? 'corporate-directory' : type === 'Individual' ? 'customer-profile' : 'customer-directory';
    setActions((PERM.financial ? `<a class="btn" href="${BASE}/export?${qs({ customer_type: type })}">Export CSV</a>` : '') + (PERM.write ? `<a class="btn btn-primary" href="${PAGE}${slug}/new">${type === 'Corporate' ? 'New Corporate Customer' : type === 'Individual' ? 'New Individual Customer' : 'Add Customer'}</a>` : ''));
    const cols = custCols(type).concat(type === 'Corporate' ? [['Registration No.', (r) => esc(r.reg_no || '—')], ['Country', (r) => esc(r.country || '—'), 'country'], ['Industry', (r) => esc(r.industry || '—')], ['Primary contact', (r) => esc(r.contact_person || '—')]] : []).concat([['Email', (r) => esc(r.email || '—')], ['Phone', (r) => esc(r.phone || '—')]], type === 'Corporate' ? [] : [['Country', (r) => esc(r.country || '—'), 'country']], [['Status', (r) => pill(r.status), 'status'], ['KYC', (r) => pill(r.kyc_status), 'kyc'], ['Credit', (r) => pill(r.credit_status)], ['Registered', (r) => d10(r.created_at), 'created']]);
    listView(R, { ep: type === 'Corporate' ? '/corporate' : type === 'Individual' ? '/individual' : '/', f: {}, ph: 'Search name, Customer ID, email, phone…', cols, sort: 'created:desc',
      kpis: (d) => [['Customers', d.stats.total], ['Active', d.stats.active], ['KYC not verified', d.stats.kyc_open], ['Suspended / restricted', d.stats.held]],
      filters: (type ? [] : [{ n: 'customer_type', l: 'All types', o: REF.customer_types }]).concat([{ n: 'country', l: 'All countries', o: (d) => (d ? d.filters.countries : []) }, { n: 'status', l: 'All statuses', o: REF.statuses }, { n: 'kyc_status', l: 'All KYC', o: REF.kyc_statuses }, { n: 'credit_status', l: 'All credit', o: ['None', 'Pending Approval', 'Approved', 'Rejected', 'Restricted'] }]),
      actions: (r) => link(`${PAGE}${r.customer_type === 'Corporate' ? 'corporate-details' : 'customer-profile'}/${r.id}`, r.customer_type === 'Corporate' ? 'Account' : 'Profile') + (type ? link(`${PAGE}${slug}/${r.id}`, 'View') : link(`${PAGE}customer-directory/${r.id}`, 'View')) + (PERM.write ? link(`${PAGE}${r.customer_type === 'Corporate' ? 'corporate-directory' : 'customer-profile'}/${r.id}/edit`, 'Edit') : ''), on() {} });
  }
  function customerForm(type) {
    const edit = MODE === 'edit'; const slug = type === 'Corporate' ? 'corporate-directory' : type === 'Individual' ? 'customer-profile' : 'customer-directory';
    setActions(`<a class="btn" href="${PAGE}${slug}${edit ? '/' + ID : ''}">← Back</a>`);
    const draw = (init) => {
      R.innerHTML = card(edit ? `Edit ${esc(init.name || 'customer')}` : 'New customer', `<form id="cf" novalidate><div data-fs></div><div class="sh-btns" style="margin-top:14px"><button class="btn btn-primary" type="submit">${edit ? 'Save changes' : 'Create customer'}</button><a class="btn" href="${PAGE}${slug}${edit ? '/' + ID : ''}">Cancel</a></div></form>`);
      const f = $('#cf'); const host = $('[data-fs]', f); let vals = Object.assign({}, init);
      const render = () => { const t = vals.customer_type; host.innerHTML = `${edit || type ? '' : fields([{ n: 'customer_type', l: 'Customer type', t: 'select', o: REF.customer_types, req: 1 }], vals)}${t ? (t === 'Individual' ? fields(indFields(), vals) : fields(corpFields(), vals)) : '<p class="sh-empty">Choose a customer type to continue.</p>'}`; const sel = $('[name=customer_type]', host); if (sel) sel.onchange = () => { vals = Object.assign(collect(f), { customer_type: sel.value }); render(); }; const c = $('[name=country]', host);   };
      render();
      f.onsubmit = (ev) => { ev.preventDefault(); const b = collect(f); if (edit) delete b.customer_type; const btnS = $('button[type=submit]', f); btnS.disabled = true;
        api(edit ? 'PUT' : 'POST', edit ? `/${ID}` : (type === 'Corporate' ? '/corporate' : type === 'Individual' ? '/individual' : '/'), b).then((x) => { toast(edit ? 'Customer updated.' : `Customer ${x.code} created.`); goto(`${PAGE}${slug}/${x.id}`); }).catch((e) => { showErrors(f, e.errors); fail(e); btnS.disabled = false; }); };
    };
    if (!edit) return draw({ customer_type: type || '', country: 'Cameroon' });
    api('GET', `/${ID}`).then((c) => { const p = Object.assign({}, c.profile || {}); delete p.id; draw(Object.assign({}, c, p, { name: c.name, services: p.services || [] })); }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
  }

  // ═════════ customer detail (shared by directory / individual profile) ═════════
  const TABS = ['Overview', 'Personal Information', 'Addresses', 'KYC & Verification', 'Documents', 'Bookings', 'Shipments', 'Invoices & Payments', 'Wallet', 'Account History'];
  function customerDetail(forceType) {
    let tab = (new URLSearchParams(location.search).get('tab')) || 'Overview'; let C0;
    const load = () => api('GET', `/${ID}`).then((c) => { C0 = c; draw(); }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    const rel = (kind, head, fn, host) => api('GET', `/${ID}/${kind}?per_page=25`).then((d) => { host.innerHTML = table(head, d.rows.map(fn), `No ${kind.replace('-', ' ')} for this customer.`) + (d.meta.total > d.rows.length ? `<small>Showing ${d.rows.length} of ${d.meta.total}.</small>` : ''); }).catch((e) => { host.innerHTML = empty(e.message); });
    function draw() {
      const c = C0; const ind = c.customer_type === 'Individual'; const p = c.profile || {};
      setActions(`<a class="btn" href="${PAGE}${SLUG}">← Back</a>${PERM.write ? link(`${PAGE}${ind ? 'customer-profile' : 'corporate-directory'}/${c.id}/edit`, 'Edit') : ''}${ind ? '' : link(`${PAGE}corporate-details/${c.id}`, 'Corporate account')}${link(`${PAGE}suspension-history/${c.id}`, 'Account control')}`);
      const tabs = ind || forceType === 'Individual' ? TABS : TABS.filter((t) => t !== 'Personal Information');
      R.innerHTML = `${card(`${esc(c.name)} <small>${esc(c.code)} · ${esc(c.customer_type)}</small> ${pill(c.status)} ${pill('KYC ' + c.kyc_status)} ${pill('Credit ' + c.credit_status)}`, kv([['Email', c.email], ['Phone', c.phone], ['Country', c.country], ['City', c.city], ['Account manager', c.account_manager], ['Registered', d10(c.created_at)], ['Source', c.registration_source]]))}
      <div class="sh-tabs">${tabs.map((t) => `<button data-tab="${esc(t)}" class="${t === tab ? 'on' : ''}">${esc(t)}</button>`).join('')}</div><div id="tab"><div class="sh-load">Loading…</div></div>`;
      $$('[data-tab]', R).forEach((b) => { b.onclick = () => { tab = b.dataset.tab; draw(); }; }); const h = $('#tab'); const O = { Overview: () => { h.innerHTML = kpis([['Bookings', c.counts.bookings], ['Shipments', c.counts.shipments], ['Invoices', c.counts.invoices], ['Documents', c.counts.documents]]) + card('Account', kv([['Customer ID', c.code], ['Status', pill(c.status), 1], ['Status reason', c.status_reason], ['KYC status', pill(c.kyc_status), 1], ['Credit status', pill(c.credit_status), 1], ['Category', c.category]])); },
        'Personal Information': () => { h.innerHTML = card('Personal information', kv([['First name', p.first_name], ['Middle name', p.middle_name], ['Last name', p.last_name], ['Date of birth', d10(p.dob)], ['Alternate phone', p.alt_phone], ['Nationality', p.nationality], ['Identity document', [p.id_doc_type, p.id_doc_number].filter(Boolean).join(' · ')], ['Tax ID', p.tax_id], ['Postal code', p.postal_code]])); },
        Addresses: () => addresses(h), 'KYC & Verification': () => { api('GET', `/${ID}/compliance`).then((k) => { h.innerHTML = card('KYC', `${pill(c.kyc_status)} <span>${k.required_verified}/${k.required_total} required documents verified</span> ${link(`${PAGE}kyc-verification/${c.id}`, 'Open KYC review')}`) + card('Document checklist', table(['Document', 'Required', 'Status', 'Expiry'], k.items.map((i) => [esc(i.label), i.required ? 'Yes' : 'No', pill(i.status), d10(i.expires_on)]))); }).catch(fail); },
        Documents: () => { api('GET', `/${ID}/documents?per_page=50`).then((d) => { h.innerHTML = card('Documents', table(['Type', 'Number', 'Expiry', 'Status', ''], d.rows.map((x) => [esc(x.label), esc(x.doc_number || '—'), d10(x.expires_on), pill(x.status), `<a class="btn" href="${PAGE}documents-compliance/${c.id}">Manage</a>`]), 'No documents uploaded.')); }).catch(fail); },
        Bookings: () => rel('bookings', ['Number', 'Service', 'Route', 'Pickup', 'Amount', 'Status'], (r) => [esc(r.number), esc(r.service), `${esc(r.origin)} → ${esc(r.destination)}`, d10(r.pickup_date), money(r.amount), pill(r.status)], h),
        Shipments: () => rel('shipments', ['Number', 'Service', 'Route', 'ETA', 'Status'], (r) => [esc(r.number), esc(r.service), `${esc(r.origin)} → ${esc(r.destination)}`, d10(r.eta), pill(r.status)], h),
        'Invoices & Payments': () => { if (!PERM.financial) { h.innerHTML = empty('You do not have permission to view financial information.'); return; } Promise.all([api('GET', `/${ID}/financial-summary`), api('GET', `/${ID}/invoices?per_page=15`), api('GET', `/${ID}/payments?per_page=15`)]).then(([f, i, pay]) => { h.innerHTML = kpis([['Billed', money(f.total_billed, f.currency)], ['Paid', money(f.total_paid, f.currency)], ['Outstanding', money(f.outstanding_balance, f.currency)], ['Overdue', money(f.overdue_amount, f.currency)], ['Available credit', money(f.available_credit, f.currency)]]) + card('Invoices', table(['Number', 'Issued', 'Due', 'Amount', 'Paid', 'Balance'], i.rows.map((r) => [esc(r.number), d10(r.issued_on), d10(r.due_on), money(r.amount), money(r.paid), money(r.balance)]), 'No invoices.')) + card('Payments', table(['Number', 'Method', 'Date', 'Amount', 'Status'], pay.rows.map((r) => [esc(r.number), esc(r.method), d10(r.paid_on), money(r.amount), pill(r.status)]), 'No payments.')); }).catch(fail); },
        Wallet: () => { if (!PERM.financial) { h.innerHTML = empty('You do not have permission to view financial information.'); return; } const show = () => Promise.all([api('GET', `/admin/wallets-api/customer/${ID}`), api('GET', `/admin/wallets-api/customer/${ID}/transactions?per_page=25`)]).then(([w, tx]) => { const wallet = w.wallet || {}; h.innerHTML = kpis([['Balance', money(wallet.balance, wallet.currency || 'XAF')], ['Currency', wallet.currency || 'XAF'], ['Mode', wallet.mode || 'live']]) + card('Wallet ledger', table(['Date', 'Type', 'Amount', 'Balance after', 'Reference', 'Actor'], tx.items.map((x) => [dt(x.created_at), esc(x.type), money(x.amount, x.currency), money(x.balance_after, x.currency), esc(x.reference || '—'), esc(x.actor || 'System')]), 'No wallet activity.')) + (PERM.write ? card('Adjust balance', '<div class="sh-btns"><button class="btn" data-wallet="credit">Add money</button><button class="btn" data-wallet="debit">Deduct</button></div>') : ''); $$('[data-wallet]', h).forEach((b) => { b.onclick = async () => { const amount = prompt('Amount in XAF'); if (!amount) return; const reason = prompt('Reason'); if (!reason) return; try { await api('POST', `/admin/wallets/customer/${ID}/${b.dataset.wallet}`, { amount: Number(amount), reason }); toast('Wallet updated.'); show(); } catch (e) { fail(e); } }; }); }).catch((e) => { h.innerHTML = empty(e.message); }); show(); },
        'Account History': () => { api('GET', `/${ID}/history?per_page=50`).then((d) => { h.innerHTML = card('Audit timeline', timeline(d.rows)); }).catch(fail); } };
      O[tab]();
    }
    function addresses(h) {
      const draw2 = () => api('GET', `/${ID}/addresses`).then((a) => { h.innerHTML = card('Addresses', table(['Label', 'Address', 'City', 'Country', 'Type', 'Primary', ''], a.map((x) => [esc(x.label), esc([x.line1, x.line2].filter(Boolean).join(', ')), esc(x.city), esc(x.country), esc(x.kind), x.is_default ? pill('Active').replace('Active', 'Primary') : '', PERM.write ? `<div class="sh-btns"><button class="btn" data-ed="${x.id}">Edit</button>${x.is_default ? '' : `<button class="btn" data-pr="${x.id}">Set primary</button>`}</div>` : '']), 'No addresses yet.'), PERM.write ? '<button class="btn btn-primary" data-add>Add address</button>' : '');
        const form = (x) => fields([{ n: 'label', l: 'Label', req: 1 }, { n: 'kind', l: 'Use as', t: 'select', o: [['both', 'Billing & delivery'], ['billing', 'Billing address'], ['delivery', 'Delivery address']] }, { n: 'line1', l: 'Address line 1', req: 1 }, { n: 'line2', l: 'Address line 2' }, { n: 'country', l: 'Country code (e.g. CM)' }, { n: 'state', l: 'State / Region', list: 'dl-state' }, { n: 'city', l: 'City', req: 1, list: 'dl-city' }, { n: 'postal_code', l: 'Postal code' }, { n: 'is_default', l: 'Primary address', t: 'checkbox' }], x);
        const sv = (aid) => (f) => api(aid ? 'PUT' : 'POST', `/${ID}/addresses${aid ? '/' + aid : ''}`, collect(f)).then(() => { toast('Address saved.'); draw2(); });
        const add = $('[data-add]', h); if (add) add.onclick = () => modal('Add address', form({ kind: 'both', country: 'CM' }), sv(null));
        $$('[data-ed]', h).forEach((b) => { b.onclick = () => modal('Edit address', form(a.find((x) => String(x.id) === b.dataset.ed)), sv(b.dataset.ed)); });
        $$('[data-pr]', h).forEach((b) => { b.onclick = () => api('PUT', `/${ID}/addresses/${b.dataset.pr}`, { is_default: true }).then(() => { toast('Primary address updated.'); draw2(); }).catch(fail); });
      }).catch(fail); draw2();
    }
    load();
  }

  // ═════════ 5. CORPORATE ACCOUNT DETAILS ═════════
  function corporateList() {
    setActions(PERM.write ? link(`${PAGE}corporate-directory/new`, 'New Corporate Customer') : '');
    listView(R, { ep: '/corporate', ph: 'Search company, ID, registration number…', cols: [['Customer ID', (r) => `<b>${esc(r.code)}</b>`, 'code'], ['Company', (r) => esc(r.name), 'name'], ['Reg. No.', (r) => esc(r.reg_no || '—')], ['Account manager', (r) => esc(r.account_manager || '—')], ['Status', (r) => pill(r.status), 'status'], ['KYC', (r) => pill(r.kyc_status)], ['Credit', (r) => pill(r.credit_status)]],
      filters: [{ n: 'status', l: 'All statuses', o: REF.statuses }], actions: (r) => link(`${PAGE}corporate-details/${r.id}`, 'Account details'), on() {}, kpis: (d) => [['Corporate customers', d.stats.total], ['Active', d.stats.active], ['KYC not verified', d.stats.kyc_open]] });
  }
  function corporateDetail() {
    let tab = 'Accounts'; let C0;
    const load = () => api('GET', `/corporate/${ID}`).then((c) => { C0 = c; draw(); }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    const acctForm = (v) => fields([{ n: 'name', l: 'Account name', req: 1 }, { n: 'type', l: 'Account type', t: 'select', o: REF.account_types }, { n: 'parent_company', l: 'Parent company' }, { n: 'account_manager', l: 'Account manager' }, { n: 'status', l: 'Status', t: 'select', o: ['Active', 'Inactive', 'Suspended'] }, { n: 'billing_address', l: 'Billing address', full: 1 }, { n: 'billing_contact', l: 'Billing contact' }, { n: 'billing_email', l: 'Billing email', t: 'email' }, { n: 'payment_terms', l: 'Payment terms', t: 'select', o: REF.payment_terms }, { n: 'credit_limit', l: 'Credit limit', t: 'number', step: '0.01' }, { n: 'currency', l: 'Currency' }, { n: 'permissions', l: 'Account permissions', t: 'multi', o: REF.permissions, full: 1 }], v);
    const brForm = (v) => fields([{ n: 'name', l: 'Branch name', req: 1 }, { n: 'code', l: 'Branch code (auto if empty)' }, { n: 'address', l: 'Address', full: 1 }, { n: 'country', l: 'Country', t: 'select', o: countries() }, { n: 'state', l: 'State', list: 'dl-state' }, { n: 'city', l: 'City', list: 'dl-city' }, { n: 'manager', l: 'Branch manager' }, { n: 'email', l: 'Contact email', t: 'email' }, { n: 'phone', l: 'Contact phone', t: 'tel' }, { n: 'status', l: 'Status', t: 'select', o: ['Active', 'Inactive'] }], v);
    const ctForm = (v, brs) => fields([{ n: 'name', l: 'Contact name', req: 1 }, { n: 'designation', l: 'Designation' }, { n: 'email', l: 'Email', t: 'email', req: 1 }, { n: 'phone', l: 'Phone', t: 'tel' }, { n: 'department', l: 'Department' }, { n: 'auth_level', l: 'Authorization level', t: 'select', o: REF.auth_levels }, { n: 'branch_id', l: 'Branch (limits access)', t: 'select', o: brs.map((b) => [b.id, `${b.code} · ${b.name}`]), ph: 'All branches' }, { n: 'status', l: 'Status', t: 'select', o: ['Active', 'Inactive'] }, { n: 'permissions', l: 'Permissions', t: 'multi', o: REF.permissions, full: 1 }], v);
    function draw() {
      const c = C0; const W = PERM.write; setActions(`<a class="btn" href="${PAGE}corporate-details">← All corporate accounts</a>${link(`${PAGE}corporate-directory/${c.id}`, 'Company profile')}${link(`${PAGE}credit-limits/${c.id}`, 'Credit & terms')}${W ? btn('mgr', 'Assign account manager') : ''}`);
      const bt = $('[data-act=mgr]'); if (bt) bt.onclick = () => modal('Assign account manager', fields([{ n: 'account_manager', l: 'Account manager', req: 1 }], { account_manager: c.account_manager }), (f) => api('PUT', `/${ID}/account-manager`, collect(f)).then(() => { toast('Account manager assigned.'); load(); }));
      const p = c.profile || {}; const T = ['Accounts', 'Branches', 'Authorized Contacts', 'Company', 'Bookings & Shipments', 'Finance', 'Activity'];
      R.innerHTML = `${card(`${esc(c.name)} <small>${esc(c.code)}</small> ${pill(c.status)} ${pill('KYC ' + c.kyc_status)} ${pill('Credit ' + c.credit_status)}`, kv([['Account manager', c.account_manager], ['Registration no.', p.reg_no], ['Tax ID', p.tax_id], ['Primary contact', p.contact_person], ['Accounts / branches / contacts', `${c.accounts.length} / ${c.branches.length} / ${c.contacts.length}`]]))}<div class="sh-tabs">${T.map((t) => `<button data-tab="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('')}</div><div id="tab"></div>`;
      $$('[data-tab]', R).forEach((b) => { b.onclick = () => { tab = b.dataset.tab; draw(); }; }); const h = $('#tab');
      const O = {
        Accounts: () => { h.innerHTML = card('Corporate accounts', table(['Account ID', 'Name', 'Type', 'Manager', 'Terms', 'Limit', 'Status', ''], c.accounts.map((a) => [`<b>${esc(a.ref)}</b>`, esc(a.name), esc(a.type), esc(a.account_manager || '—'), esc(a.payment_terms), money(a.credit_limit, a.currency), pill(a.status), W ? `<button class="btn" data-ea="${a.id}">Edit</button> <button class="btn" data-va="${a.id}">View</button>` : `<button class="btn" data-va="${a.id}">View</button>`]), 'No corporate accounts yet.'), W ? '<button class="btn btn-primary" data-na>Create account</button>' : '');
          const na = $('[data-na]', h); if (na) na.onclick = () => modal('Create corporate account', acctForm({ type: c.accounts.length ? 'Subsidiary' : 'Primary', status: 'Active', payment_terms: 'Net 30', currency: 'XAF', permissions: ['book', 'track'] }), (f) => api('POST', `/corporate/${ID}/accounts`, collect(f)).then(() => { toast('Account created.'); load(); }), 'Create', true);
          $$('[data-ea]', h).forEach((b) => { b.onclick = () => modal('Edit corporate account', acctForm(c.accounts.find((a) => String(a.id) === b.dataset.ea)), (f) => api('PUT', `/corporate/accounts/${b.dataset.ea}`, collect(f)).then(() => { toast('Account updated.'); load(); }), 'Save', true); });
          $$('[data-va]', h).forEach((b) => { b.onclick = () => api('GET', `/corporate/accounts/${b.dataset.va}`).then((a) => { const m = modal(`${a.ref} · ${a.name}`, kv([['Account type', a.type], ['Parent company', a.parent_company], ['Manager', a.account_manager], ['Billing address', a.billing_address], ['Billing contact', `${a.billing_contact || '—'} ${a.billing_email || ''}`], ['Payment terms', a.payment_terms], ['Credit limit', money(a.credit_limit, a.currency)], ['Permissions', (a.permissions || []).join(', ')]]) + `<div class="sh-sec">Account history</div>${timeline(a.history)}`, () => false, 'Close'); $('button[type=submit]', m).style.display = 'none'; }).catch(fail); }); },
        Branches: () => { h.innerHTML = card('Branches', table(['Code', 'Name', 'Location', 'Manager', 'Contact', 'Status', ''], c.branches.map((b) => [`<b>${esc(b.code)}</b>`, esc(b.name), esc([b.city, b.state, b.country].filter(Boolean).join(', ')), esc(b.manager || '—'), esc([b.email, b.phone].filter(Boolean).join(' · ') || '—'), pill(b.status), W ? `<div class="sh-btns"><button class="btn" data-eb="${b.id}">Edit</button><button class="btn" data-tb="${b.id}">${b.status === 'Active' ? 'Deactivate' : 'Activate'}</button></div>` : '']), 'No branches yet.'), W ? '<button class="btn btn-primary" data-nb>Add branch</button>' : '');
          const nb = $('[data-nb]', h); if (nb) nb.onclick = () => modal('Add branch', brForm({ status: 'Active', country: (C0.country || '') }), (f) => api('POST', `/corporate/${ID}/branches`, collect(f)).then(() => { toast('Branch added.'); load(); }), 'Add', true);
          $$('[data-eb]', h).forEach((b) => { b.onclick = () => modal('Edit branch', brForm(c.branches.find((x) => String(x.id) === b.dataset.eb)), (f) => api('PUT', `/corporate/branches/${b.dataset.eb}`, collect(f)).then(() => { toast('Branch updated.'); load(); }), 'Save', true); });
          $$('[data-tb]', h).forEach((b) => { const br = c.branches.find((x) => String(x.id) === b.dataset.tb); b.onclick = () => confirmBox(`${br.status === 'Active' ? 'Deactivate' : 'Activate'} branch`, `${br.name} will be ${br.status === 'Active' ? 'deactivated' : 'activated'}.`, () => api('PUT', `/corporate/branches/${br.id}`, { status: br.status === 'Active' ? 'Inactive' : 'Active' }).then(() => { toast('Branch status updated.'); load(); })); }); },
        'Authorized Contacts': () => { h.innerHTML = card('Authorized contacts', table(['Name', 'Designation', 'Email', 'Phone', 'Department', 'Level', 'Branch', 'Permissions', ''], c.contacts.map((x) => [esc(x.name), esc(x.designation || '—'), esc(x.email), esc(x.phone || '—'), esc(x.department || '—'), esc(x.auth_level), esc(x.branch_name || 'All'), esc((x.permissions || []).join(', ') || '—'), W ? `<button class="btn" data-ec="${x.id}">Edit</button>` : '']), 'No authorized contacts yet.'), W ? '<button class="btn btn-primary" data-nc>Add contact</button>' : '');
          const nc = $('[data-nc]', h); if (nc) nc.onclick = () => modal('Add authorized contact', ctForm({ auth_level: 'Viewer', status: 'Active', permissions: ['track'] }, c.branches.filter((b) => b.status === 'Active')), (f) => api('POST', `/corporate/${ID}/contacts`, collect(f)).then(() => { toast('Contact added.'); load(); }), 'Add', true);
          $$('[data-ec]', h).forEach((b) => { b.onclick = () => modal('Edit contact', ctForm(c.contacts.find((x) => String(x.id) === b.dataset.ec), c.branches), (f) => api('PUT', `/corporate/contacts/${b.dataset.ec}`, collect(f)).then(() => { toast('Contact updated.'); load(); }), 'Save', true); }); },
        Company: () => { h.innerHTML = card('Company details', kv([['Legal name', p.legal_name], ['Company type', p.company_type], ['Industry', p.industry], ['Country of incorporation', p.incorporation_country], ['Registration date', d10(p.reg_date)], ['Website', p.website], ['Registered address', p.registered_address], ['Operational address', p.operational_address], ['Designation', p.designation], ['Alternate contact', p.alt_contact], ['Business category', p.business_category], ['Services', (p.services || []).join(', ')], ['Expected volume', p.expected_volume], ['Preferred terms', p.preferred_terms], ['Annual volume', p.annual_volume]])); },
        'Bookings & Shipments': () => { Promise.all([api('GET', `/${ID}/bookings?per_page=10`), api('GET', `/${ID}/shipments?per_page=10`)]).then(([b, s]) => { h.innerHTML = card('Bookings', table(['Number', 'Route', 'Amount', 'Status'], b.rows.map((r) => [esc(r.number), `${esc(r.origin)} → ${esc(r.destination)}`, money(r.amount), pill(r.status)]), 'No bookings.')) + card('Shipments', table(['Number', 'Route', 'ETA', 'Status'], s.rows.map((r) => [esc(r.number), `${esc(r.origin)} → ${esc(r.destination)}`, d10(r.eta), pill(r.status)]), 'No shipments.')); }).catch(fail); },
        Finance: () => { const f = c.fin; h.innerHTML = f ? kpis([['Billed', money(f.total_billed, f.currency)], ['Paid', money(f.total_paid, f.currency)], ['Outstanding', money(f.outstanding_balance, f.currency)], ['Credit limit', money(f.credit_limit, f.currency)], ['Available', money(f.available_credit, f.currency)]]) + link(`${PAGE}credit-limits/${c.id}`, 'Manage credit & payment terms') : empty('You do not have permission to view financial information.'); },
        Activity: () => { h.innerHTML = card('Account activity', timeline(c.activity)); },
      }; O[tab]();
    }
    load();
  }

  // ═════════ 6. KYC ═════════
  function kycList() {
    listView(R, { ep: '/kyc-queue', ph: 'Search customer name or ID…', sort: 'updated:desc', kpis: (d) => [['Pending', d.counts.Pending || 0], ['Under review', d.counts['Under Review'] || 0], ['Info required', d.counts['Additional Information Required'] || 0], ['Verified', d.counts.Verified || 0], ['Rejected', d.counts.Rejected || 0], ['Expired', d.counts.Expired || 0]],
      filters: [{ n: 'status', l: 'All KYC statuses', o: REF.kyc_statuses }, { n: 'customer_type', l: 'All types', o: REF.customer_types }], cols: [['Customer', (r) => `<b>${esc(r.code)}</b> ${esc(r.name)}`, 'name'], ['Type', (r) => esc(r.customer_type)], ['Country', (r) => esc(r.country || '—')], ['KYC status', (r) => pill(r.status), 'status'], ['Verified by', (r) => esc(r.verified_by || '—')], ['Expires', (r) => d10(r.expires_on)], ['Updated', (r) => d10(r.verified_at || r.submitted_at)]],
      actions: (r) => link(`${PAGE}kyc-verification/${r.id}`, 'Open'), on() {} });
  }
  function kycDetail() {
    const load = () => api('GET', `/${ID}/kyc`).then((k) => {
      const r = k.record; const cu = k.customer; const d = r.data || {}; const nx = k.next; const rv = PERM.kyc; const ind = cu.customer_type === 'Individual';
      setActions(`<a class="btn" href="${PAGE}kyc-verification">← KYC queue</a>${link(`${PAGE}documents-compliance/${cu.id}`, 'Documents')}${link(`${PAGE}customer-directory/${cu.id}`, 'Customer')}`);
      R.innerHTML = `${card(`${esc(cu.name)} <small>${esc(cu.code)} · ${esc(cu.customer_type)}</small> ${pill(r.status)}`, `<div class="sh-btns">${PERM.write && nx.includes('Pending') ? btn('submit', r.status === 'Not Submitted' ? 'Submit KYC details' : 'Re-submit KYC', '', 1) : ''}${PERM.write && (r.status === 'Pending' || r.status === 'Under Review') ? btn('submit', 'Update KYC details') : ''}${rv && nx.includes('Under Review') ? btn('start', 'Start Verification') : ''}${rv && nx.includes('Verified') ? btn('verify', 'Verify Customer', '', 1) : ''}${rv && nx.includes('Rejected') ? btn('reject', 'Reject Verification') : ''}${rv && nx.includes('Additional Information Required') ? btn('info', 'Request Additional Information') : ''}</div><br>${kv([['Verified by', r.verified_by], ['Verification date', dt(r.verified_at)], ['Expiry', d10(r.expires_on)], ['Remarks', r.remarks], ['Jurisdiction', r.jurisdiction || cu.country]])}`)}
      ${card('Compliance checklist', `<p>${k.compliance.required_verified} of ${k.compliance.required_total} required documents verified.</p>${table(['Document', 'Required', 'Status', 'Expiry'], k.compliance.items.map((i) => [esc(i.label), i.required ? 'Yes' : 'No', pill(i.status), d10(i.expires_on)]))}`)}
      ${card(ind ? 'Individual KYC details' : 'Corporate KYC details', ind ? kv([['Identity document type', d.id_doc_type], ['Identity document number', d.id_doc_number], ['Address proof', d.address_proof], ['Tax ID', d.tax_id]]) : kv([['Authorized representative', d.representative_name], ['Representative ID number', d.representative_id_number], ['Designation', d.representative_designation], ['Beneficial owners', d.beneficial_owners], ['Business licences', d.licences], ['Tax ID', d.tax_id]]))}
      ${card('Verification history', timeline(k.history))}`;
      const kf = () => fields(ind ? [{ n: 'id_doc_type', l: 'Identity document type', t: 'select', o: REF.id_doc_types, req: 1 }, { n: 'id_doc_number', l: 'Identity document number', req: 1 }, { n: 'address_proof', l: 'Address proof (description)' }, { n: 'tax_id', l: 'Tax ID' }] : [{ n: 'representative_name', l: 'Authorized representative', req: 1 }, { n: 'representative_id_number', l: 'Representative ID number', req: 1 }, { n: 'representative_designation', l: 'Designation' }, { n: 'beneficial_owners', l: 'Beneficial ownership information', t: 'textarea', full: 1 }, { n: 'licences', l: 'Applicable business licences', t: 'textarea', full: 1 }, { n: 'tax_id', l: 'Tax ID' }], d);
      $$('[data-act]', R).forEach((b) => { b.onclick = () => ({
        submit: () => modal('KYC details', kf(), (f) => api('POST', `/${ID}/kyc`, collect(f)).then(() => { toast('KYC saved.'); load(); })),
        start: () => api('POST', `/${ID}/kyc/start`).then(() => { toast('Verification started.'); load(); }).catch(fail),
        verify: () => modal('Verify customer', `<p>All required documents must already be verified.</p>${fields([{ n: 'expires_on', l: 'KYC valid until (default: 2 years)', t: 'date' }, { n: 'remarks', l: 'Verification remarks', t: 'textarea', full: 1 }])}`, (f) => api('POST', `/${ID}/kyc/verify`, collect(f)).then(() => { toast('Customer verified.'); load(); }), 'Verify'),
        reject: () => modal('Reject verification', fields([{ n: 'remarks', l: 'Rejection remarks', t: 'textarea', req: 1, full: 1 }]), (f) => api('POST', `/${ID}/kyc/reject`, collect(f)).then(() => { toast('KYC rejected.'); load(); }), 'Reject'),
        info: () => modal('Request additional information', fields([{ n: 'message', l: 'Information required', t: 'textarea', req: 1, full: 1 }]), (f) => api('POST', `/${ID}/kyc/request-information`, collect(f)).then(() => { toast('Information requested.'); load(); }), 'Send'),
      }[b.dataset.act])(); });
    }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    load();
  }

  // ═════════ 7. DOCUMENTS & COMPLIANCE ═════════
  function docForm(customerId, type, v) {
    const types = Object.keys(REF.doc_types).filter((k) => type === 'Individual' ? ['national_id', 'proof_of_address', 'tax_document', 'other'].includes(k) : !['national_id', 'proof_of_address', 'tax_document'].includes(k)).map((k) => [k, REF.doc_types[k]]);
    return fields([{ n: 'doc_type', l: 'Document type', t: 'select', o: types, req: 1 }, { n: 'doc_number', l: 'Document number' }, { n: 'issuing_authority', l: 'Issuing authority' }, { n: 'issue_date', l: 'Issue date', t: 'date' }, { n: 'expires_on', l: 'Expiry date', t: 'date' }, { n: 'file', l: 'File (PDF, JPG, PNG · max 10 MB)', t: 'file', req: 1 }, { n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }], v);
  }
  const upload = (path, f) => { const fd = new FormData(); const o = collect(f); Object.keys(o).forEach((k) => { if (o[k] !== '' && o[k] !== false) fd.append(k, o[k]); }); const file = $('[name=file]', f).files[0]; if (file) fd.append('file', file); return api('POST', path, fd, true); };
  function docAction(act, d, done) {
    ({ view: () => api('GET', `/documents/${d.id}`).then((x) => { const m = modal(`${x.label}`, kv([['Customer', `${x.customer_code} ${x.customer_name}`], ['Number', x.doc_number], ['Issuing authority', x.issuing_authority], ['Issued', d10(x.issue_date)], ['Expires', d10(x.expires_on)], ['Status', pill(x.status), 1], ['File', x.has_file ? `${esc(x.original_name)} (${Math.round((x.size || 0) / 1024)} KB)` : '—', 1], ['Verified by', x.verified_by], ['Verified on', dt(x.verified_at)], ['Remarks', x.remarks]]) + `<div class="sh-sec">History</div>${timeline(x.history)}`, () => false, 'Close'); $('button[type=submit]', m).style.display = 'none'; }).catch(fail),
      download: () => { location.href = `${BASE}/documents/${d.id}/download`; },
      review: () => api('PATCH', `/documents/${d.id}/review`).then(() => { toast('Review started.'); done(); }).catch(fail),
      verify: () => confirmBox('Verify document', `Confirm that ${d.label} has been checked and is valid.`, () => api('PATCH', `/documents/${d.id}/verify`, {}).then(() => { toast('Document verified.'); done(); }), 'Verify'),
      reject: () => reasonBox('Reject document', 'Rejection reason', (v) => api('PATCH', `/documents/${d.id}/reject`, v).then(() => { toast('Document rejected.'); done(); }), 'Reject'),
      correct: () => modal('Request correction', fields([{ n: 'message', l: 'What needs to be corrected?', t: 'textarea', req: 1, full: 1 }]), (f) => api('PATCH', `/documents/${d.id}/request-correction`, collect(f)).then(() => { toast('Correction requested.'); done(); }), 'Send'),
      replace: () => modal('Replace document', fields([{ n: 'doc_number', l: 'Document number' }, { n: 'issuing_authority', l: 'Issuing authority' }, { n: 'issue_date', l: 'Issue date', t: 'date' }, { n: 'expires_on', l: 'Expiry date', t: 'date' }, { n: 'file', l: 'New file', t: 'file', req: 1 }, { n: 'reason', l: 'Reason for replacement', full: 1 }], { doc_number: d.doc_number, issuing_authority: d.issuing_authority, issue_date: d.issue_date, expires_on: d.expires_on }), (f) => upload(`/documents/${d.id}/replace`, f).then(() => { toast('Document replaced.'); done(); }), 'Replace'),
    }[act])();
  }
  const docBtns = (d) => `<button class="btn" data-act="view">View</button>${d.has_file && PERM.sensitive ? '<button class="btn" data-act="download">Download</button>' : ''}${PERM.kyc && ['Uploaded', 'Rejected'].includes(d.status) ? '<button class="btn" data-act="review">Review</button>' : ''}${PERM.kyc && ['Uploaded', 'Under Review'].includes(d.status) ? '<button class="btn" data-act="verify">Verify</button>' : ''}${PERM.kyc && ['Uploaded', 'Under Review', 'Verified'].includes(d.status) ? '<button class="btn" data-act="reject">Reject</button><button class="btn" data-act="correct">Correction</button>' : ''}${PERM.write && d.has_file ? '<button class="btn" data-act="replace">Replace</button>' : ''}`;
  function docsList() {
    setActions((PERM.kyc ? btn('sweep', 'Run expiry check') : '') + (PERM.write ? btn('up', 'Upload Document', '', 1) : ''));
    const up = $('[data-act=up]'); if (up) up.onclick = () => pickCustomer((cid) => api('GET', `/${cid}`).then((c) => modal(`Upload document · ${c.code} ${c.name}`, docForm(cid, c.customer_type, {}), (f) => upload(`/${cid}/documents`, f).then(() => { toast('Document uploaded.'); location.reload(); }), 'Upload', true)).catch(fail));
    const sw = $('[data-act=sweep]'); if (sw) sw.onclick = () => api('POST', '/compliance/sweep').then((r) => { toast(`Expired: ${r.documents_expired} documents, ${r.kyc_expired} KYC · alerts sent: ${r.alerts_sent}`); location.reload(); }).catch(fail);
    listView(R, { ep: '/documents', ph: 'Search customer, ID or document number…', sort: 'uploaded:desc', kpis: (d) => [['Documents', d.stats.total], ['Awaiting review', d.stats.uploaded], ['Verified', d.stats.verified], ['Rejected', d.stats.rejected], ['Expiring (30d)', d.stats.expiring], ['Expired', d.stats.expired]],
      filters: [{ n: 'status', l: 'All statuses', o: ['Uploaded', 'Under Review', 'Verified', 'Rejected', 'Expired'] }, { n: 'doc_type', l: 'All types', o: Object.keys(REF.doc_types).map((k) => [k, REF.doc_types[k]]) }, { n: 'expiring', l: 'Expiry window', o: [['30', 'Expiring in 30 days'], ['60', 'Expiring in 60 days'], ['90', 'Expiring in 90 days']] }],
      cols: [['Customer', (r) => `<a href="${PAGE}documents-compliance/${r.customer_id}"><b>${esc(r.customer_code)}</b></a> ${esc(r.customer_name)}`], ['Document', (r) => esc(r.label), 'type'], ['Number', (r) => esc(r.doc_number || '—')], ['Authority', (r) => esc(r.issuing_authority || '—')], ['Expiry', (r) => d10(r.expires_on), 'expiry'], ['Status', (r) => pill(r.status), 'status'], ['Verified by', (r) => esc(r.verified_by || '—')]],
      actions: docBtns, on: (act, row, reload) => docAction(act, row, reload) });
  }
  function complianceDetail() {
    const load = () => Promise.all([api('GET', `/${ID}/compliance`), api('GET', `/${ID}/documents?per_page=50`), api('GET', `/${ID}`)]).then(([k, d, c]) => {
      setActions(`<a class="btn" href="${PAGE}documents-compliance">← All documents</a>${link(`${PAGE}kyc-verification/${ID}`, 'KYC review')}${PERM.write ? btn('up', 'Upload Document', '', 1) : ''}`);
      R.innerHTML = `${card(`${esc(k.customer.name)} <small>${esc(k.customer.code)} · ${esc(k.customer.customer_type)}</small> ${k.compliant ? pill('Verified').replace('Verified', 'Compliant') : pill('Pending').replace('Pending', 'Not compliant')}`, `<p>${k.required_verified} of ${k.required_total} required documents verified${k.issues ? ` · <b>${k.issues} need attention</b>` : ''}.</p>${table(['Document', 'Required', 'Status', 'Expiry'], k.items.map((i) => [esc(i.label), i.required ? 'Yes' : 'No', pill(i.status), d10(i.expires_on)]))}`)}${card('Uploaded documents', d.rows.length ? `<table class="sh-tbl"><thead><tr><th>Document</th><th>Number</th><th>Expiry</th><th>Status</th><th></th></tr></thead><tbody>${d.rows.map((r, i) => `<tr data-i="${i}"><td>${esc(r.label)}</td><td>${esc(r.doc_number || '—')}</td><td>${d10(r.expires_on)}</td><td>${pill(r.status)}</td><td><div class="sh-btns">${docBtns(r)}</div></td></tr>`).join('')}</tbody></table>` : empty('No documents uploaded yet.'))}`;
      $$('[data-act]', R).forEach((b) => { b.onclick = () => { if (b.dataset.act === 'up') return modal(`Upload document · ${c.code}`, docForm(ID, c.customer_type, {}), (f) => upload(`/${ID}/documents`, f).then(() => { toast('Document uploaded.'); load(); }), 'Upload', true); docAction(b.dataset.act, d.rows[Number(b.closest('tr').dataset.i)], load); }; });
      const u = $('#cu-actions [data-act=up]'); if (u) u.onclick = () => modal(`Upload document · ${c.code}`, docForm(ID, c.customer_type, {}), (f) => upload(`/${ID}/documents`, f).then(() => { toast('Document uploaded.'); load(); }), 'Upload', true);
    }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    load();
  }

  // ═════════ 8. CREDIT ═════════
  function creditList() {
    listView(R, { ep: '/', ph: 'Search customer…', sort: 'name:asc', kpis: (d) => [['Customers', d.stats.total], ['Active', d.stats.active]], filters: [{ n: 'customer_type', l: 'All types', o: REF.customer_types }, { n: 'credit_status', l: 'All credit statuses', o: ['None', 'Pending Approval', 'Approved', 'Rejected', 'Restricted'] }],
      cols: [['Customer', (r) => `<b>${esc(r.code)}</b> ${esc(r.name)}`, 'name'], ['Type', (r) => esc(r.customer_type)], ['Account', (r) => pill(r.status)], ['Credit status', (r) => pill(r.credit_status)]], actions: (r) => link(`${PAGE}credit-limits/${r.id}`, 'Credit & terms'), on() {}, empty: 'No customers yet.' });
  }
  function creditDetail() {
    const load = () => api('GET', `/${ID}/credit`).then((c) => {
      const s = c.summary; const a = c.account; const cu = c.customer; const pend = c.credit_status === 'Pending Approval'; const t = c.terms || {};
      setActions(`<a class="btn" href="${PAGE}credit-limits">← All customers</a>${link(`${PAGE}customer-directory/${cu.id}`, 'Customer')}`);
      R.innerHTML = `${card(`${esc(cu.name)} <small>${esc(cu.code)}</small> ${pill(c.credit_status)} ${pill(cu.status)}`, `<div class="sh-btns">${PERM.write ? btn('request', 'Request Credit Approval') : ''}${PERM.creditApprove && pend ? btn('approve', 'Approve Credit', '', 1) + btn('reject', 'Reject Credit') : ''}${PERM.creditApprove ? btn('limit', 'Set Credit Limit') : ''}${PERM.credit ? btn('terms', 'Update Payment Terms') + btn('alerts', 'Configure Alerts') : ''}</div>${pend && a ? `<p>Requested limit: <b>${money(a.requested_limit, a.currency)}</b> by ${esc(a.requested_by || '—')}</p>` : ''}`)}
      ${kpis([['Credit limit', money(s.credit_limit, s.currency)], ['Utilized', money(s.utilized_credit, s.currency)], ['Available', money(s.available_credit, s.currency)], ['Outstanding', money(s.outstanding_balance, s.currency)], ['Overdue', money(s.overdue_amount, s.currency)], ['Utilization', s.utilization_pct == null ? '—' : s.utilization_pct + '%']])}
      ${card('Payment terms', kv([['Terms', t.payment_terms || 'Not configured'], ['Due days', t.due_days], ['Billing cycle', t.billing_cycle], ['Payment method', t.payment_method], ['Late payment rules', t.late_rules], ['Discount', t.discount_pct ? t.discount_pct + '%' : '—'], ['Approved by', a && a.approved_by], ['Approved on', a && dt(a.approved_at)], ['Credit expires', a && d10(a.expires_on)], ['Restrict bookings over limit', a ? (a.restrict_bookings ? 'Yes' : 'No') : '—'], ['Alert at', a ? a.alert_pct + '%' : '—']]))}
      ${card('Open invoices', table(['Invoice', 'Issued', 'Due', 'Amount', 'Paid', 'Balance'], c.open_invoices.map((r) => [esc(r.number), d10(r.issued_on), d10(r.due_on), money(r.amount), money(r.paid), money(r.balance)]), 'No open invoices.'))}
      ${card('Payment history', table(['Payment', 'Invoice', 'Method', 'Date', 'Amount', 'Status'], c.payments.map((r) => [esc(r.number), esc(r.invoice || '—'), esc(r.method), d10(r.paid_on), money(r.amount), pill(r.status)]), 'No payments recorded.'))}
      ${card('Credit history', timeline(c.history))}`;
      $$('[data-act]', R).forEach((b) => { b.onclick = () => ({
        request: () => modal('Request credit approval', fields([{ n: 'amount', l: 'Requested credit limit', t: 'number', step: '0.01', req: 1 }, { n: 'currency', l: 'Currency', d: s.currency }, { n: 'reason', l: 'Justification', t: 'textarea', full: 1 }]), (f) => api('POST', `/${ID}/credit/request`, collect(f)).then(() => { toast('Credit request submitted.'); load(); }), 'Submit'),
        approve: () => modal('Approve credit', fields([{ n: 'limit', l: 'Approved limit', t: 'number', step: '0.01', d: a && a.requested_limit }, { n: 'expires_on', l: 'Credit valid until', t: 'date' }, { n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }]), (f) => api('PATCH', `/${ID}/credit/approve`, collect(f)).then(() => { toast('Credit approved.'); load(); }), 'Approve'),
        reject: () => reasonBox('Reject credit request', 'Rejection reason', (v) => api('PATCH', `/${ID}/credit/reject`, v).then(() => { toast('Credit rejected.'); load(); }), 'Reject'),
        limit: () => modal('Set credit limit', fields([{ n: 'limit', l: 'Credit limit', t: 'number', step: '0.01', req: 1, d: a && a.credit_limit }, { n: 'currency', l: 'Currency', d: s.currency }, { n: 'expires_on', l: 'Credit valid until', t: 'date' }, { n: 'remarks', l: 'Remarks', t: 'textarea', full: 1 }]), (f) => api('POST', `/${ID}/credit/limit`, collect(f)).then(() => { toast('Credit limit updated.'); load(); })),
        terms: () => { const m = modal('Update payment terms', '<div data-tf></div>', (f) => api('PUT', `/${ID}/payment-terms`, collect(f)).then(() => { toast('Payment terms updated.'); load(); })); const host = $('[data-tf]', m); const draw = (v) => { host.innerHTML = fields([{ n: 'terms_type', l: 'Payment terms', t: 'select', o: REF.payment_terms, req: 1 }, v.terms_type === 'Custom' ? { n: 'due_days', l: 'Payment due days', t: 'number', req: 1 } : null, { n: 'billing_cycle', l: 'Billing cycle', t: 'select', o: REF.billing_cycles }, { n: 'payment_method', l: 'Payment method' }, { n: 'discount_pct', l: 'Applicable discount (%)', t: 'number', step: '0.01' }, { n: 'late_rules', l: 'Late payment rules', t: 'textarea', full: 1 }], v); $('[name=terms_type]', host).onchange = (e) => draw(Object.assign(collect(host.closest('form')), { terms_type: e.target.value })); }; draw({ terms_type: t.terms_type, due_days: t.due_days, billing_cycle: t.billing_cycle || 'Monthly', payment_method: t.payment_method, discount_pct: t.discount_pct, late_rules: t.late_rules }); },
        alerts: () => modal('Credit alerts & restrictions', fields([{ n: 'alert_pct', l: 'Alert when utilization reaches (%)', t: 'number', d: a ? a.alert_pct : 80 }, { n: 'restrict_bookings', l: 'Block bookings that exceed the credit limit', t: 'checkbox', d: a ? a.restrict_bookings : true, full: 1 }]), (f) => api('PUT', `/${ID}/credit/alerts`, collect(f)).then(() => { toast('Alert settings saved.'); load(); })),
      }[b.dataset.act])(); });
    }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    load();
  }

  // ═════════ 9. SUSPENSION & HISTORY ═════════
  function suspensionList() {
    setActions(btn('find', 'Find customer', '', 1)); $('[data-act=find]').onclick = () => pickCustomer((cid) => goto(`${PAGE}suspension-history/${cid}`));
    listView(R, { ep: '/suspensions', ph: 'Search customer…', empty: 'No suspended, restricted or inactive customers.', sort: 'updated:desc', kpis: (d) => [['Suspended', d.counts.Suspended || 0], ['Restricted', d.counts.Restricted || 0], ['Under review', d.counts['Under Review'] || 0], ['Inactive', d.counts.Inactive || 0], ['Closed', d.counts.Closed || 0], ['Active', d.counts.Active || 0]],
      filters: [{ n: 'status', l: 'All held statuses', o: ['Suspended', 'Restricted', 'Under Review', 'Inactive', 'Closed'] }], cols: [['Customer', (r) => `<b>${esc(r.code)}</b> ${esc(r.name)}`, 'name'], ['Type', (r) => esc(r.customer_type)], ['Status', (r) => pill(r.status)], ['Reason', (r) => esc(r.status_reason || '—')], ['Since', (r) => d10(r.updated_at), 'updated']], actions: (r) => link(`${PAGE}suspension-history/${r.id}`, 'Account history'), on() {} });
  }
  function suspensionDetail() {
    let tab = 'Account changes';
    const load = () => Promise.all([api('GET', `/${ID}/account-history?per_page=50`), api('GET', `/${ID}`)]).then(([h, c]) => {
      const s = h.suspension || {}; const st = c.status;
      setActions(`<a class="btn" href="${PAGE}suspension-history">← Back</a>${link(`${PAGE}customer-directory/${c.id}`, 'Customer')}`);
      const can = (set) => PERM[set]; const B = (a, l, ok, pr) => (ok ? btn(a, l, '', pr) : '');
      R.innerHTML = `${card(`${esc(c.name)} <small>${esc(c.code)} · ${esc(c.customer_type)}</small> ${pill(st)}`, `<div class="sh-btns">${B('suspend', 'Suspend', can('suspend') && ['Active', 'Restricted', 'Under Review', 'Pending'].includes(st))}${B('restrict', 'Restrict', can('suspend') && ['Active', 'Under Review'].includes(st))}${B('review', 'Place Under Review', can('suspend') && ['Active', 'Pending'].includes(st))}${B('deactivate', 'Deactivate', can('suspend') && ['Active', 'Pending', 'Restricted', 'Under Review'].includes(st))}${B('reactivate', 'Reactivate', can('reactivate') && ['Suspended', 'Restricted', 'Inactive', 'Under Review'].includes(st), 1)}${B('activate', 'Activate Account', can('reactivate') && st === 'Pending', 1)}${B('close', 'Close Account', can('suspend') && st !== 'Closed')}</div><br>${kv([['Current status', pill(st), 1], ['Reason', c.status_reason], ['Last suspension by', s.suspended_by], ['Suspension date', dt(s.suspended_at)], ['Reactivated by', s.reactivated_by], ['Reactivation date', dt(s.reactivated_at)], ['Administrative remarks', s.reason]])}<small>Suspending never deletes shipments, invoices or history; it only blocks new bookings.</small>`)}
      <div class="sh-tabs">${['Account changes', 'KYC history', 'Credit history', 'Bookings', 'Shipments', 'Payments', 'Full audit timeline'].map((t) => `<button data-tab="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('')}</div><div id="tab"><div class="sh-load">Loading…</div></div>`;
      $$('[data-tab]', R).forEach((b) => { b.onclick = () => { tab = b.dataset.tab; load(); }; }); const th = $('#tab'); const ent = (e) => api('GET', `/${ID}/audit-logs?entity=${e}&per_page=50`).then((d) => { th.innerHTML = card('', timeline(d.rows)); }).catch(fail);
      const rel = (k, head, fn) => api('GET', `/${ID}/${k}?per_page=25`).then((d) => { th.innerHTML = card('', table(head, d.rows.map(fn), 'Nothing recorded.')); }).catch(fail);
      ({ 'Account changes': () => { th.innerHTML = card('', timeline(h.rows)); }, 'KYC history': () => ent('kyc'), 'Credit history': () => ent('credit'), Bookings: () => rel('bookings', ['Number', 'Route', 'Amount', 'Status'], (r) => [esc(r.number), `${esc(r.origin)} → ${esc(r.destination)}`, money(r.amount), pill(r.status)]), Shipments: () => rel('shipments', ['Number', 'Route', 'Status'], (r) => [esc(r.number), `${esc(r.origin)} → ${esc(r.destination)}`, pill(r.status)]),
        Payments: () => (PERM.financial ? rel('payments', ['Number', 'Method', 'Date', 'Amount', 'Status'], (r) => [esc(r.number), esc(r.method), d10(r.paid_on), money(r.amount), pill(r.status)]) : (th.innerHTML = empty('You do not have permission to view financial information.'))), 'Full audit timeline': () => api('GET', `/${ID}/audit-logs?per_page=100`).then((d) => { th.innerHTML = card('', timeline(d.rows)); }).catch(fail) }[tab])();
      const LBL = { suspend: 'Suspension reason', restrict: 'Restriction reason', review: 'Reason for review', deactivate: 'Reason for deactivation', reactivate: 'Reactivation remarks', close: 'Reason for closing the account' };
      $$('[data-act]', R).forEach((b) => { const a = b.dataset.act; b.onclick = () => (a === 'activate' ? confirmBox('Activate account', 'The customer will become available for bookings.', () => api('POST', `/${ID}/activate`, {}).then(() => { toast('Account activated.'); load(); }), 'Activate') : reasonBox(b.textContent, LBL[a], (v) => api('POST', `/${ID}/${a}`, v).then(() => { toast(`${b.textContent} done.`); load(); }), b.textContent)); });
    }).catch((e) => { R.innerHTML = card('', empty(e.message)); });
    load();
  }

  // ── router ──
  function route() {
    const key = `${SLUG}:${MODE}`;
    const M = {
      'customer-app-requests:list': requestsList, 'customer-app-requests:detail': requestDetail, 'customer-app-requests:new': () => { setActions('<a class="btn" href="' + PAGE + 'customer-app-requests">← Back</a>'); R.innerHTML = card('', '<p>Create a registration request on behalf of a customer.</p><button class="btn btn-primary" id="nr">Open form</button>'); $('#nr').onclick = newRequest; newRequest(); },
      'customer-directory:list': () => directory(null), 'customer-directory:detail': () => customerDetail(null), 'customer-directory:new': () => customerForm(null), 'customer-directory:edit': () => customerForm(null),
      'customer-profile:list': () => directory('Individual'), 'customer-profile:detail': () => customerDetail('Individual'), 'customer-profile:new': () => customerForm('Individual'), 'customer-profile:edit': () => customerForm('Individual'),
      'corporate-directory:list': () => directory('Corporate'), 'corporate-directory:detail': () => customerDetail('Corporate'), 'corporate-directory:new': () => customerForm('Corporate'), 'corporate-directory:edit': () => customerForm('Corporate'),
      'corporate-details:list': corporateList, 'corporate-details:detail': corporateDetail,
      'kyc-verification:list': kycList, 'kyc-verification:detail': kycDetail, 'documents-compliance:list': docsList, 'documents-compliance:detail': complianceDetail,
      'credit-limits:list': creditList, 'credit-limits:detail': creditDetail, 'suspension-history:list': suspensionList, 'suspension-history:detail': suspensionDetail,
    };
    (M[key] || (() => { R.innerHTML = card('', empty('This page is not available.')); }))();
  }
  Promise.all([ref(), api('GET', '/me')]).then(([, me]) => { PERM = me.permissions; return geo(''); }).then(route).catch((e) => { R.innerHTML = card('', empty(e.message || 'Could not load.')); });
})();
