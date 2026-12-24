'use strict';
/* ASHIA Logistics customer portal - vanilla SPA over /api/v1. All data comes from the API; nothing is hardcoded. */
const API = '/api/v1';
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = { tok: null, ref: null, user: null, cfg: null };
try { S.tok = localStorage.getItem('ashia_at'); S.ref = localStorage.getItem('ashia_rt'); } catch (e) { /* storage blocked */ }
const save = () => { try { S.tok ? (localStorage.setItem('ashia_at', S.tok), localStorage.setItem('ashia_rt', S.ref || '')) : (localStorage.removeItem('ashia_at'), localStorage.removeItem('ashia_rt')); } catch (e) { /* ignore */ } };

async function api(method, path, body, retry = true) {
  const opt = { method, headers: { Accept: 'application/json' } };
  if (S.tok) opt.headers.Authorization = `Bearer ${S.tok}`;
  if (body instanceof FormData) opt.body = body; else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  let r; try { r = await fetch(API + path, opt); } catch (e) { throw { message: 'Network error - check your connection.', fields: {} }; }
  if (r.status === 401 && retry && S.ref && !path.startsWith('/auth/')) {
    const rr = await fetch(`${API}/auth/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: S.ref }) });
    if (rr.ok) { const d = (await rr.json()).data; S.tok = d.access_token; S.ref = d.refresh_token || S.ref; save(); return api(method, path, body, false); }
    S.tok = null; save(); location.hash = '#/login';
  }
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) return r.ok ? r : Promise.reject({ message: `Request failed (${r.status})`, fields: {} });
  const j = await r.json();
  if (!r.ok || j.success === false) throw { message: (j.error && j.error.message) || j.message || 'Request failed', fields: (j.error && j.error.field_errors) || {}, status: r.status };
  return j;
}
const toast = (m, bad) => { const t = document.createElement('div'); t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = m; $('#toasts').appendChild(t); setTimeout(() => t.remove(), 4500); };
const money = (n, c = 'XAF') => `${Number(n || 0).toLocaleString()} ${c}`;
const dt = (v) => (v ? String(v).slice(0, 10) : '-');
const PILL = { Delivered: 'green', Approved: 'green', Confirmed: 'green', Accepted: 'green', Cleared: 'green', 'In Transit': 'blue', 'In Progress': 'blue', Requested: 'blue', Dispatched: 'blue', Delayed: 'red', Rejected: 'red', Cancelled: 'red', Declined: 'red', Pending: 'amber', 'Info Requested': 'amber', 'Documents Pending': 'amber', 'Under Review': 'amber' };
const pill = (s) => `<span class="pill p-${PILL[s] || 'blue'}">${esc(s)}</span>`;
const empty = (m) => `<div class="empty">${esc(m)}</div>`;
const fe = (e, k) => (e && e.fields && e.fields[k] ? `<div class="err">${esc(e.fields[k][0])}</div>` : '');
const errBox = (e) => `<div class="err" role="alert">${esc(e.message || 'Something went wrong')}${Object.values(e.fields || {}).map((v) => `<br>${esc(v[0])}`).join('')}</div>`;
const loading = () => { $('#view').innerHTML = '<div class="empty"><span class="spin"></span> Loading...</div>'; };
const confirmBox = (msg) => new Promise((res) => {
  const m = $('#modal'); m.hidden = false; m.innerHTML = `<div class="card"><h3>Please confirm</h3><p>${esc(msg)}</p><div class="bar"><button class="btn danger" id="cy">Confirm</button><button class="btn ghost" id="cn">Cancel</button></div></div>`;
  $('#cy').onclick = () => { m.hidden = true; res(true); }; $('#cn').onclick = () => { m.hidden = true; res(false); };
});
const askBox = (title, label) => new Promise((res) => {
  const m = $('#modal'); m.hidden = false; m.innerHTML = `<div class="card"><h3>${esc(title)}</h3><div class="f"><label>${esc(label)}</label><textarea id="ax" rows="3"></textarea></div><div class="bar"><button class="btn" id="cy">Submit</button><button class="btn ghost" id="cn">Cancel</button></div></div>`;
  $('#cy').onclick = () => { const v = $('#ax').value.trim(); if (!v) return toast('This field is required.', true); m.hidden = true; res(v); }; $('#cn').onclick = () => { m.hidden = true; res(null); };
});
const form = (f) => Object.fromEntries([...new FormData(f).entries()].filter(([, v]) => v !== '' && !(v instanceof File)));
const busy = (btn, on) => { if (btn) btn.disabled = on; };
function pager(meta, go) { if (!meta || meta.last_page <= 1) return ''; return `<div class="bar"><button class="btn ghost sm" ${meta.page <= 1 ? 'disabled' : ''} data-pg="${meta.page - 1}">Prev</button><span class="muted">Page ${meta.page} / ${meta.last_page} (${meta.total})</span><button class="btn ghost sm" ${meta.page >= meta.last_page ? 'disabled' : ''} data-pg="${meta.page + 1}">Next</button></div>`; }
const bindPager = (root, go) => root.querySelectorAll('[data-pg]').forEach((b) => { b.onclick = () => go(Number(b.dataset.pg)); });
async function download(path, name) { try { const r = await fetch(API + path, { headers: { Authorization: `Bearer ${S.tok}` } }); if (!r.ok) throw new Error(); const u = URL.createObjectURL(await r.blob()); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60000); } catch (e) { toast(`Could not open ${name || 'file'}.`, true); } }

// ───────── navigation ─────────
const NAV = [['OPERATIONS', [['dashboard', 'Dashboard'], ['book', 'Book a Shipment'], ['bookings', 'My Bookings'], ['shipments', 'My Shipments'], ['track', 'Track Shipment']]],
  ['SERVICES', [['book?mode=air', 'Air Freight'], ['book?mode=sea', 'Sea Freight'], ['book?trade=import', 'Import Services'], ['book?trade=export', 'Export Services'], ['trade', 'Import / Export Orders'], ['transport', 'Business Transport'], ['customs', 'Customs Clearance'], ['delivery', 'Delivery Management']]],
  ['FINANCE', [['quotations', 'Quotations'], ['payments', 'Payments'], ['documents', 'Documents']]],
  ['ACCOUNT', [['notifications', 'Notifications'], ['profile', 'My Profile'], ['support', 'Support']]]];
const TITLES = { trade: 'Import / Export Orders', transport: 'Business Transport', dashboard: 'Dashboard', book: 'Book a Shipment', bookings: 'My Bookings', shipments: 'My Shipments', track: 'Track Shipment', customs: 'Customs Clearance', delivery: 'Delivery Management', quotations: 'Quotations', payments: 'Payments', documents: 'Documents', notifications: 'Notifications', profile: 'My Profile', support: 'Support' };
function drawSide(cur) {
  $('#side').innerHTML = '<div class="brand">ASHIA <b>LOGISTICS</b></div>' + NAV.map(([h, items]) => `<h6>${h}</h6>` + items.map(([p, l]) => `<a href="#/${p}" class="${p.split('?')[0] === cur && !p.includes('?') ? 'on' : ''}">${l}</a>`).join('')).join('');
  $('#side').classList.remove('open');
}
async function route() {
  const [path, qs] = (location.hash.slice(2) || 'dashboard').split('?'); const [page, id] = path.split('/'); const q = new URLSearchParams(qs || '');
  if (!S.tok && !['login', 'register'].includes(page)) { location.hash = '#/login'; return; }
  if (S.tok && ['login', 'register'].includes(page)) { location.hash = '#/dashboard'; return; }
  if (['login', 'register'].includes(page)) { $('#shell').hidden = true; $('#auth').hidden = false; return authPage(page); }
  $('#auth').hidden = true; $('#shell').hidden = false; drawSide(page); $('#title').textContent = TITLES[page] || 'Customer Portal'; loading();
  if (!S.user) { try { S.user = (await api('GET', '/customer/profile')).data; } catch (e) { S.tok = null; save(); location.hash = '#/login'; return; } }
  $('#who').textContent = S.user.name || '';
  refreshBadge();
  const fn = PAGES[page]; if (!fn) { $('#view').innerHTML = empty('Page not found.'); return; }
  try { await fn(id, q); } catch (e) { $('#view').innerHTML = `<div class="card">${errBox(e)}</div>`; }
}
async function refreshBadge() { try { const n = (await api('GET', '/customer/notifications/unread-count')).data; const c = n.count ?? n.unread ?? 0; $('#badge').textContent = c; $('#badge').hidden = !c; } catch (e) { /* ignore */ } }

// ───────── auth ─────────
function authPage(mode) {
  const reg = mode === 'register';
  $('#auth').innerHTML = `<div class="card"><div class="brand" style="color:var(--navy)">ASHIA <b style="color:var(--yellow)">LOGISTICS</b></div><p class="muted">${reg ? 'Create your customer account' : 'Sign in to your customer portal'}</p>
  <form id="af" novalidate>${reg ? `<div class="tabs"><button type="button" class="btn" data-t="individual">Individual</button><button type="button" class="btn ghost" data-t="company">Corporate</button></div><input type="hidden" name="account_type" value="individual">
  <div class="f"><label id="nl">Full name</label><input name="name" required></div><div class="f"><label>Email</label><input name="email" type="email" required></div><div class="f"><label for="country-trigger">Country</label><div class="country-picker" id="country-picker"><button type="button" class="country-trigger" id="country-trigger" aria-haspopup="listbox" aria-expanded="false"><span id="country-selected"><span class="spin"></span> Loading countries…</span><span aria-hidden="true">▾</span></button><div class="country-menu" id="country-menu" hidden><input id="country-search" type="search" autocomplete="off" placeholder="Search name, code, or dial code" aria-label="Search countries"><div class="country-options" id="country-options" role="listbox"></div></div><input id="country-choice" name="country_code" type="hidden" required></div></div><div class="f"><label for="register-phone">Phone</label><input id="register-phone" name="phone" type="tel" autocomplete="tel" required></div>
  <div class="f"><label>Password</label><input name="password" type="password" minlength="8" required></div>` : `<div class="f"><label>Email or phone</label><input name="login" required></div><div class="f"><label>Password</label><input name="password" type="password" required></div>`}
  <div id="ae"></div><button class="btn" style="width:100%" id="asub">${reg ? 'Create account' : 'Sign in'}</button></form>
  <p class="muted" style="text-align:center">${reg ? '<a href="#/login">Already registered? Sign in</a>' : '<a href="#/register">New customer? Register</a> &middot; <a href="#" id="fp">Forgot password?</a>'}</p></div>`;
  document.querySelectorAll('[data-t]').forEach((b) => { b.onclick = () => { $('[name=account_type]').value = b.dataset.t; document.querySelectorAll('[data-t]').forEach((x) => x.classList.toggle('ghost', x !== b)); $('#nl').textContent = b.dataset.t === 'company' ? 'Company / contact name' : 'Full name'; }; });
  if (reg) {
    const countryChoice = $('#country-choice'); const phoneInput = $('#register-phone'); const trigger = $('#country-trigger');
    const menu = $('#country-menu'); const list = $('#country-options'); const search = $('#country-search');
    let countries = []; let selectedCountry = null;
    const storedCode = (() => { try { return localStorage.getItem('ashia_country_code') || ''; } catch (_) { return ''; } })();
    const flagMarkup = (c) => `<span class="country-flag-wrap"><img class="country-flag" src="${esc(c.flag_url || c.flag)}" alt="" loading="lazy"><span class="country-flag-fallback" hidden>${esc(c.flag_emoji || '')}</span></span>`;
    const bindFlagFallbacks = (root) => root.querySelectorAll('.country-flag').forEach((img) => img.addEventListener('error', () => { img.hidden = true; const fallback = img.nextElementSibling; if (fallback) fallback.hidden = false; }, { once: true }));
    const selectCountry = (c) => {
      if (!c) return;
      const previousDial = selectedCountry && selectedCountry.dial_code || '';
      const previousNumber = phoneInput.value.trim();
      selectedCountry = c; countryChoice.value = c.code;
      try { localStorage.setItem('ashia_country_code', c.code); } catch (_) { /* storage may be unavailable */ }
      $('#country-selected').innerHTML = `${flagMarkup(c)}<span>${esc(c.name)}</span><b class="country-code">${esc(c.code)}</b><span class="country-dial">${esc(c.dial_code || '')}</span>`;
      bindFlagFallbacks($('#country-selected'));
      if (!previousNumber) phoneInput.value = c.dial_code || '';
      else if (previousDial && previousNumber.startsWith(previousDial)) phoneInput.value = (c.dial_code || '') + previousNumber.slice(previousDial.length).trim();
      phoneInput.placeholder = c.dial_code ? `${c.dial_code} phone number` : 'Enter phone number';
      menu.hidden = true; trigger.setAttribute('aria-expanded', 'false');
    };
    const renderCountries = (query = '') => {
      const q = query.trim().toLowerCase();
      const matches = countries.filter((c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q) || (c.dial_code || '').toLowerCase().includes(q));
      list.innerHTML = matches.length ? matches.map((c) => `<button type="button" class="country-option" role="option" aria-selected="${selectedCountry && selectedCountry.code === c.code}" data-country="${esc(c.code)}">${flagMarkup(c)}<span class="country-option-name">${esc(c.name)}</span><b class="country-code">${esc(c.code)}</b><span class="country-dial">${esc(c.dial_code || '')}</span></button>`).join('') : '<div class="country-no-results">No countries found.</div>';
      bindFlagFallbacks(list);
      list.querySelectorAll('[data-country]').forEach((button) => { button.onclick = () => selectCountry(countries.find((c) => c.code === button.dataset.country)); });
    };
    api('GET', '/master/countries').then((response) => {
      countries = response.data || []; renderCountries();
      selectCountry(countries.find((c) => c.code === storedCode) || countries.find((c) => c.code === 'CM') || countries[0]);
    }).catch(() => { $('#country-selected').textContent = 'Could not load countries'; });
    trigger.onclick = () => { menu.hidden = !menu.hidden; trigger.setAttribute('aria-expanded', String(!menu.hidden)); if (!menu.hidden) { search.value = ''; renderCountries(); search.focus(); } };
    search.oninput = () => renderCountries(search.value);
    document.addEventListener('click', (event) => { if (!$('#country-picker').contains(event.target)) { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); } });
  }
  if (!reg) $('#fp').onclick = async (ev) => { ev.preventDefault(); const l = (await askBox('Reset password', 'Email or phone')); if (!l) return; try { await api('POST', '/auth/forgot-password', { login: l }); toast('If the account exists, a reset code was sent.'); } catch (e) { toast(e.message, true); } };
  $('#af').onsubmit = async (ev) => {
    ev.preventDefault(); const b = $('#asub'); $('#ae').innerHTML = '';
    if (reg && !$('#country-choice').value) { $('#ae').innerHTML = '<div class="err">Select a country before continuing.</div>'; return; }
    busy(b, true);
    try { const d = (await api('POST', reg ? '/auth/register' : '/auth/login', form(ev.target))).data; S.tok = d.access_token; S.ref = d.refresh_token; S.user = null; save(); toast(reg ? 'Account created.' : 'Welcome back.'); location.hash = '#/dashboard'; route(); }
    catch (e) { $('#ae').innerHTML = errBox(e); } busy(b, false);
  };
}

// ───────── pages ─────────
const PAGES = {};
PAGES.dashboard = async () => {
  const draw = async (from, to) => {
    const qs = new URLSearchParams(); if (from) qs.set('from', from); if (to) qs.set('to', to);
    const d = (await api('GET', `/customer/portal-dashboard?${qs}`)).data; const c = d.cards;
    const k = [['Total Bookings', c.total_bookings], ['Pending Bookings', c.pending_bookings], ['Confirmed Bookings', c.confirmed_bookings], ['Active Shipments', c.active_shipments], ['In Transit', c.in_transit], ['Delivered', c.delivered], ['Cancelled', c.cancelled], ['Pending Payments', money(c.pending_payments)]];
    const tbl = (rows, cols, link) => rows.length ? `<div class="tw"><table><tr>${cols.map((x) => `<th>${x[0]}</th>`).join('')}</tr>${rows.map((r) => `<tr>${cols.map((x, i) => `<td>${i === 0 && link ? `<a href="#/${link}/${r.id}">${esc(r[x[1]])}</a>` : x[2] ? x[2](r[x[1]]) : esc(r[x[1]] ?? '-')}</td>`).join('')}</tr>`).join('')}</table></div>` : empty('Nothing yet.');
    $('#dash').innerHTML = `<div class="grid g4">${k.map((x, i) => `<div class="kpi k${i % 6}"><small>${x[0]}</small><b>${esc(x[1])}</b></div>`).join('')}</div><br>
    <div class="grid g2"><div class="card"><h3>Recent Bookings</h3>${tbl(d.recent_bookings, [['Ref', 'number'], ['Route', 'origin', null], ['Status', 'status', pill]], 'bookings')}</div>
    <div class="card"><h3>Shipment Tracking Overview</h3>${tbl(d.recent_shipments, [['Shipment', 'number'], ['Location', 'current_location'], ['Status', 'status', pill]], 'shipments')}</div>
    <div class="card"><h3>Upcoming Pickups</h3>${d.upcoming_pickups.length ? tbl(d.upcoming_pickups, [['Booking', 'number'], ['From', 'origin'], ['Date', 'pickup_date', dt]]) : empty('No upcoming pickups.')}</div>
    <div class="card"><h3>Recent Notifications</h3>${d.notifications.length ? d.notifications.map((n) => `<p><b>${esc(n.title)}</b><br><span class="muted">${esc(n.body)}</span></p>`).join('') : empty('No notifications.')}</div>
    <div class="card"><h3>Payment History</h3>${d.payments.length ? tbl(d.payments, [['Invoice', 'number'], ['Amount', 'amount', money], ['Paid', 'paid', money]]) : empty('No invoices yet.')}</div></div>`;
  };
  $('#view').innerHTML = `<div class="bar"><label>From</label><input type="date" id="df"><label>To</label><input type="date" id="dt"><button class="btn" id="dg">Apply</button><button class="btn ghost" id="dr">Reset</button></div><div id="dash"></div>`;
  $('#dg').onclick = () => draw($('#df').value, $('#dt').value).catch((e) => toast(e.message, true));
  $('#dr').onclick = () => { $('#df').value = $('#dt').value = ''; draw(); };
  await draw();
};

const SEL = (name, label, opts, val) => `<div class="f"><label>${label}</label><select name="${name}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === val ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`;
const INP = (name, label, type = 'text', extra = '') => `<div class="f"><label>${label}</label><input name="${name}" type="${type}" ${extra}><span data-e="${name}"></span></div>`;
PAGES.book = async (id, q) => {
  S.cfg = S.cfg || (await api('GET', '/freight/config')).data; const cfg = S.cfg;
  const trade = q.get('trade') || 'none'; const mode = q.get('mode') || 'air'; const scope = trade !== 'none' ? 'international' : 'domestic'; const d = new Date().toISOString().slice(0, 10);
  $('#view').innerHTML = `<form id="bf" class="card" novalidate><div class="steps"><span class="on">1 Service</span><span class="on">2 Cargo</span><span class="on">3 Pickup &amp; Delivery</span><span class="on">4 Review &amp; Submit</span></div>
  <div class="grid g3">${SEL('scope', 'Transport', [['domestic', 'Domestic'], ['international', 'International']], scope)}${SEL('mode', 'Service', [['air', 'Air Freight'], ['sea', 'Sea Freight']], mode)}
  ${SEL('trade_type', 'Trade type', [['none', 'Not applicable (domestic)'], ['import', 'Import'], ['export', 'Export']], trade)}${SEL('category', 'Cargo category', cfg.categories.map((c) => [c.id, c.label]), 'general')}</div>
  <div class="grid g3">${INP('origin', 'Origin city / country')}${INP('destination', 'Destination city / country')}${INP('pickup_date', 'Required pickup date', 'date', `min="${d}"`)}</div>
  <div class="grid g3" id="modeF"></div><div class="grid g3" id="tradeF"></div>
  <div class="grid g3">${INP('weight_kg', 'Weight (kg)', 'number', 'min="0" step="any"')}${INP('packages', 'Number of packages', 'number', 'min="1" step="1"')}${INP('dimensions', 'Dimensions (LxWxH cm)')}${INP('cargo_type', 'Cargo type')}</div>
  <div class="f"><label>Shipment description</label><textarea name="cargo_description" rows="2"></textarea><span data-e="cargo_description"></span></div>
  <div class="grid g2">${INP('pickup_address', 'Pickup address')}${INP('delivery_address', 'Delivery address')}${INP('delivery_requirements', 'Delivery requirements')}${INP('special_handling', 'Special handling instructions')}</div>
  <div id="reqdocs" class="muted"></div><div id="be"></div><div class="bar"><button class="btn" id="bs">Review &amp; Submit Booking</button></div></form>`;
  const f = $('#bf'); const sel = (n) => f.elements[n];
  const sync = () => {
    const m = sel('mode').value; const t = sel('trade_type').value;
    if (sel('scope').value === 'domestic') { sel('trade_type').value = 'none'; if (m === 'sea') sel('mode').value = 'air'; } else if (t === 'none') sel('trade_type').value = 'import';
    const mm = sel('mode').value; const tt = sel('trade_type').value;
    $('#modeF').innerHTML = mm === 'air' ? SEL('origin_airport', 'Origin airport', cfg.airports.map((a) => [a.code, `${a.code} - ${a.name}`])) + SEL('destination_airport', 'Destination airport', cfg.airports.map((a) => [a.code, `${a.code} - ${a.name}`]))
      : SEL('load_type', 'Load type', [['FCL', 'FCL (Full container)'], ['LCL', 'LCL (Less than container)']]) + SEL('container_size', 'Container size', cfg.containers.map((c) => [c, c])) + INP('volume_cbm', 'Volume (CBM)', 'number', 'min="0" step="any"') + SEL('port_of_loading', 'Port of loading', cfg.seaports.map((p) => [p.name, p.name])) + SEL('port_of_discharge', 'Port of discharge', cfg.seaports.map((p) => [p.name, p.name]));
    $('#tradeF').innerHTML = tt === 'none' ? '' : INP('supplier_name', tt === 'import' ? 'Supplier information' : 'Consignee / buyer') + INP('origin_country', 'Origin country') + INP('destination_country', 'Destination country') + INP('hs_code', 'HS code (optional)');
    const cat = cfg.categories.find((c) => c.id === sel('category').value); const need = new Set((cat ? cat.required_documents : []).map((x) => x.label));
    if (sel('scope').value === 'international') { need.add(mm === 'air' ? 'Air Waybill' : 'Bill of Lading'); need.add(tt === 'export' ? 'Export Permit' : 'Import Permit'); }
    $('#reqdocs').innerHTML = `Documents to upload after submitting: <b>${[...need].map(esc).join(', ')}</b>`;
  };
  ['scope', 'mode', 'trade_type', 'category'].forEach((n) => { sel(n).onchange = sync; }); sync();
  f.onsubmit = async (ev) => {
    ev.preventDefault(); const b = form(f); $('#be').innerHTML = ''; f.querySelectorAll('[data-e]').forEach((x) => { x.innerHTML = ''; });
    const sum = Object.entries(b).filter(([k]) => ['scope', 'mode', 'trade_type', 'origin', 'destination', 'pickup_date', 'weight_kg', 'packages'].includes(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join(' | ');
    if (!(await confirmBox(`Submit this booking?  ${sum}`))) return; const btn = $('#bs'); busy(btn, true);
    try { const r = (await api('POST', '/customer/freight/bookings', b)).data; toast(`Booking ${r.number} submitted.`); location.hash = `#/bookings/${r.id}`; }
    catch (e) { $('#be').innerHTML = errBox(e); Object.entries(e.fields || {}).forEach(([k, v]) => { const s = f.querySelector(`[data-e="${k}"]`); if (s) s.innerHTML = `<div class="err">${esc(v[0])}</div>`; }); }
    busy(btn, false);
  };
};

PAGES.bookings = async (id) => {
  if (id) return bookingDetail(id);
  let page = 1; const st = { status: '', search: '', from: '', to: '' };
  const draw = async () => {
    const qs = new URLSearchParams({ page, ...Object.fromEntries(Object.entries(st).filter(([, v]) => v)) }); const r = (await api('GET', `/customer/freight/bookings?${qs}`)).data;
    $('#bl').innerHTML = r.items.length ? `<div class="tw"><table><tr><th>Reference</th><th>Service</th><th>Route</th><th>Pickup</th><th>Status</th><th></th></tr>${r.items.map((b) => `<tr><td>${esc(b.number)}</td><td>${esc(b.service)}</td><td>${esc(b.origin)} &rarr; ${esc(b.destination)}</td><td>${dt(b.pickup_date)}</td><td>${pill(b.status)}</td><td><a class="btn ghost sm" href="#/bookings/${b.id}">Open</a></td></tr>`).join('')}</table></div>${pager(r.meta)}` : empty('No bookings found.');
    bindPager($('#bl'), (p) => { page = p; draw(); });
  };
  $('#view').innerHTML = `<div class="card"><div class="bar"><input id="s" placeholder="Search reference / city" style="max-width:230px"><select id="st"><option value="">All statuses</option>${['Pending', 'Info Requested', 'Approved', 'Rejected', 'Cancelled'].map((s) => `<option>${s}</option>`).join('')}</select><input type="date" id="f1"><input type="date" id="f2"><a class="btn" href="#/book">+ New booking</a></div><div id="bl"></div></div>`;
  const ch = () => { st.search = $('#s').value.trim(); st.status = $('#st').value; st.from = $('#f1').value; st.to = $('#f2').value; page = 1; draw().catch((e) => toast(e.message, true)); };
  ['s', 'st', 'f1', 'f2'].forEach((i) => { $('#' + i).onchange = ch; }); await draw();
};
/** Booking Details > Quotation: before the quotation is sent only a "pricing under review" message (no price, no quotation number); after it, the itemised breakdown from the backend. */
function quotationCards(b) {
  const sent = (b.quotations || []).filter((x) => Number(x.amount) > 0);
  if (!sent.length) return `<div class="card" style="background:var(--tint)"><b>Pricing under review</b><br><span class="muted">${esc(b.pricing_message || 'Your booking request was received. Pricing is under review; your quotation will appear here once it is ready.')}</span></div>`;
  return sent.map((x) => {
    const items = ((x.lines || {}).line_items || []).filter((l) => Number(l.amount) !== 0); const cur = x.currency; const expired = x.status === 'Expired' || (x.status === 'Approved' && String(x.valid_until).slice(0, 10) < new Date().toISOString().slice(0, 10));
    const rows = items.map((l) => `<tr><td>${esc(l.label)}</td><td style="text-align:right">${money(l.amount, cur)}</td></tr>`).join('');
    return `<div class="card" style="background:var(--tint)"><b>${esc(x.quotation_number || 'Quotation')}</b>${x.current_revision > 1 ? ` <span class="muted">revision ${x.current_revision}</span>` : ''} ${pill(expired ? 'Expired' : x.status === 'Approved' ? 'Quoted' : x.status)}<br><span class="muted">Valid until ${dt(x.valid_until)}</span>
    <div class="tw"><table>${rows}${x.subtotal != null ? `<tr><td><b>Subtotal</b></td><td style="text-align:right"><b>${money(x.subtotal, cur)}</b></td></tr>` : ''}${x.tax_total != null ? `<tr><td>Tax</td><td style="text-align:right">${money(x.tax_total, cur)}</td></tr>` : ''}${Number(x.rounding) ? `<tr><td>Rounding adjustment</td><td style="text-align:right">${money(x.rounding, cur)}</td></tr>` : ''}<tr><td><b>Final quoted amount (${esc(cur)})</b></td><td style="text-align:right"><b>${money(x.amount, cur)}</b></td></tr></table></div>
    <span class="muted">${esc(x.terms || '')}</span>
    ${x.status === 'Approved' && !expired ? `<div class="bar"><button class="btn sm" data-q="accept" data-id="${x.id}" data-rev="${x.current_revision || ''}">Accept Quotation</button><button class="btn danger sm" data-q="decline" data-id="${x.id}" data-rev="${x.current_revision || ''}">Reject Quotation</button><button class="btn ghost sm" data-q="revision" data-id="${x.id}">Ask for clarification</button></div>` : (expired ? '<span class="muted">This quotation has expired. We will send a new one if you still need it.</span>' : '')}</div>`;
  }).join('');
}
async function bookingDetail(id) {
  const b = (await api('GET', `/customer/freight/bookings/${id}`)).data; const d = b.details || {};
  const ship = (await api('GET', `/customer/bookings/${id}`)).data.shipment;
  const live = !['Rejected', 'Cancelled'].includes(b.status);
  $('#view').innerHTML = `<a href="#/bookings">&larr; Back</a><div class="card"><h3>${esc(b.number)} ${pill(b.status)}</h3><div class="grid g3">
  <div><label>Service</label>${esc(b.service)}</div><div><label>Route</label>${esc(b.origin)} &rarr; ${esc(b.destination)}</div><div><label>Pickup</label>${dt(b.pickup_date)}</div><div><label>Weight</label>${esc(b.weight_kg)} kg</div><div><label>Packages</label>${esc(d.packages)}</div><div><label>Shipment</label>${ship ? `<a href="#/shipments/${ship.id}">${esc(ship.number)}</a>` : 'Created after approval'}</div></div>
  <p>${esc(b.cargo_description)}</p>${b.info_request ? `<div class="err">Information requested: ${esc(b.info_request)}</div>` : ''}
  <div class="bar">${live ? '<button class="btn danger sm" id="cx">Request cancellation</button>' : ''}${b.scope === 'international' && ['Approved', 'Confirmed'].includes(b.status) ? '<button class="btn sm" id="cu">Request customs clearance</button>' : ''}</div></div>
  <div class="card"><h3>Quotation</h3>${quotationCards(b)}</div>
  <div class="card"><h3>Documents</h3><div class="tw"><table><tr><th>Required</th><th>Status</th></tr>${b.required_documents.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.uploaded ? pill('Approved').replace('Approved', 'Uploaded') : '<span class="pill p-amber">Missing</span>'}</td></tr>`).join('')}</table></div>
  ${b.documents.map((x) => `<p><a href="#" data-dl="${x.id}">${esc(x.original_name)}</a> <span class="muted">(${esc(x.doc_type)}, ${Math.round(x.size / 1024)} KB)</span></p>`).join('')}
  ${live ? `<form id="uf" class="bar"><select name="doc_type">${Object.entries((S.cfg || (S.cfg = null, { documents: {} })).documents || {}).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select><input type="file" name="file" accept=".pdf,.png,.jpg,.jpeg" required style="max-width:260px"><button class="btn sm">Upload</button></form><span class="muted">PDF/JPG/PNG up to 10 MB</span>` : ''}</div>`;
  document.querySelectorAll('[data-dl]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); download(`/customer/freight/files/${a.dataset.dl}`, a.textContent); }; });
  document.querySelectorAll('[data-q]').forEach((bt) => { bt.onclick = async () => {
    const k = bt.dataset.q; let body = {};
    if (k === 'decline' && !(await confirmBox('Reject this quotation?'))) return; if (k === 'accept' && !(await confirmBox('Accept this quotation?'))) return;
    if (k === 'revision') { const n = await askBox('Request clarification', 'What would you like clarified?'); if (!n) return; body = { note: n }; }
    if (k === 'accept' || k === 'decline') body = { revision: bt.dataset.rev ? Number(bt.dataset.rev) : undefined };
    if (k === 'decline') { const why = await askBox('Reject quotation', 'Reason (optional)'); if (why) body.reason = why; }
    try { await api('POST', `/quotes/${bt.dataset.id}/${k}`, body); toast('Done.'); bookingDetail(id); } catch (e) { toast(e.message, true); } }; });
  if ($('#cx')) $('#cx').onclick = async () => { const r = await askBox('Request cancellation', 'Reason'); if (!r) return; try { await api('POST', `/bookings/${id}/cancel`, { reason: r }); toast('Cancellation requested.'); bookingDetail(id); } catch (e) { toast(e.message, true); } };
  if ($('#cu')) $('#cu').onclick = async () => { try { await api('POST', '/customer/customs', { booking_id: id }); toast('Customs clearance requested.'); location.hash = '#/customs'; } catch (e) { toast(e.message, true); } };
  if ($('#uf')) { if (!S.cfg) S.cfg = (await api('GET', '/freight/config')).data; $('#uf [name=doc_type]').innerHTML = Object.entries(S.cfg.documents).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
    $('#uf').onsubmit = async (ev) => { ev.preventDefault(); const fd = new FormData(ev.target); if (fd.get('file').size > 10 * 1024 * 1024) return toast('File too large (max 10 MB).', true); try { await api('POST', `/customer/freight/bookings/${id}/documents`, fd); toast('Document uploaded.'); bookingDetail(id); } catch (e) { toast(e.message + ' ' + Object.values(e.fields || {}).join(' '), true); } }; }
}

PAGES.shipments = async (id) => {
  if (id) return shipmentDetail(id);
  let page = 1; const st = { status: '' };
  const draw = async () => {
    const r = (await api('GET', `/customer/shipments?page=${page}${st.status ? `&status=${encodeURIComponent(st.status)}` : ''}`)).data;
    $('#sl').innerHTML = r.items.length ? `<div class="tw"><table><tr><th>Shipment</th><th>Service</th><th>Route</th><th>ETA</th><th>Status</th></tr>${r.items.map((s) => `<tr><td><a href="#/shipments/${s.id}">${esc(s.number)}</a></td><td>${esc(s.service)}</td><td>${esc(s.origin)} &rarr; ${esc(s.destination)}</td><td>${dt(s.eta)}</td><td>${pill(s.status)}</td></tr>`).join('')}</table></div>${pager(r.meta)}` : empty('No shipments yet. They appear after a booking is approved.');
    bindPager($('#sl'), (p) => { page = p; draw(); });
  };
  $('#view').innerHTML = `<div class="card"><div class="bar"><select id="st"><option value="">All statuses</option>${['Scheduled', 'In Transit', 'Delayed', 'Delivered'].map((s) => `<option>${s}</option>`).join('')}</select></div><div id="sl"></div></div>`;
  $('#st').onchange = () => { st.status = $('#st').value; page = 1; draw(); }; await draw();
};
const timelineHtml = (t) => `<ul class="tl">${t.events.length ? t.events.map((e) => `<li><b>${esc(e.to_status)}</b> <span class="muted">${esc(String(e.created_at).replace('T', ' ').slice(0, 16))}</span><br>${esc(e.note || '')}</li>`).join('') : '<li class="muted">No tracking events recorded yet.</li>'}</ul>`;
async function shipmentDetail(id) {
  const [s, tl, dv] = await Promise.all([api('GET', `/customer/shipments/${id}`), api('GET', `/shipments/${id}/tracking`), api('GET', `/customer/deliveries/${id}`)]); const sh = s.data; const t = tl.data; const d = dv.data;
  $('#view').innerHTML = `<a href="#/shipments">&larr; Back</a><div class="card"><h3>${esc(sh.number)} ${pill(sh.status)}</h3><div class="grid g3"><div><label>Route</label>${esc(sh.origin)} &rarr; ${esc(sh.destination)}</div><div><label>Current location</label>${esc(t.current_location || 'Not recorded')}</div><div><label>ETA</label>${dt(sh.eta)}</div>
  <div><label>Customs</label>${esc(t.customs_status || 'n/a')}</div><div><label>Delivery</label>${esc(t.delivery_status)}</div><div><label>Assigned</label>${d.assignment ? esc([d.assignment.transporter, d.assignment.driver, d.assignment.vehicle].filter(Boolean).join(' / ') || 'Pending') : 'Pending assignment'}</div></div></div>
  <div class="grid g2"><div class="card"><h3>Shipment Timeline</h3>${timelineHtml(t)}</div>${deliveryCard(d)}</div>`;
  bindDelivery(d, () => shipmentDetail(id));
}
function deliveryCard(d) {
  const done = d.status === 'Delivered';
  return `<div class="card"><h3>Pickup &amp; Delivery</h3><p class="muted">Pickup: ${dt(d.pickup_date)} ${esc(d.pickup_window || '')}<br>Delivery: ${dt(d.delivery_date)} ${esc(d.delivery_window || '')} ${esc(d.delivery_address || '')}</p>
  ${done ? `<p>Delivered ${dt(d.delivered_at)} to <b>${esc(d.receiver_name || '-')}</b></p>${d.pod_available ? `<button class="btn sm" id="pod">View proof of delivery</button>` : '<p class="muted">POD not uploaded yet.</p>'}` : `<form id="df2"><div class="grid g2">${INP('delivery_date', 'Delivery date', 'date', `min="${new Date().toISOString().slice(0, 10)}"`)}${SEL('window', 'Time window', [['', 'Any'], ['morning', 'Morning'], ['afternoon', 'Afternoon'], ['evening', 'Evening']])}</div>${INP('delivery_address', 'Delivery address')}${INP('instructions', 'Delivery instructions')}<div id="de"></div><button class="btn sm">Schedule delivery</button></form>
  <form id="pf2" class="bar" style="margin-top:10px"><input type="date" name="pickup_date" required min="${new Date().toISOString().slice(0, 10)}"><button class="btn ghost sm">Schedule pickup</button></form>`}</div>`;
}
function bindDelivery(d, reload) {
  if ($('#pod')) $('#pod').onclick = () => download(`/documents/pod-${d.id}/download-url`, 'POD').catch(() => {});
  if ($('#pod')) $('#pod').onclick = async () => { try { const u = (await api('GET', `/documents/pod-${d.id}/download-url`)).data.url; window.open(u, '_blank'); } catch (e) { toast(e.message, true); } };
  if ($('#df2')) { const f = $('#df2'); f.elements.delivery_address.value = d.delivery_address || ''; f.onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', `/customer/shipments/${d.id}/delivery-schedule`, form(f)); toast('Delivery scheduled.'); reload(); } catch (e) { $('#de').innerHTML = errBox(e); } }; }
  if ($('#pf2')) $('#pf2').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', `/customer/shipments/${d.id}/pickup-schedule`, form(ev.target)); toast('Pickup scheduled.'); reload(); } catch (e) { toast(e.message + ' ' + Object.values(e.fields || {}).join(' '), true); } };
}

PAGES.track = async (id, q) => {
  $('#view').innerHTML = `<div class="card"><form id="tf" class="bar"><input name="ref" placeholder="Shipment or booking reference" style="min-width:280px" value="${esc(q.get('ref') || '')}" required><button class="btn">Track</button></form><div id="tr"></div></div>`;
  let timer = null; const go = async (ref, quiet) => {
    try { const t = (await api('GET', `/shipments/track/${encodeURIComponent(ref)}`)).data;
      $('#tr').innerHTML = `<h3>${esc(t.number || t.booking_number)} ${pill(t.status)}</h3><div class="grid g3"><div><label>Service</label>${esc(t.service || '-')}</div><div><label>Route</label>${esc(t.origin)} &rarr; ${esc(t.destination)}</div><div><label>ETA</label>${dt(t.eta)}</div><div><label>Current location</label>${esc(t.current_location || 'Not recorded')}</div><div><label>Customs</label>${esc(t.customs_status || 'n/a')}</div><div><label>Delivery</label>${esc(t.delivery_status)}</div></div><h3 style="margin-top:14px">Tracking history</h3>${timelineHtml(t)}<p class="muted">Updates automatically every 30 seconds.</p>`;
      clearInterval(timer); timer = setInterval(() => { if (!document.body.contains($('#tr')) || !$('#tr').innerHTML) return clearInterval(timer); go(ref, true); }, 30000);
    } catch (e) { if (!quiet) $('#tr').innerHTML = `<div class="err">${esc(e.message)}</div>`; } };
  $('#tf').onsubmit = (ev) => { ev.preventDefault(); $('#tr').innerHTML = '<span class="spin"></span>'; go(form(ev.target).ref.trim()); };
  if (q.get('ref')) go(q.get('ref'));
};

PAGES.customs = async (id) => {
  if (id) return customsDetail(id);
  const r = (await api('GET', '/customer/customs')).data; const bk = (await api('GET', '/customer/freight/bookings?per_page=100')).data.items.filter((b) => b.scope === 'international' && ['Approved', 'Confirmed'].includes(b.status));
  $('#view').innerHTML = `<div class="card"><h3>Request clearance</h3>${bk.length ? `<form id="cf" class="bar"><select name="booking_id">${bk.map((b) => `<option value="${b.id}">${esc(b.number)} - ${esc(b.origin)} → ${esc(b.destination)}</option>`).join('')}</select><button class="btn">Request customs clearance</button></form>` : '<p class="muted">Approved international bookings can be sent for clearance.</p>'}</div>
  <div class="card"><h3>My clearances</h3>${r.items.length ? `<div class="tw"><table><tr><th>No.</th><th>Type</th><th>Goods</th><th>Charges</th><th>Status</th></tr>${r.items.map((c) => `<tr><td><a href="#/customs/${c.id}">${esc(c.number)}</a></td><td>${esc(c.kind)}</td><td>${esc(c.goods)}</td><td>${c.charges == null ? '-' : money(c.charges, c.currency)}</td><td>${pill(c.status)}</td></tr>`).join('')}</table></div>` : empty('No customs requests yet.')}</div>`;
  if ($('#cf')) $('#cf').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', '/customer/customs', form(ev.target)); toast('Customs clearance requested.'); PAGES.customs(); } catch (e) { toast(e.message, true); } };
};
async function customsDetail(id) {
  const c = (await api('GET', `/customer/customs/${id}`)).data; if (!S.cfg) S.cfg = (await api('GET', '/freight/config')).data;
  $('#view').innerHTML = `<a href="#/customs">&larr; Back</a><div class="card"><h3>${esc(c.number)} ${pill(c.status)}</h3><div class="grid g3"><div><label>Goods</label>${esc(c.goods)}</div><div><label>HS code</label>${esc(c.hs_code || '-')}</div><div><label>Charges</label>${c.charges == null ? 'Not yet assessed' : money(c.charges, c.currency)}</div></div>
  ${c.pending_documents.length ? `<p class="err">Pending documents: ${c.pending_documents.map(esc).join(', ')}</p>` : ''}${c.notes ? `<p>${esc(c.notes)}</p>` : ''}${c.status === 'Cleared' ? `<p class="pill p-green">Clearance completed ${dt(c.completed_at)}</p>` : ''}</div>
  <div class="card"><h3>Customs documents</h3>${c.documents.map((x) => `<p><a href="#" data-dl="${x.id}">${esc(x.original_name)}</a> <span class="muted">${esc(x.doc_type)}</span></p>`).join('') || empty('No documents uploaded.')}
  ${c.status !== 'Cleared' ? `<form id="uf" class="bar"><select name="doc_type">${Object.entries(S.cfg.documents).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select><input type="file" name="file" accept=".pdf,.png,.jpg" required><button class="btn sm">Upload</button></form>` : ''}</div>`;
  document.querySelectorAll('[data-dl]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); download(`/customer/freight/files/${a.dataset.dl}`); }; });
  if ($('#uf')) $('#uf').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', `/customer/customs/${id}/documents`, new FormData(ev.target)); toast('Uploaded.'); customsDetail(id); } catch (e) { toast(e.message + ' ' + Object.values(e.fields || {}).join(' '), true); } };
}

PAGES.delivery = async () => {
  const r = (await api('GET', '/customer/deliveries')).data;
  $('#view').innerHTML = `<div class="card"><h3>Delivery history &amp; schedule</h3>${r.items.length ? `<div class="tw"><table><tr><th>Shipment</th><th>Route</th><th>Delivery</th><th>Receiver</th><th>Status</th></tr>${r.items.map((d) => `<tr><td><a href="#/shipments/${d.id}">${esc(d.number)}</a></td><td>${esc(d.origin)} &rarr; ${esc(d.destination)}</td><td>${dt(d.delivery_date)} ${esc(d.delivery_window || '')}</td><td>${esc(d.receiver_name || '-')}</td><td>${pill(d.status)}</td></tr>`).join('')}</table></div>` : empty('No deliveries yet.')}</div>`;
};
PAGES.quotations = async () => {
  const r = (await api('GET', '/quotes')).data;
  $('#view').innerHTML = `<div class="card">${r.items.length ? `<div class="tw"><table><tr><th>No.</th><th>Service</th><th>Route</th><th>Amount</th><th>Valid until</th><th>Status</th><th></th></tr>${r.items.map((q) => `<tr><td>${esc(q.number)}</td><td>${esc(q.service)}</td><td>${esc(q.route)}</td><td>${money(q.amount)}</td><td>${dt(q.valid_until)}</td><td>${pill(q.status)}</td><td>${q.status === 'Approved' ? `<button class="btn sm" data-a="${q.id}">Accept</button> <button class="btn danger sm" data-d="${q.id}">Reject</button>` : ''}</td></tr>`).join('')}</table></div>` : empty('No quotations yet.')}</div>`;
  document.querySelectorAll('[data-a],[data-d]').forEach((b) => { b.onclick = async () => { const acc = !!b.dataset.a; if (!(await confirmBox(acc ? 'Accept this quotation?' : 'Reject this quotation?'))) return; try { await api('POST', `/quotes/${b.dataset.a || b.dataset.d}/${acc ? 'accept' : 'decline'}`, {}); toast('Done.'); PAGES.quotations(); } catch (e) { toast(e.message, true); } }; });
};
PAGES.payments = async () => {
  const [o, p] = await Promise.all([api('GET', '/customer/payments/outstanding'), api('GET', '/customer/payments')]); const items = p.data.items || p.data;
  $('#view').innerHTML = `<div class="kpi k2" style="margin-bottom:14px"><small>Outstanding balance</small><b>${money(o.data.total)}</b></div><div class="card"><h3>Outstanding invoices</h3>${o.data.items.length ? `<div class="tw"><table><tr><th>Invoice</th><th>Amount</th><th>Paid</th><th>Balance</th><th>Due</th></tr>${o.data.items.map((i) => `<tr><td>${esc(i.number)}</td><td>${money(i.amount)}</td><td>${money(i.paid)}</td><td>${money(i.balance)}</td><td>${dt(i.due_on)}</td></tr>`).join('')}</table></div>` : empty('Nothing outstanding.')}</div>
  <div class="card"><h3>Payment history</h3>${items.length ? `<div class="tw"><table><tr><th>Date</th><th>Reference</th><th>Amount</th><th>Method</th><th>Status</th></tr>${items.map((x) => `<tr><td>${dt(x.paid_on || x.created_at)}</td><td>${esc(x.number || x.reference || x.id)}</td><td>${money(x.amount)}</td><td>${esc(x.method || '-')}</td><td>${pill(x.status || 'Paid')}</td></tr>`).join('')}</table></div>` : empty('No payments yet.')}</div>`;
};
PAGES.documents = async () => {
  const r = (await api('GET', '/customer/documents')).data; const kyc = (await api('GET', '/customer/kyc-requirements')).data.requirements || [];
  $('#view').innerHTML = `<div class="card"><h3>My documents</h3>${r.length ? `<div class="tw"><table><tr><th>Name</th><th>Type</th><th>Date</th><th></th></tr>${r.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.type)}</td><td>${dt(d.created_at)}</td><td><button class="btn ghost sm" data-d="${esc(d.id)}">Open</button></td></tr>`).join('')}</table></div>` : empty('No documents yet.')}</div>
  <div class="card"><h3>Identity / business documents</h3><form id="kf" class="bar"><select name="doc_type">${kyc.map((k) => `<option value="${esc(k.id || k.type)}">${esc(k.label || k.name || k.id)}</option>`).join('')}</select><input type="file" name="file" accept=".pdf,.png,.jpg" required><button class="btn sm">Upload</button></form></div>`;
  document.querySelectorAll('[data-d]').forEach((b) => { b.onclick = async () => { try { window.open((await api('GET', `/documents/${b.dataset.d}/download-url`)).data.url, '_blank'); } catch (e) { toast(e.message, true); } }; });
  $('#kf').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', '/customer/kyc-documents', new FormData(ev.target)); toast('Uploaded.'); PAGES.documents(); } catch (e) { toast(e.message + ' ' + Object.values(e.fields || {}).join(' '), true); } };
};
PAGES.notifications = async () => {
  let page = 1; const draw = async () => {
    const r = (await api('GET', `/customer/notifications?page=${page}`)).data; const items = r.items || r;
    $('#nl2').innerHTML = items.length ? items.map((n) => `<div class="card" style="${n.read ? 'opacity:.7' : ''}"><b>${esc(n.title)}</b> <span class="muted">${dt(n.created_at)}</span><br>${esc(n.body)} ${n.read ? '' : `<button class="btn ghost sm" data-r="${n.id}">Mark read</button>`}</div>`).join('') + pager(r.meta) : empty('No notifications.');
    bindPager($('#nl2'), (p) => { page = p; draw(); });
    document.querySelectorAll('[data-r]').forEach((b) => { b.onclick = async () => { await api('PATCH', `/notifications/${b.dataset.r}/read`, {}); draw(); refreshBadge(); }; });
  };
  $('#view').innerHTML = '<div class="bar"><button class="btn ghost" id="ra">Mark all read</button></div><div id="nl2"></div>';
  $('#ra').onclick = async () => { await api('PATCH', '/customer/notifications/read-all', {}); draw(); refreshBadge(); }; await draw();
};
PAGES.profile = async () => {
  const p = (await api('GET', '/customer/profile')).data; const addr = (await api('GET', '/customer/addresses')).data; const ad = addr.items || addr;
  const ct = (await api('GET', '/customer/contacts')).data; const cts = ct.items || ct; const corp = (S.user && S.user.account_type) === 'company';
  $('#view').innerHTML = `<div class="grid g2"><div class="card"><h3>Profile</h3><form id="pf">${INP('name', 'Name')}${INP('phone', 'Phone')}${INP('city', 'City')}<div id="pe"></div><button class="btn">Save</button></form><p class="muted">KYC: ${esc(p.kyc_status)} &middot; ${esc(p.email || '')}</p></div>
  <div class="card"><h3>Company information</h3><form id="cf2">${INP('legal_name', 'Company legal name')}${INP('email', 'Company email', 'email')}${INP('rccm', 'Registration number (RCCM)')}${INP('nif', 'Tax ID / NIF')}<div id="ce"></div><button class="btn">Save company</button></form></div>
  <div class="card"><h3>Pickup &amp; delivery addresses</h3>${ad.map((a) => `<p>${esc(a.label)}: ${esc(a.line1)}, ${esc(a.city)} ${esc(a.country)} <button class="btn danger sm" data-da="${a.id}">Delete</button></p>`).join('') || empty('No addresses.')}
  <form id="af2">${INP('label', 'Label')}${INP('line1', 'Address')}${INP('city', 'City')}${INP('country', 'Country')}<div id="ae2"></div><button class="btn sm">Add address</button></form></div>
  <div class="card"><h3>Contact persons</h3>${cts.map((c) => `<p>${esc(c.name)} ${esc(c.phone || '')} ${esc(c.email || '')} <button class="btn danger sm" data-dc="${c.id}">Delete</button></p>`).join('') || empty('No contacts.')}
  <form id="kf2">${INP('name', 'Name')}${INP('phone', 'Phone')}${INP('email', 'Email', 'email')}<div id="ke"></div><button class="btn sm">Add contact</button></form></div></div>`;
  $('#pf').elements.name.value = p.name || ''; $('#pf').elements.phone.value = p.phone || ''; $('#pf').elements.city.value = p.city || '';
  if (!corp) $('#cf2').parentElement.hidden = true; else { try { const c = (await api('GET', '/customer/company')).data; const e = $('#cf2').elements; e.legal_name.value = c.legal_name || ''; e.email.value = c.email || ''; e.rccm.value = (c.registration && c.registration.rccm) || ''; e.nif.value = (c.registration && c.registration.nif) || ''; } catch (e) { /* none yet */ } }
  const sub = (sel, errSel, fn, msg) => { $(sel).onsubmit = async (ev) => { ev.preventDefault(); try { await fn(form(ev.target)); toast(msg); PAGES.profile(); } catch (e) { $(errSel).innerHTML = errBox(e); } }; };
  sub('#pf', '#pe', (b) => api('PATCH', '/customer/profile', b), 'Profile saved.');
  sub('#cf2', '#ce', async (b) => { await api('PUT', '/customer/company', { legal_name: b.legal_name, email: b.email }); if (b.rccm && b.nif) await api('PUT', '/customer/company/registration', { rccm: b.rccm, nif: b.nif }); }, 'Company saved.');
  sub('#af2', '#ae2', (b) => api('POST', '/customer/addresses', { kind: 'pickup', ...b }), 'Address added.');
  sub('#kf2', '#ke', (b) => api('POST', '/customer/contacts', b), 'Contact added.');
  document.querySelectorAll('[data-da]').forEach((b) => { b.onclick = async () => { if (await confirmBox('Delete this address?')) { await api('DELETE', `/customer/addresses/${b.dataset.da}`); PAGES.profile(); } }; });
  document.querySelectorAll('[data-dc]').forEach((b) => { b.onclick = async () => { if (await confirmBox('Delete this contact?')) { await api('DELETE', `/customer/contacts/${b.dataset.dc}`); PAGES.profile(); } }; });
};
PAGES.support = async () => {
  const t = (await api('GET', '/customer/tickets')).data; const items = t.items || t; const faq = (await api('GET', '/support/faq')).data; const fq = faq.items || faq;
  $('#view').innerHTML = `<div class="grid g2"><div class="card"><h3>New support request</h3><form id="tf2">${INP('subject', 'Subject')}<div class="f"><label>Message</label><textarea name="message" rows="3"></textarea></div><div id="te"></div><button class="btn">Submit</button></form></div>
  <div class="card"><h3>My tickets</h3>${items.length ? items.map((x) => `<p><b>${esc(x.number || x.id)}</b> ${esc(x.subject)} ${pill(x.status)}</p>`).join('') : empty('No tickets.')}</div></div>
  <div class="card"><h3>FAQ</h3>${(Array.isArray(fq) ? fq : []).map((f) => `<p><b>${esc(f.question || f.q)}</b><br>${esc(f.answer || f.a)}</p>`).join('') || empty('No FAQ entries.')}</div>`;
  $('#tf2').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', '/customer/tickets', form(ev.target)); toast('Request submitted.'); PAGES.support(); } catch (e) { $('#te').innerHTML = errBox(e); } };
};

$('#logout').onclick = async () => { try { await api('POST', '/auth/logout', {}); } catch (e) { /* ignore */ } S.tok = S.ref = S.user = null; save(); location.hash = '#/login'; };
$('#burger').onclick = () => $('#side').classList.toggle('open');
window.addEventListener('hashchange', route); route();
