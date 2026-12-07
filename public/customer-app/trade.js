'use strict';
/* Import/Export orders and business transport pages. Loaded after app.js (shares its helpers and PAGES registry). */
const stageBar = (stages, cur) => `<div class="tw"><div class="steps" style="min-width:${stages.length * 90}px">${stages.map((x, i) => `<span class="${stages.indexOf(cur) >= i ? 'on' : ''}" style="font-size:11px">${esc(x)}</span>`).join('')}</div></div>`;
const tlHtml = (ev) => `<ul class="tl">${ev.length ? ev.map((e) => `<li><b>${esc(e.stage)}</b> <span class="muted">${esc(String(e.at).replace('T', ' ').slice(0, 16))}${e.by_user ? ' · ' + esc(e.by_user) : ''}</span><br>${esc(e.note || '')}</li>`).join('') : '<li class="muted">No events yet.</li>'}</ul>`;
const rowsTbl = (head, rows) => `<div class="tw"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;

PAGES.trade = async (id, q) => {
  if (id) return tradeDetail(id);
  const cfg = (await api('GET', '/trade/config')).data; let page = 1; const st = { direction: q.get('direction') || '' };
  const draw = async () => {
    const r = (await api('GET', `/customer/trade/orders?page=${page}${st.direction ? '&direction=' + st.direction : ''}`)).data;
    $('#tl').innerHTML = r.items.length ? rowsTbl(['Order', 'Type', 'Category', 'Route', 'Value', 'Stage'], r.items.map((o) => `<tr><td><a href="#/trade/${o.id}">${esc(o.ref)}</a></td><td>${esc(o.direction)}</td><td>${esc(o.category_label)}</td><td>${esc(o.origin_country)} &rarr; ${esc(o.destination_country)}</td><td>${money(o.cargo_value, o.currency)}</td><td>${pill(o.stage)}</td></tr>`)) + pager(r.meta) : empty('No import or export orders yet.');
    bindPager($('#tl'), (p) => { page = p; draw(); });
  };
  $('#view').innerHTML = '<div class="card"><div class="bar"><select id="dirf"><option value="">All</option><option value="import">Imports</option><option value="export">Exports</option></select><button class="btn" id="nw">+ New order</button></div><div id="nf"></div><div id="tl"></div></div>';
  $('#dirf').value = st.direction; $('#dirf').onchange = () => { st.direction = $('#dirf').value; page = 1; draw(); };
  const BASE = [['origin_country', 'Origin country'], ['destination_country', 'Destination country'], ['counterparty', 'Supplier / consignee'], ['hs_code', 'HS code'], ['quantity', 'Quantity', 'number'], ['weight_kg', 'Weight (kg)', 'number'], ['volume_cbm', 'Volume (CBM)', 'number'], ['cargo_value', 'Cargo value', 'number'], ['currency', 'Currency'], ['expected_date', 'Expected arrival / shipping date', 'date']];
  $('#nw').onclick = () => {
    $('#nf').innerHTML = `<form id="tf" class="card" style="background:var(--tint)" novalidate><div class="grid g3">${SEL('direction', 'Order type', [['import', 'Import'], ['export', 'Export']], st.direction || 'import')}${SEL('category', 'Business / cargo category', cfg.categories.map((c) => [c.id, c.label]), 'general')}${SEL('transport_method', 'Transportation', [['sea', 'Sea']])}</div><div class="grid g3" id="tfx"></div><div class="grid g3" id="tfy"></div><div id="te"></div><div class="bar"><button class="btn">Submit order</button><button type="button" class="btn ghost" id="tc">Cancel</button></div></form>`;
    const f = $('#tf');
    const sync = () => {
      const cat = cfg.categories.find((c) => c.id === f.elements.category.value); const dir = f.elements.direction.value; const m = f.elements.transport_method; const cur = m.value;
      m.innerHTML = cat.methods.map((x) => `<option value="${x.id}"${x.id === cur ? ' selected' : ''}>${esc(x.label)}</option>`).join(''); const me = m.value;
      $('#tfx').innerHTML = BASE.map(([n, l, t]) => INP(n, l + (n === 'hs_code' && cat.hs_required ? ' *' : ''), t || 'text')).join('') + (['sea', 'air'].includes(me) ? INP('port_loading', me === 'sea' ? 'Port of loading' : 'Origin airport') + INP('port_discharge', me === 'sea' ? 'Port of discharge' : 'Destination airport') : '') + (me === 'sea' ? SEL('load_type', 'Load type', [['FCL', 'FCL'], ['LCL', 'LCL']]) : '') + INP(dir === 'import' ? 'destination_address' : 'pickup_address', dir === 'import' ? 'Destination address' : 'Pickup address') + INP('special_handling', 'Special handling');
      $('#tfy').innerHTML = cat.fields.map((x) => INP(x.n, x.l + (x.req ? ' *' : ''))).join('');
    };
    ['direction', 'category', 'transport_method'].forEach((n) => { f.elements[n].onchange = sync; }); sync(); $('#tc').onclick = () => { $('#nf').innerHTML = ''; };
    f.onsubmit = async (ev) => { ev.preventDefault(); try { const r = (await api('POST', '/customer/trade/orders', form(f))).data; toast(`Order ${r.ref} submitted.`); location.hash = `#/trade/${r.id}`; } catch (e) { $('#te').innerHTML = errBox(e); } };
  };
  if (q.get('direction')) $('#nw').click();
  await draw();
};
async function tradeDetail(id) {
  const o = (await api('GET', `/customer/trade/orders/${id}`)).data; const t = (await api('GET', `/customer/trade/orders/${id}/tracking`)).data; const cfg = (await api('GET', '/trade/config')).data; const live = !['Rejected', 'Completed'].includes(o.stage);
  $('#view').innerHTML = `<a href="#/trade">&larr; Back</a><div class="card"><h3>${esc(o.ref)} ${pill(o.stage)}</h3>${stageBar(o.stages, o.stage)}<div class="grid g3"><div><label>Category</label>${esc(o.category_label)}</div><div><label>Transport</label>${esc(o.transport_method)}</div><div><label>Route</label>${esc(o.origin_country)} &rarr; ${esc(o.destination_country)}</div><div><label>Value</label>${money(o.cargo_value, o.currency)}</div><div><label>Container</label>${esc(o.container ? `${o.container.number} (${o.container.size || ''}${o.container.type})` : '-')}</div><div><label>Current location</label>${esc(t.current_location || 'Not recorded')}</div><div><label>Shipment</label>${esc(t.shipment_ref || 'After approval')}</div><div><label>Customs</label>${esc(t.customs.map((c) => `${c.kind}: ${c.status}`).join(', ') || 'n/a')}</div></div>${o.rejected_reason ? `<p class="err">Rejected: ${esc(o.rejected_reason)}</p>` : ''}</div>
  <div class="card"><h3>Documents</h3>${rowsTbl(['Required', 'Status'], o.required_documents.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.approved ? pill('Approved') : r.uploaded ? '<span class="pill p-blue">Submitted</span>' : '<span class="pill p-amber">Missing</span>'}</td></tr>`))}
  ${o.documents.map((d) => `<p><a href="#" data-dl="${d.id}">${esc(d.original_name)}</a> ${pill(d.status)} <span class="muted">${esc(d.reviewer_note || '')}</span></p>`).join('')}
  ${live ? `<form id="uf" class="bar"><select name="doc_type">${Object.entries(cfg.documents).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select><input type="file" name="file" accept=".pdf,.png,.jpg" required style="max-width:240px"><button class="btn sm">Upload</button></form>` : ''}</div>
  <div class="card"><h3>Quotations</h3>${o.quotations.length ? o.quotations.map((x) => `<div class="card" style="background:var(--tint)"><b>${esc(x.number)}</b> ${pill(x.status)} &mdash; <b>${money(x.amount, x.currency)}</b> <span class="muted">valid until ${dt(x.valid_until)}</span>${x.status === 'Approved' ? `<div class="bar"><button class="btn sm" data-q="accept" data-id="${x.id}">Accept</button><button class="btn danger sm" data-q="decline" data-id="${x.id}">Reject</button><button class="btn ghost sm" data-q="revision" data-id="${x.id}">Request modification</button></div>` : ''}</div>`).join('') : empty('No quotation yet.')}</div>
  <div class="card"><h3>Tracking timeline</h3>${tlHtml(t.timeline)}</div>`;
  document.querySelectorAll('[data-dl]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); download(`/customer/freight/files/${a.dataset.dl}`, a.textContent); }; });
  document.querySelectorAll('[data-q]').forEach((bt) => { bt.onclick = async () => {
    const k = bt.dataset.q; let body = {};
    if (k === 'revision') { const n = await askBox('Request modification', 'What should change?'); if (!n) return; body = { note: n }; } else if (!(await confirmBox(k === 'accept' ? 'Accept this quotation?' : 'Reject this quotation?'))) return;
    try { await api('POST', `/quotes/${bt.dataset.id}/${k}`, body); toast('Done.'); tradeDetail(id); } catch (e) { toast(e.message, true); } }; });
  if ($('#uf')) $('#uf').onsubmit = async (ev) => { ev.preventDefault(); try { await api('POST', `/customer/trade/orders/${id}/documents`, new FormData(ev.target)); toast('Uploaded for review.'); tradeDetail(id); } catch (e) { toast(`${e.message} ${Object.values(e.fields || {}).join(' ')}`, true); } };
}

PAGES.transport = async (id) => {
  if (id) return transportDetail(id);
  const cfg = (await api('GET', '/business/config')).data; const prof = (await api('GET', '/customer/business/profile')).data; let page = 1;
  const allowed = prof ? cfg.allowed[prof.category] : []; const cats = cfg.categories.filter((c) => allowed.includes(c.id));
  const draw = async () => {
    const r = (await api('GET', `/customer/transport/orders?page=${page}`)).data;
    $('#ol').innerHTML = r.items.length ? rowsTbl(['Order', 'Category', 'Route', 'Delivered', 'Payment', 'Stage'], r.items.map((o) => `<tr><td><a href="#/transport/${o.id}">${esc(o.ref)}</a></td><td>${esc(o.category_label)}</td><td>${esc(o.pickup)} &rarr; ${esc(o.dropoff)}</td><td>${o.quantity == null ? '-' : `${o.delivered_qty}/${o.quantity} ${esc(o.unit)}`}</td><td>${esc(o.pay_status)}</td><td>${pill(o.stage)}</td></tr>`)) + pager(r.meta) : empty('No transportation orders yet.');
    bindPager($('#ol'), (p) => { page = p; draw(); });
  };
  $('#view').innerHTML = `<div class="grid g2"><div class="card"><h3>Business profile</h3><form id="bp">${SEL('category', 'Business type', Object.entries(cfg.business_types), prof ? prof.category : 'individual')}${INP('business_name', 'Business name')}${INP('reg_no', 'Registration number')}${INP('tax_id', 'Tax ID')}${INP('city', 'City')}${INP('contact_person', 'Contact person')}${SEL('payment_terms', 'Payment terms', ['Prepaid', 'Net 7', 'Net 15', 'Net 30'].map((x) => [x, x]), prof ? prof.payment_terms : 'Prepaid')}<div id="be"></div><button class="btn">Save profile</button></form></div>
  <div class="card"><h3>New transportation order</h3>${cats.length ? `<form id="of" novalidate>${SEL('category', 'Service', cats.map((c) => [c.id, c.label]))}<div id="ofx"></div><div id="oe"></div><button class="btn">Submit order</button></form>` : empty('Save your business profile to unlock the services available to your business type.')}</div></div><div class="card"><h3>My orders</h3><div id="ol"></div></div>`;
  if (prof) { const e = $('#bp').elements; e.business_name.value = prof.business_name; e.reg_no.value = prof.reg_no || ''; e.tax_id.value = prof.tax_id || ''; e.city.value = prof.city || ''; e.contact_person.value = prof.contact_person || ''; }
  $('#bp').onsubmit = async (ev) => { ev.preventDefault(); try { await api('PUT', '/customer/business/profile', form(ev.target)); toast('Profile saved.'); PAGES.transport(); } catch (e) { $('#be').innerHTML = errBox(e); } };
  if ($('#of')) {
    const f = $('#of');
    const sync = () => { const c = cats.find((x) => x.id === f.elements.category.value); $('#ofx').innerHTML = c.fields.map((x) => (x.t === 'select' ? SEL(x.n, x.l, x.opts.map((o) => [o, o])) : INP(x.n, x.l + (x.req ? ' *' : ''), x.t === 'number' ? 'number' : 'text'))).join('') + (c.international ? SEL('direction', 'Direction', [['export', 'Export'], ['import', 'Import']]) + INP('counterparty', 'Supplier / consignee') + INP('cargo_value', 'Cargo value', 'number') + INP('currency', 'Currency') + INP('hs_code', 'HS code') + INP('port_loading', 'Port / airport of loading') + INP('port_discharge', 'Port / airport of discharge') : '') + INP('pickup', 'Loading / pickup location') + INP('dropoff', 'Delivery / site location') + INP('quantity', 'Quantity', 'number') + INP('unit', 'Unit') + INP('scheduled_date', 'Required date', 'date') + INP('instructions', 'Special instructions'); };
    f.elements.category.onchange = sync; sync();
    f.onsubmit = async (ev) => { ev.preventDefault(); try { const r = (await api('POST', '/customer/transport/orders', form(f))).data; toast(`Order ${r.ref} submitted.`); location.hash = `#/transport/${r.id}`; } catch (e) { $('#oe').innerHTML = errBox(e); } };
  }
  await draw();
};
async function transportDetail(id) {
  const o = (await api('GET', `/customer/transport/orders/${id}`)).data; const tl = (await api('GET', `/customer/transport/orders/${id}/timeline`)).data;
  $('#view').innerHTML = `<a href="#/transport">&larr; Back</a><div class="card"><h3>${esc(o.ref)} ${pill(o.stage)}</h3>${stageBar(o.stages, o.stage)}<div class="grid g3"><div><label>Service</label>${esc(o.category_label)}</div><div><label>Route</label>${esc(o.pickup)} &rarr; ${esc(o.dropoff)}</div><div><label>Date</label>${dt(o.scheduled_date)}</div><div><label>Quantity</label>${o.quantity == null ? '-' : `${o.delivered_qty} of ${o.quantity} ${esc(o.unit)} delivered (${o.remaining_qty} remaining)`}</div><div><label>Vehicle / driver</label>${esc(o.vehicle ? o.vehicle.plate : '-')} / ${esc(o.driver ? o.driver.name : '-')}</div><div><label>Charges</label>${money(o.amount, o.currency)} &middot; paid ${money(o.paid_amount, o.currency)} (${esc(o.pay_status)})</div></div>${o.trade_order ? `<p>Linked import/export order: <a href="#/trade/${o.trade_order.id}">${esc(o.trade_order.ref)}</a> (${esc(o.trade_order.stage)})</p>` : ''}${o.rejected_reason ? `<p class="err">Rejected: ${esc(o.rejected_reason)}</p>` : ''}<div class="bar"><button class="btn ghost sm" id="rp">Repeat this order</button></div></div>
  <div class="grid g2"><div class="card"><h3>Trips &amp; deliveries</h3>${o.trips.length ? rowsTbl(['#', 'Vehicle', 'Loaded', 'Delivered', 'Status'], o.trips.map((t) => `<tr><td>${t.id}</td><td>${esc(t.vehicle)}</td><td>${t.qty_loaded}</td><td>${t.qty_delivered}</td><td>${pill(t.status)}</td></tr>`)) : empty('No trips yet.')}</div>
  <div class="card"><h3>Payments &amp; receipts</h3>${o.receipts.length ? rowsTbl(['Receipt', 'Amount', 'Method', ''], o.receipts.map((r) => `<tr><td>${esc(r.receipt_no)}</td><td>${money(r.amount, o.currency)}</td><td>${esc(r.method)}</td><td><button class="btn ghost sm" data-rc="${esc(r.receipt_no)}">View</button></td></tr>`)) : empty('No payments recorded yet.')}</div></div>
  <div class="card"><h3>History</h3>${tlHtml(tl.events)}</div>`;
  $('#rp').onclick = async () => { const d = await askBox('Repeat order', 'New required date (YYYY-MM-DD)'); if (!d) return; try { const r = (await api('POST', `/customer/transport/orders/${id}/repeat`, { scheduled_date: d })).data; toast(`Created ${r.ref}`); location.hash = `#/transport/${r.id}`; } catch (e) { toast(`${e.message} ${Object.values(e.fields || {}).join(' ')}`, true); } };
  document.querySelectorAll('[data-rc]').forEach((b) => { b.onclick = async () => {
    const r = (await api('GET', `/customer/transport/orders/${id}/receipts/${b.dataset.rc}`)).data; const m = $('#modal'); m.hidden = false;
    m.innerHTML = `<div class="card"><h3>Receipt ${esc(r.receipt_no)}</h3><p>Order ${esc(r.order_ref)}<br>Customer: ${esc(r.customer)}<br>Amount received: <b>${money(r.amount, r.currency)}</b> (${esc(r.method)})<br>Received ${esc(String(r.received_at).slice(0, 16))} by ${esc(r.received_by || '-')}<br>Total charges ${money(r.total_charges, r.currency)} &middot; paid ${money(r.total_paid, r.currency)} &middot; remaining ${money(r.remaining, r.currency)}</p><div class="bar"><button class="btn" onclick="window.print()">Print</button><button class="btn ghost" id="mc">Close</button></div></div>`; $('#mc').onclick = () => { m.hidden = true; }; }; });
}
route();
