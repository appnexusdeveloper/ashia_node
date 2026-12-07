/* ASHIA Warehouse mobile app (installable PWA). Talks only to /api/v1/warehouse with the same Bearer login as the other ASHIA apps.
   Every permission is enforced by the server; the UI merely hides what the role cannot do. No data is simulated. */
(function () {
  'use strict';
  const API = '/api/v1'; const W = API + '/warehouse'; const $app = document.getElementById('app');
  const store = { get: (k) => { try { return JSON.parse(localStorage.getItem('wms.' + k)); } catch (_) { return null; } }, set: (k, v) => { try { localStorage.setItem('wms.' + k, JSON.stringify(v)); } catch (_) { /* private mode */ } }, del: (k) => { try { localStorage.removeItem('wms.' + k); } catch (_) { /* ignore */ } } };
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lab = (n) => String(n).replace(/_id$/, '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const money = (n) => Number(n || 0).toLocaleString();
  let session = store.get('session'); let META = null; let tab = 'home'; const OPT = {};

  function toast(m, bad) { const t = document.getElementById('toast'); t.textContent = m; t.className = bad ? 'err' : ''; t.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, 3800); }
  async function refresh() {
    if (!session || !session.refresh_token) return false;
    const r = await fetch(API + '/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ refresh_token: session.refresh_token }) });
    if (!r.ok) return false; const j = await r.json(); session = { ...session, ...j.data }; store.set('session', session); return true;
  }
  async function api(method, path, body, retry = true) {
    const h = { Accept: 'application/json', Authorization: 'Bearer ' + (session && session.access_token) }; let b;
    if (body instanceof FormData) b = body; else if (body) { h['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    let r; try { r = await fetch(W + path, { method, headers: h, body: b }); } catch (_) { throw new Error('No connection. Check your network and try again.'); }
    if (r.status === 401 && retry && await refresh()) return api(method, path, body, false);
    if (r.status === 401) { logout(true); throw new Error('Session expired. Sign in again.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) { const e = j.error || {}; const fe = Object.entries(e.field_errors || {}).map(([k, v]) => k + ': ' + v).join('; '); throw new Error((e.message || j.message || 'Request failed') + (fe ? ' (' + fe + ')' : '')); }
    return j;
  }
  const act = async (fn, ok) => { try { const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(e.message, true); return null; } };
  async function opts(name, q) { const k = name + (q || ''); if (!OPT[k]) OPT[k] = (await api('GET', '/options/' + name + (q || ''))).data; return OPT[k]; }
  const pill = (v) => { const s = String(v == null ? '' : v); const c = /^(Active|Approved|Available|Completed|Delivered|Paid|Online|Checked In|Released|Acknowledged)$/i.test(s) ? 'g' : /^(Suspended|Expired|Damaged|Rejected|Cancelled|Offline|Void|critical|Open|Unpaid)$/i.test(s) ? 'r' : /^(Pending|Reserved|Partial|Quarantined|warning|In Transit)$/i.test(s) ? 'a' : ''; return `<span class="pill ${c}">${esc(s)}</span>`; };
  const can = (g, l = 'r') => { if (!META) return false; if (META.role === 'super_admin') return true; const p = META.permissions[g]; return !!p && 'rwa'.indexOf(p) >= 'rwa'.indexOf(l); };
  const isCustomer = () => META && META.role === 'customer';

  // ───────── shell
  function shell(title, body, back) {
    $app.innerHTML = `<header>${back ? '<button data-back aria-label="Back">‹</button>' : ''}<h1>${esc(title)}</h1><button data-out aria-label="Sign out">⎋</button></header><main>${body}</main>${nav()}`;
    $app.querySelector('[data-out]').onclick = () => logout();
    const b = $app.querySelector('[data-back]'); if (b) b.onclick = () => go(tab);
    $app.querySelectorAll('nav [data-t]').forEach((x) => { x.onclick = () => go(x.dataset.t); });
    return $app.querySelector('main');
  }
  function nav() {
    const items = isCustomer() ? [['home', '🏠', 'Home'], ['c-stock', '📦', 'My stock'], ['c-orders', '🚚', 'Orders'], ['c-bills', '🧾', 'Invoices']] : [['home', '🏠', 'Home'], ['scan', '🔎', 'Scan'], ['receiving', '⬇️', 'Receive'], ['dispatch', '⬆️', 'Dispatch'], ['alerts', '🔔', 'Alerts']];
    return '<nav>' + items.map(([k, i, l]) => `<button data-t="${k}" class="${tab === k ? 'on' : ''}"><i>${i}</i>${l}</button>`).join('') + '</nav>';
  }
  function modalForm(title, fields, submit) {
    return opts && Promise.all(fields.map(async (f) => { const [n, l, t, o] = f; let inner; if (t && t.startsWith('ref:')) { const [nm, q] = t.slice(4).split('?'); const list = await opts(nm, q ? '?' + q : '').catch(() => []); inner = `<select name="${n}"><option value="">—</option>${list.map((x) => `<option value="${x.id}">${esc(x.label)}</option>`).join('')}</select>`; } else if (t === 'select') inner = `<select name="${n}"><option value="">—</option>${o.map((x) => `<option>${esc(x)}</option>`).join('')}</select>`; else if (t === 'check') inner = `<select name="${n}"><option value="">No</option><option value="1">Yes</option></select>`; else inner = `<input name="${n}" type="${t || 'text'}" step="any" inputmode="${t === 'number' ? 'decimal' : 'text'}">`; return `<label>${esc(l)}</label>${inner}`; })).then((parts) => {
      const m = document.createElement('div'); m.style.cssText = 'position:fixed;inset:0;background:#0008;z-index:30;overflow:auto;padding:16px';
      m.innerHTML = `<form class="card" style="max-width:520px;margin:6vh auto"><h3>${esc(title)}</h3>${parts.join('')}<div class="err" data-e></div><button class="btn">Submit</button><button type="button" class="btn sec" data-x>Cancel</button></form>`; document.body.appendChild(m);
      m.querySelector('[data-x]').onclick = () => m.remove();
      m.querySelector('form').onsubmit = async (e) => { e.preventDefault(); const b = {}; new FormData(e.target).forEach((v, k) => { if (v !== '') b[k] = v; }); try { await submit(b); m.remove(); } catch (er) { m.querySelector('[data-e]').textContent = er.message; } };
    });
  }

  // ───────── auth
  function loginView(msg) {
    $app.innerHTML = `<div class="login"><h1>ASHIA Warehouse</h1><p class="muted">Sign in with your ASHIA account.</p><form><label>Email or phone</label><input name="login" autocomplete="username" required><label>Password</label><input name="password" type="password" autocomplete="current-password" required><div class="err" data-e>${esc(msg || '')}</div><button class="btn block">Sign in</button></form></div>`;
    $app.querySelector('form').onsubmit = async (e) => {
      e.preventDefault(); const f = e.target; const btn = f.querySelector('button'); btn.disabled = true;
      try {
        const r = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ login: f.login.value.trim(), password: f.password.value }) }); const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.data || !j.data.access_token) throw new Error(j.data && j.data.two_factor ? 'This account needs two-step verification, which is not supported in this app yet.' : ((j.error && j.error.message) || j.message || 'Sign-in failed'));
        session = j.data; store.set('session', session); await start();
      } catch (er) { f.querySelector('[data-e]').textContent = er.message; btn.disabled = false; }
    };
  }
  function logout(silent) { if (session && !silent) fetch(API + '/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token }, body: JSON.stringify({ refresh_token: session.refresh_token }) }).catch(() => {}); session = null; META = null; store.del('session'); loginView(silent ? 'Session expired. Please sign in again.' : ''); }

  // ───────── screens
  const SCREENS = {};
  const go = (t, arg) => { tab = t; (SCREENS[t] || SCREENS.home)(arg); };

  SCREENS.home = () => {
    const staff = [['scan', '🔎', 'Scan / lookup', 'inventory'], ['receiving', '⬇️', 'Receiving', 'receiving'], ['dispatch', '⬆️', 'Dispatch & picking', 'dispatch'], ['stock', '📦', 'Stock', 'inventory'], ['pallets', '🧱', 'Pallets', 'pallets'], ['containers', '🚢', 'Containers', 'containers'], ['alerts', '🔔', 'Alerts', 'monitoring'], ['visitors', '🛂', 'Gate & visitors', 'security']];
    const cust = [['c-stock', '📦', 'My stock'], ['c-recv', '⬇️', 'Inbound'], ['c-orders', '🚚', 'Outbound'], ['c-bills', '🧾', 'Invoices'], ['c-cap', '🏭', 'Capacity'], ['c-req', '✉️', 'New request']];
    const tiles = (isCustomer() ? cust : staff.filter((t) => can(t[3]))).map(([k, i, l]) => `<button class="tile" data-go="${k}"><i>${i}</i>${esc(l)}</button>`).join('');
    const m = shell('Warehouse', `<p class="muted">Signed in as ${esc(session.user ? session.user.name : '')} · ${esc(META.role)}</p><div class="grid">${tiles || '<p class="muted">Your role has no warehouse permissions.</p>'}</div>`);
    m.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => go(b.dataset.go); });
  };

  // generic list helper
  async function listScreen(title, res, q, render, back) {
    const m = shell(title, '<p class="muted">Loading…</p>', back); let j;
    try { j = await api('GET', `/crud/${res}?per_page=50&${q || ''}`); } catch (e) { m.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    const rows = j.data.rows; m.innerHTML = rows.length ? rows.map(render).join('') : '<p class="muted">Nothing here yet.</p>'; return { m, rows };
  }

  // scan / lookup
  SCREENS.scan = () => {
    const m = shell('Scan / lookup', `<div class="card"><video data-v playsinline hidden></video><button class="btn sec block" data-cam>📷 Scan with camera</button><label>Or type / paste a code</label><input data-c placeholder="SKU, barcode, serial, pallet, container, location" autocapitalize="characters"><button class="btn block" data-go>Find</button></div><div data-o></div>`);
    const find = async (code) => { if (!code) return; const j = await act(() => api('GET', '/lookup?code=' + encodeURIComponent(code))); if (!j) return; const d = j.data; const out = m.querySelector('[data-o]');
      const parts = [];
      d.products.forEach((p) => parts.push(`<div class="card"><h3>${esc(p.sku)} · ${esc(p.name)}</h3><span class="muted">${esc(p.category || '')} · barcode ${esc(p.barcode || '—')}</span></div>`));
      d.stock.forEach((s) => parts.push(`<div class="card"><div class="row"><h3>${esc(s.sku)} @ ${esc(s.location_code || 'no location')}</h3>${pill(s.status)}</div><div class="muted">Qty ${s.quantity} (reserved ${s.reserved_qty}) · batch ${esc(s.batch_no || '—')} · expiry ${esc(s.expiry_date || '—')}</div>${can('inventory', 'w') ? `<button class="btn sec" data-adj="${s.id}">Adjust</button><button class="btn sec" data-mv="${s.id}" data-wh="${s.warehouse_id}">Move</button>` : ''}</div>`));
      d.pallets.forEach((p) => parts.push(`<div class="card"><div class="row"><h3>Pallet ${esc(p.pallet_code)}</h3>${pill(p.status)}</div><button class="btn sec" data-pal="${p.id}">Contents</button></div>`));
      d.containers.forEach((c) => parts.push(`<div class="card"><div class="row"><h3>Container ${esc(c.container_no)}</h3>${pill(c.status)}</div><button class="btn sec" data-con="${c.id}">Details</button></div>`));
      d.locations.forEach((l) => parts.push(`<div class="card"><h3>Location ${esc(l.code)}</h3><span class="muted">${esc(l.level)} · ${l.occupied}/${l.capacity} used</span></div>`));
      out.innerHTML = parts.join('') || '<p class="muted">No match for that code.</p>';
      out.querySelectorAll('[data-adj]').forEach((b) => { b.onclick = () => modalForm('Adjust stock', [['delta', 'Change (+/-)', 'number'], ['reason', 'Reason'], ['status', 'New status (optional)', 'select', META.stock_status]], async (x) => { await api('POST', `/inventory/${b.dataset.adj}/adjust`, x); toast('Stock adjusted'); find(code); }); });
      out.querySelectorAll('[data-mv]').forEach((b) => { b.onclick = () => modalForm('Move stock', [['to_location', 'To location', 'ref:wms_locations?warehouse_id=' + b.dataset.wh], ['quantity', 'Quantity', 'number']], async (x) => { await api('POST', `/inventory/${b.dataset.mv}/transfer`, x); toast('Stock moved'); find(code); }); });
      out.querySelectorAll('[data-pal]').forEach((b) => { b.onclick = () => palletView(+b.dataset.pal); }); out.querySelectorAll('[data-con]').forEach((b) => { b.onclick = () => containerView(+b.dataset.con); });
    };
    m.querySelector('[data-go]').onclick = () => find(m.querySelector('[data-c]').value.trim());
    m.querySelector('[data-c]').onkeydown = (e) => { if (e.key === 'Enter') m.querySelector('[data-go]').click(); };
    const cam = m.querySelector('[data-cam]'); const v = m.querySelector('[data-v]'); let stream;
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices) { cam.textContent = 'Camera scanning not supported on this device — type the code'; cam.disabled = true; }
    cam.onclick = async () => {
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); } catch (_) { return toast('Camera permission denied', true); }
      v.hidden = false; v.srcObject = stream; await v.play(); const det = new BarcodeDetector({ formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'ean_8', 'upc_a', 'data_matrix'] });
      const tick = async () => { if (!stream) return; try { const c = await det.detect(v); if (c.length) { stream.getTracks().forEach((t) => t.stop()); stream = null; v.hidden = true; m.querySelector('[data-c]').value = c[0].rawValue; return find(c[0].rawValue); } } catch (_) { /* keep trying */ } requestAnimationFrame(tick); }; tick();
    };
  };
  async function palletView(id) { const j = await act(() => api('GET', '/pallets/' + id)); if (!j) return; const p = j.data; const m = shell('Pallet ' + p.pallet_code, `<div class="card">${pill(p.status)}</div><div class="card"><h3>Contents</h3>${p.items.length ? p.items.map((i) => `<div class="row"><span>${esc(i.sku)} ${esc(i.name || '')}</span><b>${i.quantity}</b></div>`).join('') : '<span class="muted">Empty</span>'}</div>${can('pallets', 'w') ? '<button class="btn block" data-mv>Move pallet</button>' : ''}`, true); const b = m.querySelector('[data-mv]'); if (b) b.onclick = () => modalForm('Move pallet', [['location_id', 'Location', 'ref:wms_locations?warehouse_id=' + p.warehouse_id]], async (x) => { await api('POST', `/pallets/${id}/move`, x); toast('Pallet moved'); palletView(id); }); }
  async function containerView(id) {
    const j = await act(() => api('GET', '/containers/' + id)); if (!j) return; const c = j.data; const NEXT = { Expected: ['Arrived'], Arrived: ['In Yard'], 'In Yard': ['Loaded', 'Unloaded', 'Ready for Dispatch'], Loaded: ['Unloaded', 'Ready for Dispatch'], Unloaded: ['Loaded', 'Ready for Dispatch'], 'Ready for Dispatch': ['Dispatched'], Dispatched: ['Released'] };
    const m = shell('Container ' + c.container_no, `<div class="card">${pill(c.status)}<p class="muted">Accrued storage charges: <b>${money(c.accrued_charges)}</b> XAF · GPS: ${c.lat != null ? c.lat + ', ' + c.lng : 'no tracking data'}</p></div>${can('containers', 'w') ? (NEXT[c.status] || []).map((s) => `<button class="btn" data-s="${s}">→ ${s}</button>`).join('') + (c.status === 'Dispatched' ? '<button class="btn y" data-rel>Authorise release</button>' : '') : ''}<div class="card" style="margin-top:12px"><h3>History</h3>${c.moves.map((x) => `<div class="muted">${esc(x.created_at)} · ${esc(x.event)}</div>`).join('') || '<span class="muted">None</span>'}</div>`, true);
    m.querySelectorAll('[data-s]').forEach((b) => { b.onclick = async () => { const s = b.dataset.s; const need = s === 'In Yard' ? [['yard_location_id', 'Yard location', 'ref:wms_locations?warehouse_id=' + c.warehouse_id]] : (s === 'Arrived' && !c.warehouse_id ? [['warehouse_id', 'Warehouse', 'ref:warehouses']] : []); const post = async (x) => { await api('POST', `/containers/${id}/status`, { status: s, ...x }); toast('Updated'); containerView(id); }; if (need.length) modalForm('Move to ' + s, need, post); else act(() => post({})); }; });
    const r = m.querySelector('[data-rel]'); if (r) r.onclick = () => act(async () => { await api('POST', `/containers/${id}/authorise-release`); containerView(id); }, 'Release authorised');
  }
  SCREENS.pallets = () => listScreen('Pallets', 'wms_pallets', '', (p) => `<div class="card" data-id="${p.id}"><div class="row"><h3>${esc(p.pallet_code)}</h3>${pill(p.status)}</div><span class="muted">Batch ${esc(p.batch_no || '—')}</span></div>`, true).then((r) => r && r.m.querySelectorAll('[data-id]').forEach((c) => { c.onclick = () => palletView(+c.dataset.id); }));
  SCREENS.containers = () => listScreen('Containers', 'wms_containers', '', (c) => `<div class="card" data-id="${c.id}"><div class="row"><h3>${esc(c.container_no)}</h3>${pill(c.status)}</div><span class="muted">${esc(c.size)} · ${esc(c.shipping_line || '')}</span></div>`, true).then((r) => r && r.m.querySelectorAll('[data-id]').forEach((c) => { c.onclick = () => containerView(+c.dataset.id); }));
  SCREENS.stock = () => listScreen('Stock on hand', 'wms_stock', '', (s) => `<div class="card"><div class="row"><h3>Product #${s.product_id} · qty ${s.quantity}</h3>${pill(s.status)}</div><span class="muted">Batch ${esc(s.batch_no || '—')} · expiry ${esc(s.expiry_date || '—')} · reserved ${s.reserved_qty}</span></div>`, true);

  // receiving / dispatch workflows (mirror the server's stage machines)
  const STEP_FIELDS = { 'Vehicle Arrived': [['vehicle_no', 'Vehicle no.'], ['container_no', 'Container no.'], ['driver_name', 'Driver']], 'Gate Entry': [['gate', 'Gate']], 'Documents Verified': [['documents_ok', 'Documents verified?', 'check']], 'Quality Inspected': [['result', 'Result', 'select', ['Approved', 'Rejected']], ['notes', 'Notes']], 'Storage Allocated': [['override_reason', 'Override reason (only for manual locations)']], 'Quality Verified': [['qc_passed', 'QC passed?', 'check']], 'Vehicle Assigned': [['vehicle_no', 'Vehicle no.'], ['driver_name', 'Driver'], ['driver_phone', 'Driver phone']], 'Stock Checked': [['allow_partial', 'Allow partial dispatch?', 'check']] };
  const ITEM_FIELDS = { 'Quantity Verified': [['received_qty', 'Received', 'number'], ['damaged_qty', 'Damaged', 'number'], ['batch_no', 'Batch'], ['lot_no', 'Lot'], ['expiry_date', 'Expiry', 'date'], ['moisture_pct', 'Moisture %', 'number'], ['serial_no', 'Serials (comma)'], ['imei', 'IMEI (comma)']], Scanned: [['code', 'Scanned code']], 'Storage Allocated': [['location_id', 'Manual location ID (optional)', 'number']], Picked: [['picked_qty', 'Picked', 'number']], Packed: [['packed_qty', 'Packed', 'number']], Dispatched: [['dispatch_qty', 'Dispatch qty', 'number']] };
  function workflow(kind) {
    const rec = kind === 'receipts'; const g = rec ? 'receiving' : 'dispatch'; const stages = rec ? META.receipt_stages : META.dispatch_stages;
    SCREENS[rec ? 'receiving' : 'dispatch'] = async () => {
      const r = await listScreen(rec ? 'Receiving' : 'Dispatch', rec ? 'wms_receipts' : 'wms_dispatches', '', (x) => `<div class="card" data-id="${x.id}"><div class="row"><h3>${esc(x.ref_no)}</h3>${pill(x.status)}</div><div class="muted">${esc(rec ? x.supplier : x.customer_name || x.order_ref || '')} · ${esc(x.stage)}</div></div>`);
      if (r) r.m.querySelectorAll('[data-id]').forEach((c) => { c.onclick = () => detail(+c.dataset.id); });
    };
    async function detail(id) {
      const j = await act(() => api('GET', `/${kind}/${id}`)); if (!j) return; const d = j.data; const idx = stages.indexOf(d.stage); const nxt = d.next_stage;
      const itemRows = d.items.map((i) => `<div class="row"><span>${esc(i.sku)} ${esc(i.product_name || '')}</span><b>${rec ? `${i.received_qty}/${i.expected_qty}` : `${i.dispatch_qty || i.packed_qty || i.picked_qty || i.reserved_qty}/${i.requested_qty}`}</b></div>`).join('');
      const m = shell((rec ? 'Receipt ' : 'Dispatch ') + d.ref_no, `<div class="card">${pill(d.status)} ${d.grn_no ? 'GRN ' + esc(d.grn_no) : ''} ${d.gate_pass_no ? 'Gate pass ' + esc(d.gate_pass_no) : ''}<div class="steps">${stages.map((s, i) => `<span class="${i < idx || d.status === 'Completed' ? 'done' : i === idx ? 'cur' : ''}">${esc(s)}</span>`).join('')}</div></div><div class="card"><h3>Items</h3>${itemRows}</div><div data-act></div>`, true);
      const box = m.querySelector('[data-act]');
      if (!rec && d.status === 'Open' && idx >= 4) { box.insertAdjacentHTML('beforeend', '<button class="btn sec block" data-pick>View picking list</button>'); box.querySelector('[data-pick]').onclick = async () => { const p = await act(() => api('GET', `/dispatches/${id}/picking-list`)); if (p) { const mm = shell('Picking list', p.data.picks.map((x) => `<div class="card"><h3>${esc(x.location || '—')}</h3><div>${esc(x.sku)} ${esc(x.name || '')}</div><div class="muted">Qty ${x.quantity} · batch ${esc(x.batch_no || '—')} · exp ${esc(x.expiry_date || '—')}</div></div>`).join('') || '<p class="muted">Nothing to pick.</p>', true); mm.parentNode.querySelector('[data-back]').onclick = () => detail(id); } }; }
      if (nxt && can(g, 'w')) {
        const IF = ITEM_FIELDS[nxt]; const form = document.createElement('form'); form.className = 'card';
        form.innerHTML = `<h3>Next step: ${esc(nxt)}</h3>` + (STEP_FIELDS[nxt] || []).map(([n, l, t, o]) => `<label>${esc(l)}</label>${t === 'check' ? `<select name="${n}"><option value="">No</option><option value="1">Yes</option></select>` : t === 'select' ? `<select name="${n}">${o.map((x) => `<option>${x}</option>`).join('')}</select>` : `<input name="${n}">`}`).join('')
          + (IF ? d.items.map((it) => `<fieldset data-it="${it.id}" style="border:1px solid #d6deeb;border-radius:10px;margin-top:10px"><legend>${esc(it.sku)}</legend>${IF.map(([n, l, t]) => `<label>${esc(l)}</label><input name="${n}" type="${t || 'text'}" step="any" ${n.endsWith('_qty') ? `value="${esc(n === 'received_qty' ? it.expected_qty : n === 'picked_qty' ? it.reserved_qty : n === 'packed_qty' ? it.picked_qty : n === 'dispatch_qty' ? it.packed_qty : '')}"` : ''}>`).join('')}</fieldset>`).join('') : '')
          + (nxt === 'Scanned' ? '<label>Manual confirmation instead of scan?</label><select name="confirm_manual"><option value="">No</option><option value="1">Yes</option></select>' : '') + `<div class="err" data-e></div><button class="btn block">Complete: ${esc(nxt)}</button>`;
        form.onsubmit = async (e) => { e.preventDefault(); const b = { to: nxt }; new FormData(form).forEach((v, k) => { if (v !== '' && !form.querySelector(`[data-it] [name="${k}"]`)) b[k] = v; });
          if (IF) b.items = [...form.querySelectorAll('[data-it]')].map((f) => { const o = { id: +f.dataset.it }; f.querySelectorAll('input').forEach((i) => { if (i.value !== '') o[i.name] = i.value; }); return o; });
          try { await api('POST', `/${kind}/${id}/advance`, b); toast('Step completed'); detail(id); } catch (er) { form.querySelector('[data-e]').textContent = er.message; } };
        box.appendChild(form);
      }
      if (!rec && d.status === 'Open' && can('dispatch', 'w') && idx < stages.indexOf('Dispatched')) { box.insertAdjacentHTML('beforeend', '<button class="btn red block" data-cx>Cancel dispatch</button>'); box.querySelector('[data-cx]').onclick = () => { if (confirm('Cancel and release reserved stock?')) act(async () => { await api('POST', `/dispatches/${id}/cancel`, { reason: 'Cancelled from mobile' }); go('dispatch'); }, 'Dispatch cancelled'); }; }
    }
  }

  // alerts & security
  SCREENS.alerts = async () => {
    const r = await listScreen('Alerts', 'wms_alerts', 'status=Open', (a) => `<div class="card"><div class="row"><h3>${esc(lab(a.kind))}</h3>${pill(a.severity)}</div><div>${esc(a.message)}</div><div class="muted">${esc(a.created_at)}</div>${can('monitoring', 'w') ? `<button class="btn sec" data-ack="${a.id}">Acknowledge</button><button class="btn sec" data-inc="${a.id}">Create incident</button>` : ''}</div>`);
    if (!r) return; r.m.querySelectorAll('[data-ack]').forEach((b) => { b.onclick = () => act(async () => { await api('POST', `/alerts/${b.dataset.ack}/acknowledge`, {}); SCREENS.alerts(); }, 'Acknowledged'); }); r.m.querySelectorAll('[data-inc]').forEach((b) => { b.onclick = () => act(async () => { await api('POST', `/alerts/${b.dataset.inc}/incident`, {}); SCREENS.alerts(); }, 'Incident created'); });
  };
  SCREENS.visitors = async () => {
    const r = await listScreen('Gate & visitors', 'wms_visitors', '', (v) => `<div class="card"><div class="row"><h3>${esc(v.name)}</h3>${pill(v.status)}</div><span class="muted">${esc(v.company || '')} · host ${esc(v.host || '—')}</span>${can('security', 'w') ? `<br><button class="btn sec" data-v="${v.id}" data-a="${v.status === 'Checked In' ? 'check_out' : 'check_in'}">${v.status === 'Checked In' ? 'Check out' : 'Check in'}</button>` : ''}</div>`, true);
    if (r) r.m.querySelectorAll('[data-v]').forEach((b) => { b.onclick = () => act(async () => { await api('POST', `/visitors/${b.dataset.v}/${b.dataset.a}`); SCREENS.visitors(); }, 'Done'); });
  };

  // customer app (tenant-isolated on the server)
  const cList = (title, path, cols, back) => async () => { const m = shell(title, '<p class="muted">Loading…</p>', back); try { const j = await api('GET', path); const rows = Array.isArray(j.data) ? j.data : (j.data.rows || []); m.innerHTML = rows.length ? rows.map((r) => `<div class="card">${cols.map(([k, l], i) => i === 0 ? `<h3>${esc(r[k])}</h3>` : `<div class="row"><span class="muted">${esc(l)}</span><span>${/status|stage/.test(k) ? pill(r[k]) : esc(r[k] == null ? '—' : r[k])}</span></div>`).join('')}</div>`).join('') : '<p class="muted">Nothing here yet.</p>'; } catch (e) { m.innerHTML = `<p class="err">${esc(e.message)}</p>`; } };
  SCREENS['c-stock'] = cList('My stock', '/customer/inventory', [['sku', 'SKU'], ['name', 'Product'], ['quantity', 'Quantity'], ['status', 'Status'], ['expiry_date', 'Expiry']]);
  SCREENS['c-recv'] = cList('Inbound', '/customer/receipts', [['ref_no', 'Ref'], ['supplier', 'Supplier'], ['stage', 'Stage'], ['status', 'Status']], true);
  SCREENS['c-orders'] = cList('Outbound', '/customer/dispatches', [['ref_no', 'Ref'], ['stage', 'Stage'], ['delivery_status', 'Delivery']]);
  SCREENS['c-bills'] = cList('Invoices', '/customer/invoices', [['number', 'Invoice'], ['total', 'Total'], ['paid', 'Paid'], ['status', 'Status']]);
  SCREENS['c-cap'] = cList('Warehouse capacity', '/customer/capacity', [['name', 'Warehouse'], ['capacity', 'Capacity'], ['available_capacity', 'Available'], ['occupancy_pct', 'Occupancy %']], true);
  SCREENS['c-req'] = async () => { const m = shell('New request', '<form class="card"><label>Type</label><select name="kind"><option>Storage space</option><option>Pickup</option><option>Delivery</option><option>Other</option></select><label>Subject</label><input name="subject" required><label>Details</label><textarea name="details" rows="3"></textarea><div class="err" data-e></div><button class="btn block">Submit</button></form>', true); m.querySelector('form').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); try { await api('POST', '/customer/requests', b); toast('Request submitted'); go('home'); } catch (er) { m.querySelector('[data-e]').textContent = er.message; } }; };

  async function start() {
    if (!session || !session.access_token) return loginView();
    try { META = (await api('GET', '/meta')).data; } catch (e) { if (!session) return; return loginView(e.message); }
    if (!isCustomer()) { workflow('receipts'); workflow('dispatches'); } else { SCREENS.receiving = SCREENS['c-recv']; SCREENS.dispatch = SCREENS['c-orders']; SCREENS.scan = SCREENS.home; SCREENS.alerts = SCREENS.home; }
    go('home');
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/wms-app/sw.js', { scope: '/' }).catch(() => {});
  start();
})();
