/* Price & Send form for one customer booking quote request.
 * Calculation: QuoteMath (public/shared/quote-math.js) = the same code the server runs; the server result at Preview / Finalize is authoritative. */
(function () {
  'use strict';
  var root = document.getElementById('qf-root'); if (!root) return;
  var ID = root.dataset.id; var TOKEN = root.dataset.token; var CAN_QUOTE = root.dataset.quote === '1'; var CAN_SEND = root.dataset.send === '1';
  var API = '/admin/pricing-api/quote-requests/' + ID; var QM = window.QuoteMath;
  var st = document.createElement('style'); st.textContent = 'html,body{overflow-x:clip}.qf-actions{position:sticky;bottom:0;z-index:30;display:flex;gap:8px;flex-wrap:wrap;margin:16px -18px -18px;padding:12px 18px;background:#fff;border-top:1px solid #dbe5f3;border-radius:0 0 16px 16px;box-shadow:0 -6px 14px rgba(18,59,120,.08)}.qf-top{display:flex;gap:8px;flex-wrap:wrap;align-items:center}'; document.head.appendChild(st);
  var ctx = null; var f = null; var serverErrors = {}; var busy = false; var pv = null;
  var $msg = document.getElementById('qf-msg'); var $sub = document.getElementById('qf-sub');
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var date = function (v) { return v ? new Date(v).toLocaleString('en-GB') : '—'; };
  function say(kind, text) { $msg.innerHTML = text ? '<div class="qf-msg ' + kind + '">' + esc(text) + '</div>' : ''; if (text) window.scrollTo({ top: 0, behavior: 'smooth' }); }
  async function call(method, path, body) {
    var res = await fetch(API + path, { method: method, headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': TOKEN, Accept: 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    var raw = await res.text(); var j = null; try { j = JSON.parse(raw); } catch (e) { j = null; }
    if (!j) throw { message: res.status === 419 ? 'Session expired - refresh the page and try again.' : res.status === 401 ? 'Please sign in again.' : 'Server error (' + res.status + ').', errors: {} };
    if (!res.ok || j.success === false) throw { message: j.message || 'Failed.', errors: j.errors || {}, code: j.code, status: res.status };
    return j.data;
  }
  var readOnly = function () { return !CAN_QUOTE || !ctx || ctx.pricing_status === 'ACCEPTED' || (ctx.pricing_status !== 'PENDING_PRICING' && ctx.pricing_status !== 'DRAFT' && ctx.pricing_status !== 'REVISION_DRAFT'); };
  var sym = function () { return QM.symbol(f.currency); };

  function payload() { return { currency: f.currency, components: f.components, taxes: f.taxes, rounding: f.rounding, discount: f.discount, validity_days: f.validity_days, terms: f.terms, note: f.note }; }
  function liveCalc() { return QM.calc({ currency: f.currency, components: f.components.map(function (c) { var d = ctx.components_catalogue.filter(function (x) { return x.code === c.code; })[0]; return Object.assign({}, c, { required_positive: d && d.positive }); }), taxes: f.taxes, rounding: f.rounding, discount: f.discount }); }
  var discLabel = function (calc) { return calc.discount_label || 'Discount'; };
  var err = function (key) { var e = serverErrors[key]; return e ? '<div class="qf-err">' + esc([].concat(e).join(' ')) + '</div>' : ''; };
  var bad = function (key) { return serverErrors[key] ? ' bad' : ''; };

  /** Right-hand totals panel. Rebuilt on every keystroke WITHOUT re-rendering the form, so the input being typed in keeps focus. */
  function calcHtml() {
    var cur = f.currency; var calc = liveCalc();
    var rows = calc.lines.map(function (l) { return '<tr><td>' + esc(l.label || l.code) + '</td><td class="r">' + QM.fmt(l.amount_minor, cur) + '</td></tr>'; }).join('') || '<tr><td colspan="2" class="muted">No applicable charges yet.</td></tr>';
    var taxes = calc.taxes.map(function (t) { return '<tr><td>' + esc(t.label) + ' (' + t.rate + '%)</td><td class="r">' + QM.fmt(t.amount_minor, cur) + '</td></tr>'; }).join('');
    var pending = f.components.filter(function (c) { return c.applicable !== true && c.applicable !== false; }).length;
    return '<div class="card qf-sum" style="position:sticky;top:12px"><div class="card-h"><h3>Calculation</h3><span class="muted">' + esc(cur) + '</span></div><div class="card-b"><table class="qf-t qf-tot"><tbody>' + rows +
      '<tr><td>Subtotal</td><td class="r">' + QM.fmt(calc.subtotal_minor, cur) + '</td></tr>' + taxes + '<tr><td>Tax total</td><td class="r">' + QM.fmt(calc.tax_minor, cur) + '</td></tr>' +
      (calc.discount_minor > 0 ? '<tr><td>Total before discount</td><td class="r">' + QM.fmt(calc.gross_total_minor, cur) + '</td></tr><tr class="qf-disc"><td>' + esc(discLabel(calc)) + '</td><td class="r">-' + QM.fmt(calc.discount_minor, cur) + '</td></tr>' : '') + '<tr><td>Rounding adjustment</td><td class="r">' + QM.fmt(calc.rounding_minor, cur) + '</td></tr><tr class="g"><td>Grand total</td><td class="r">' + esc(sym()) + ' ' + QM.fmt(calc.total_minor, cur) + '</td></tr></tbody></table>' +
      '<p class="muted" style="font-size:12px;margin-top:10px">' + (pending ? pending + ' component(s) still need a decision. ' : '') + 'The total is calculated automatically and re-checked on the server; it cannot be typed in.</p></div></div>';
  }
  function refreshTotals() { var el = document.getElementById('qf-calc'); if (el) el.innerHTML = calcHtml(); }

  function render() {
    var ro = readOnly(); var r = ctx.request; var b = ctx.booking || {}; var calc = liveCalc(); var cur = f.currency;
    $sub.textContent = (b.number || r.request_ref) + ' · ' + (r.customer && r.customer.name || '') + ' · ' + (r.route || '');
    var optional = ctx.components_catalogue.filter(function (d) { return !d.relevant && !f.components.some(function (c) { return c.code === d.code; }); });
    var rows = f.components.map(function (c, i) {
      var yes = c.applicable === true, no = c.applicable === false; var key = 'components.' + c.code; var dis = ro ? ' disabled' : '';
      var def = ctx.components_catalogue.filter(function (d) { return d.code === c.code; })[0]; var req = def && def.required;
      return '<tr data-i="' + i + '"><td>' + (c.custom ? '<input data-k="label" value="' + esc(c.label) + '" placeholder="Charge name" class="' + bad(key) + '"' + dis + '>' : '<b>' + esc(c.label) + '</b>' + (c.optional ? ' <small class="muted">(optional)</small>' : '')) +
        '<br>' + (c.custom && /discount/i.test(c.label || '') ? '<div class="muted" style="font-size:12px;color:#146c3a">Applied as a discount: subtracted from the total price.</div>' : '') + (!c.custom && ctx.estimate && ctx.estimate.amounts[c.code] ? '<small style="color:#7a5a00">Customer estimate: ' + esc(ctx.estimate.amounts[c.code]) + ' ' + esc(ctx.estimate.currency) + '</small><br>' : '') + (c.custom ? '<input data-k="description" value="' + esc(c.description || '') + '" placeholder="Description (optional)" style="margin-top:4px;width:95%"' + dis + '>' : '<small class="muted">' + esc(c.description || '') + '</small>') + err(key) + '</td>' +
        '<td><div class="qf-seg"><label><input type="radio" name="ap' + i + '" value="yes"' + (yes ? ' checked' : '') + (ro || req ? ' disabled' : '') + '><span>Applicable</span></label><label><input type="radio" name="ap' + i + '" value="no"' + (no ? ' checked' : '') + (ro || req ? ' disabled' : '') + '><span>Not applicable</span></label></div></td>' +
        '<td style="text-align:right">' + (no ? '<span class="muted">—</span>' : '<input class="amt' + bad(key) + '" data-k="amount" inputmode="decimal" value="' + esc(c.amount) + '" placeholder="0' + (QM.decimals(cur) ? '.00' : '') + '"' + (yes || ro ? '' : ' disabled') + dis + '>') + '</td>' +
        '<td style="text-align:center"><input type="checkbox" data-k="taxable"' + (c.taxable !== false ? ' checked' : '') + (yes && !ro ? '' : ' disabled') + ' title="Include in taxable amount"></td>' +
        '<td>' + ((c.custom || c.optional) && !ro ? '<button type="button" class="btn" data-rm="' + i + '" title="Remove">✕</button>' : '') + '</td></tr>';
    }).join('');
    var taxRows = f.taxes.map(function (t, i) {
      var key = 'taxes.' + t.code; var dis = ro ? ' disabled' : '';
      return '<tr data-t="' + i + '"><td><input data-tk="label" value="' + esc(t.label) + '" style="width:130px"' + dis + '></td><td><input data-tk="code" value="' + esc(t.code) + '" style="width:70px"' + dis + '></td><td><input data-tk="rate" inputmode="decimal" value="' + esc(t.rate == null ? '' : t.rate) + '" style="width:80px" class="' + bad(key) + '"' + dis + '> %' + (t.suggested ? ' <small class="muted">suggested - confirm</small>' : '') + err(key) + '</td><td>' + (ro ? '' : '<button type="button" class="btn" data-rt="' + i + '">✕</button>') + '</td></tr>';
    }).join('');
    var totalsRows = calc.lines.map(function (l) { return '<tr><td>' + esc(l.label) + '</td><td class="r">' + QM.fmt(l.amount_minor, cur) + '</td></tr>'; }).join('') || '<tr><td colspan="2" class="muted">No applicable charges yet.</td></tr>';
    var taxTot = calc.taxes.map(function (t) { return '<tr><td>' + esc(t.label) + ' (' + t.rate + '%)</td><td class="r">' + QM.fmt(t.amount_minor, cur) + '</td></tr>'; }).join('');
    var pendingCount = f.components.filter(function (c) { return c.applicable !== true && c.applicable !== false; }).length;
    var done = f.components.length - pendingCount;
    var progress = f.components.length ? Math.round(100 * done / f.components.length) : 0;
    var sentView = ctx.current ? sentHtml(ctx.current) : '';
    root.innerHTML =
      '<div class="qf-grid"><div>' +
      '<div class="card" style="margin-bottom:14px"><div class="card-h"><h3>Booking ' + esc(b.number || r.request_ref) + '</h3><span class="pill ' + (r.pricing_status === 'ACCEPTED' ? 'green' : 'amber') + '">' + esc(ctx.pricing_status.replace(/_/g, ' ')) + '</span></div><div class="card-b qf-sum"><dl>' +
      '<dt>Customer</dt><dd>' + esc(r.customer.name) + (r.customer.phone ? ' · ' + esc(r.customer.phone) : '') + '</dd><dt>Service</dt><dd>' + esc(b.service || r.service) + ' (' + esc(b.scope || '') + ' · ' + esc(b.mode || '') + ')</dd>' +
      '<dt>Route</dt><dd>' + esc(b.origin || '') + ' → ' + esc(b.destination || '') + '</dd><dt>Pickup date</dt><dd>' + esc(b.pickup_date || '—') + '</dd>' +
      '<dt>Cargo</dt><dd>' + esc(b.cargo_description || '—') + (b.weight_kg ? ' · ' + esc(b.weight_kg) + ' kg' : '') + '</dd><dt>Request ref</dt><dd>' + esc(r.request_ref) + '</dd>' +
      (r.official_number ? '<dt>Quotation no.</dt><dd>' + esc(r.official_number) + ' (rev ' + r.current_revision + ')</dd>' : '') + (r.response_reason ? '<dt>Customer reason</dt><dd>' + esc(r.response_reason) + '</dd>' : '') + '</dl></div></div>' +
      custMsgs(ctx) +
      (ctx.pricing_status === 'ACCEPTED' ? '<div class="qf-msg ok">The customer accepted this quotation. It can no longer be changed here.</div>' : '') +
      (!ro ? '' : (CAN_QUOTE && ctx.pricing_status !== 'ACCEPTED' ? '<div class="qf-msg warn qf-revise-bar"><span>This quotation was already sent. Revising creates revision ' + ctx.next_revision + ' and keeps the sent one unchanged.</span><button class="btn primary" id="qf-revise" type="button">Revise Quotation</button></div>' : '')) +
      (ctx.estimate ? '<div class="qf-msg warn">The customer saw an <b>estimate</b> of ' + esc(ctx.estimate.currency) + ' ' + esc(ctx.estimate.total || '') + ' (' + esc(ctx.estimate.reference) + '). It is shown next to each charge for reference only; decide every component yourself.</div>' : '') +
      '<div class="card" id="qf-form"><div class="card-h"><h3>Pricing components</h3><span class="muted">' + done + ' of ' + f.components.length + ' decided</span></div><div class="card-b">' + topBar(ro) +
      '<div style="height:6px;background:#e5ecf6;border-radius:3px;margin-bottom:12px"><div style="height:6px;width:' + progress + '%;background:#1765C0;border-radius:3px"></div></div>' +
      '<div class="qf-f" style="margin:0 0 12px"><label>Currency<select id="qf-cur"' + (ro || ctx.currency_rule.allowed.length < 2 ? ' disabled' : '') + ' class="' + bad('currency') + '">' + ctx.currency_rule.allowed.map(function (c) { return '<option value="' + c + '"' + (c === cur ? ' selected' : '') + '>' + c + ' (' + QM.symbol(c) + ')</option>'; }).join('') + '</select>' + err('currency') + '<small class="muted" style="font-weight:400">' + (ctx.currency_rule.scope === 'domestic' ? 'Domestic bookings use the country currency' + (ctx.currency_rule.country ? ' (' + esc(ctx.currency_rule.country) + ')' : '') : 'International bookings: USD, EUR or CNY') + '</small></label></div>' +
      '<table class="qf-t"><thead><tr><th>Charge</th><th>Decision</th><th style="text-align:right">Amount (' + esc(sym()) + ')</th><th>Taxable</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
      (ro ? '' : '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn" type="button" id="qf-addc">+ Add other charge</button><small class="muted" style="align-self:center">A charge named "Discount" is subtracted from the total price.</small>' + (optional.length ? '<select id="qf-addo"><option value="">+ Add optional component…</option>' + optional.map(function (d) { return '<option value="' + d.code + '">' + esc(d.label) + '</option>'; }).join('') + '</select>' : '') + '</div>') +
      '<h4 style="margin:18px 0 6px;color:#123B78">Discount on total price</h4><div class="qf-f" style="margin:0 0 6px;align-items:end"><label>Discount type<select id="qf-dt"' + (ro ? ' disabled' : '') + '><option value="percent"' + (f.discount.type !== 'amount' ? ' selected' : '') + '>Percentage (%)</option><option value="amount"' + (f.discount.type === 'amount' ? ' selected' : '') + '>Fixed amount (' + esc(sym()) + ')</option></select></label>' +
      '<label>' + (f.discount.type === 'amount' ? 'Discount amount (' + esc(sym()) + ')' : 'Discount (%)') + '<input id="qf-dv" inputmode="decimal" value="' + esc(f.discount.value) + '" placeholder="0" class="' + bad('discount') + '"' + (ro ? ' disabled' : '') + '>' + err('discount') + '</label></div><small class="muted">Optional. Taken off the total price (charges + tax); the customer sees the discount line and the total after discount.</small>' +
      '<h4 style="margin:18px 0 6px;color:#123B78">Tax</h4>' + err('taxes') + '<table class="qf-t"><thead><tr><th>Tax name</th><th>Code</th><th>Rate</th><th></th></tr></thead><tbody>' + taxRows + '</tbody></table>' + (ro ? '' : '<button class="btn" type="button" id="qf-addt" style="margin-top:8px">+ Add tax line</button>') +
      '<div class="qf-f"><label>Rounding<select id="qf-rnd"' + (ro ? ' disabled' : '') + '><option value="none"' + (f.rounding === 'none' ? ' selected' : '') + '>None (exact)</option><option value="unit"' + (f.rounding === 'unit' ? ' selected' : '') + '>Round grand total to nearest whole unit</option></select></label>' +
      '<label>Quotation validity (days)<input id="qf-val" type="number" min="1" max="90" value="' + esc(f.validity_days) + '" class="' + bad('validity_days') + '"' + (ro ? ' disabled' : '') + '>' + err('validity_days') + '</label>' +
      '<label class="full">Internal note (not shown to the customer)<input id="qf-note" maxlength="255" value="' + esc(f.note) + '"' + (ro ? ' disabled' : '') + '></label>' +
      '<label class="full">Terms &amp; conditions<textarea id="qf-terms" rows="3"' + (ro ? ' disabled' : '') + '>' + esc(f.terms) + '</textarea></label></div>' +
      err('booking') + err('total') +
      (ro ? '' : '<div class="qf-actions"><button class="btn" type="button" id="qf-draft"' + (busy ? ' disabled' : '') + '>Save Pricing as Draft</button><button class="btn" type="button" id="qf-prev"' + (busy ? ' disabled' : '') + '>Preview Quotation</button>' + (CAN_SEND ? '<button class="btn primary" type="button" id="qf-send"' + (busy ? ' disabled' : '') + '>Approve &amp; Send Quotation</button>' : '<span class="muted">You do not have permission to send quotations.</span>') + (ctx.draft ? '<button class="btn" type="button" id="qf-disc" style="margin-left:auto">Discard draft</button>' : '') + '</div>') +
      '</div></div>' +
      '<div id="preview" class="card qf-pv" style="margin-top:14px"' + (pv ? '' : ' hidden') + '><div class="card-h"><h3>Quotation preview</h3></div><div class="card-b" id="qf-pvb">' + (pv ? previewHtml(pv) : '') + '</div></div>' +
      '<div id="sent">' + sentView + '</div>' +
      histHtml() +
      '</div><div id="qf-calc">' + calcHtml() + '</div></div>';
    bind();
  }
  function topBar(ro) {
    if (ro) return '';
    var d = busy ? ' disabled' : '';
    return '<div class="qf-top" style="margin-bottom:12px"><button class="btn" type="button" data-act="draft"' + d + '>Save Pricing as Draft</button><button class="btn" type="button" data-act="prev"' + d + '>Preview</button>' + (CAN_SEND ? '<button class="btn primary" type="button" data-act="send"' + d + '>Approve &amp; Send Quotation</button>' : '') + '</div>';
  }
  function sentHtml(c) {
    return '<div class="card qf-pv" style="margin-top:14px"><div class="card-h"><h3>Sent quotation ' + esc(c.quote_number || '') + ' <small class="muted">revision ' + c.revision + ' · ' + esc(c.status) + '</small></h3></div><div class="card-b"><table>' +
      c.components.filter(function (x) { return x.applicable; }).map(function (x) { return '<tr><td>' + esc(x.label) + '</td><td class="r">' + esc(x.amount) + '</td></tr>'; }).join('') +
      '<tr><td><b>Subtotal</b></td><td class="r"><b>' + esc(c.subtotal) + '</b></td></tr>' + '<tr><td>Tax</td><td class="r">' + esc(c.tax_total) + '</td></tr>' + (c.discount_total ? '<tr><td>Discount' + (c.discount && c.discount.type === 'percent' ? ' (' + esc(Number(c.discount.value)) + '%)' : '') + '</td><td class="r">-' + esc(c.discount_total.toFixed(2)) + '</td></tr>' : '') + '<tr><td>Rounding</td><td class="r">' + esc(c.rounding) + '</td></tr><tr><td><b>Grand total</b></td><td class="r"><b>' + esc(c.currency) + ' ' + esc(c.total) + '</b></td></tr></table>' +
      '<p class="muted">Sent ' + date(c.sent_at) + ' by ' + esc(c.sent_by_name || '—') + ' · valid until ' + esc(c.valid_until || '—') + (c.response_reason ? ' · customer reason: ' + esc(c.response_reason) : '') + '</p></div></div>';
  }
  function histHtml() {
    if (!ctx.revisions.length) return '';
    return '<div class="card" style="margin-top:14px"><div class="card-h"><h3>Revision history</h3></div><div class="card-b"><table class="qf-hist" style="width:100%"><thead><tr><th>Rev</th><th>Quotation no.</th><th>Status</th><th>Total</th><th>By</th><th>When</th></tr></thead><tbody>' +
      ctx.revisions.slice().reverse().map(function (v) { return '<tr><td>' + v.revision + '</td><td>' + esc(v.quote_number || '—') + '</td><td>' + esc(v.status) + '</td><td>' + (v.total == null ? '—' : esc(v.currency) + ' ' + esc(v.total)) + '</td><td>' + esc(v.sent_by_name || v.created_by_name || '—') + '</td><td>' + date(v.sent_at || v.created_at) + '</td></tr>'; }).join('') + '</tbody></table></div></div>';
  }
  function previewHtml(p) {
    var cur = p.currency;
    return '<p><b>Quotation no.:</b> ' + esc(p.quotation_number || p.quotation_number_note) + (p.revision ? ' · revision ' + p.revision : '') + '</p>' +
      '<h4>Customer</h4><p>' + esc(p.customer.name) + (p.customer.email ? ' · ' + esc(p.customer.email) : '') + (p.customer.phone ? ' · ' + esc(p.customer.phone) : '') + '</p>' +
      '<h4>Shipment</h4><p>Booking ' + esc(p.booking_reference) + ' · ' + esc(p.service) + '<br>' + esc(p.origin) + ' → ' + esc(p.destination) + (p.pickup_date ? ' · pickup ' + esc(p.pickup_date) : '') + '<br>Cargo: ' + esc(p.cargo.description || '—') + (p.cargo.weight_kg ? ' · ' + esc(p.cargo.weight_kg) + ' kg' : '') + '</p>' +
      '<h4>Itemised pricing (' + esc(cur) + ' ' + esc(p.currency_symbol) + ')</h4><table>' + p.lines.map(function (l) { return '<tr><td>' + esc(l.label) + (l.description ? '<br><small class="muted">' + esc(l.description) + '</small>' : '') + '</td><td class="r">' + esc(l.amount) + '</td></tr>'; }).join('') +
      '<tr><td><b>Subtotal</b></td><td class="r"><b>' + esc(p.subtotal) + '</b></td></tr>' + p.taxes.map(function (t) { return '<tr><td>' + esc(t.label) + ' ' + t.rate + '%</td><td class="r">' + esc(t.amount) + '</td></tr>'; }).join('') + (p.discount_label ? '<tr><td>Total before discount</td><td class="r">' + esc(p.total_before_discount) + '</td></tr><tr><td>' + esc(p.discount_label) + '</td><td class="r">-' + esc(p.discount) + '</td></tr>' : '') +
      '<tr><td>Rounding adjustment</td><td class="r">' + esc(p.rounding) + '</td></tr><tr><td><b>Grand total</b></td><td class="r"><b>' + esc(cur) + ' ' + esc(p.total) + '</b></td></tr></table>' +
      '<h4>Validity</h4><p>' + esc(p.validity_days) + ' day(s) · valid until ' + esc(p.valid_until) + '</p>' +
      (p.conversion ? '<p class="muted">Currency note: ' + esc(p.conversion.note || '') + (p.conversion.rate ? ' (1 ' + esc(p.conversion.from) + ' = ' + p.conversion.rate.toFixed(6) + ' ' + esc(p.conversion.to) + ')' : '') + '</p>' : '') +
      '<h4>Terms &amp; conditions</h4><p style="white-space:pre-wrap;font-size:12.5px">' + esc(p.terms) + '</p>';
  }

  function bind() {
    var q = function (s) { return root.querySelector(s); };
    root.querySelectorAll('tr[data-i]').forEach(function (tr) {
      var i = Number(tr.dataset.i); var c = f.components[i];
      tr.querySelectorAll('input[type=radio]').forEach(function (el) { el.addEventListener('change', function () { c.applicable = el.value === 'yes'; if (!c.applicable) c.amount = ''; else if (!c.amount && ctx.estimate && ctx.estimate.amounts[c.code]) c.amount = ctx.estimate.amounts[c.code]; serverErrors = {}; render(); }); });
      tr.querySelectorAll('input[data-k]').forEach(function (el) { el.addEventListener('input', function () { var k = el.dataset.k; c[k] = k === 'taxable' ? el.checked : el.value; if (k !== 'description') refreshTotals(); }); el.addEventListener('change', function () { if (el.dataset.k === 'taxable') { c.taxable = el.checked; refreshTotals(); } }); });
    });
    root.querySelectorAll('[data-rm]').forEach(function (b) { b.addEventListener('click', function () { f.components.splice(Number(b.dataset.rm), 1); render(); }); });
    root.querySelectorAll('tr[data-t]').forEach(function (tr) { var t = f.taxes[Number(tr.dataset.t)]; tr.querySelectorAll('input[data-tk]').forEach(function (el) { el.addEventListener('input', function () { var k = el.dataset.tk; t[k] = el.value; t.suggested = false; refreshTotals(); }); }); });
    root.querySelectorAll('[data-rt]').forEach(function (b) { b.addEventListener('click', function () { f.taxes.splice(Number(b.dataset.rt), 1); render(); }); });
    var on = function (id, ev, fn) { var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('qf-cur', 'change', function (e) { f.currency = e.target.value; render(); });
    on('qf-dt', 'change', function (e) { f.discount.type = e.target.value; render(); });
    on('qf-dv', 'input', function (e) { f.discount.value = e.target.value; refreshTotals(); });
    on('qf-rnd', 'change', function (e) { f.rounding = e.target.value; render(); });
    on('qf-val', 'input', function (e) { f.validity_days = e.target.value; }); on('qf-note', 'input', function (e) { f.note = e.target.value; }); on('qf-terms', 'input', function (e) { f.terms = e.target.value; });
    on('qf-addc', 'click', function () { var n = 1; while (f.components.some(function (c) { return c.code === 'custom_' + n; })) n++; f.components.push({ code: 'custom_' + n, label: '', description: '', applicable: true, amount: '', taxable: true, custom: true, optional: true }); render(); });
    on('qf-addo', 'change', function (e) { var d = ctx.components_catalogue.filter(function (x) { return x.code === e.target.value; })[0]; if (d) { f.components.push({ code: d.code, label: d.label, description: d.description, applicable: null, amount: '', taxable: true, custom: false, optional: true }); render(); } });
    on('qf-addt', 'click', function () { f.taxes.push({ code: 'TAX', label: 'Tax', rate: '0' }); render(); });
    root.querySelectorAll('[data-act]').forEach(function (b) { b.addEventListener('click', function () { ({ draft: saveDraft, prev: previewIt, send: send })[b.dataset.act](); }); });
    on('qf-draft', 'click', saveDraft); on('qf-prev', 'click', previewIt); on('qf-send', 'click', send); on('qf-revise', 'click', revise); on('qf-disc', 'click', discard);
  }

  async function guard(fn) {
    if (busy) return; busy = true; serverErrors = {}; say('', ''); render();
    try { await fn(); } catch (e) { serverErrors = e.errors || {}; say('err', e.message + (Object.keys(serverErrors).length ? ' ' + [].concat.apply([], Object.keys(serverErrors).map(function (k) { return serverErrors[k]; })).slice(0, 4).join(' ') : '')); }
    busy = false; render();
  }
  function adopt(c) { ctx = c; f = JSON.parse(JSON.stringify(c.form)); f.discount = f.discount || { type: 'percent', value: '' }; f.components.forEach(function (x) { if (x.applicable === 'true') x.applicable = true; if (x.applicable === true && !x.custom && (x.amount === '' || x.amount == null) && c.estimate && c.estimate.amounts && c.estimate.amounts[x.code] && !(c.draft || c.current)) x.amount = c.estimate.amounts[x.code]; }); }
  var saveDraft = function () { return guard(async function () { var r = await call('POST', '/draft', payload()); adopt(r.context); say('ok', 'Draft saved. The customer cannot see it.' + (r.validation.ok ? '' : ' (Some fields are still incomplete.)')); }); };
  var previewIt = function () { return guard(async function () { var r = await call('POST', '/preview', payload()); serverErrors = r.errors || {}; if (r.preview) { pv = r.preview; say(r.ok ? 'ok' : 'warn', r.ok ? 'Preview ready. Nothing has been sent.' : 'Preview shown, but the quotation cannot be sent until the errors are fixed.'); } else { pv = null; say('err', 'Fix the highlighted fields to see a preview.'); } if (pv) setTimeout(function () { var el = document.getElementById('preview'); if (el) el.scrollIntoView({ behavior: 'smooth' }); }, 50); }); };
  var send = function () {
    var calc = liveCalc(); if (!confirm('Approve and send this quotation to the customer?\n\nTotal: ' + sym() + ' ' + QM.fmt(calc.total_minor, f.currency) + '\nIt becomes visible in the customer app immediately and cannot be edited afterwards (a change creates a new revision).')) return;
    return guard(async function () { var p = payload(); p.expected_total = calc.total; var r = await call('POST', '/finalize', p); pv = null; adopt(r.context); say('ok', 'Quotation ' + r.quotation_number + ' sent to the customer (' + r.currency + ' ' + r.total + ', valid until ' + r.valid_until + ').'); });
  };
  var KIND_LABEL = { negotiate: 'Counter-offer', revision: 'Revision request', decline: 'Declined', accept: 'Accepted' };
  function custMsgs(c) {
    var m = c.customer_messages || []; if (!m.length) return '';
    return '<div class="card qf-cust" style="margin-bottom:14px"><div class="card-h"><h3>Customer messages</h3><span class="muted">' + m.length + '</span></div><div class="card-b">' + m.map(function (x) {
      return '<div class="qf-cm"><div class="qf-cm-h"><b>' + esc(KIND_LABEL[x.kind] || x.kind) + '</b>' + (x.amount ? ' · offered ' + esc(c.request.currency || '') + ' ' + esc(Number(x.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })) : '') + '<span class="muted"> · ' + esc(date(x.at)) + '</span></div>' + (x.note ? '<div>' + esc(x.note) + '</div>' : '') + '</div>';
    }).join('') + '</div></div>';
  }
  var revise = function () { return guard(async function () { var c = await call('POST', '/revise'); adopt(c); history.replaceState(null, '', location.pathname); say('ok', 'Revision ' + c.next_revision + ' started. The previously sent quotation stays unchanged until you send this one.'); }); };
  var discard = function () { if (!confirm('Discard this draft? The sent quotation (if any) is not affected.')) return; return guard(async function () { adopt(await call('DELETE', '/draft')); pv = null; say('ok', 'Draft discarded.'); }); };

  (async function init() {
    try {
      var c = await call('GET', ''); adopt(c);
      if (/[?&]revise=1/.test(location.search) && c.actions.indexOf('revise') >= 0 && CAN_QUOTE) { c = await call('POST', '/revise'); adopt(c); history.replaceState(null, '', location.pathname); }
      render(); if (location.hash === '#preview' && CAN_QUOTE) previewIt(); else if (location.hash === '#sent') { var el = document.getElementById('sent'); if (el) el.scrollIntoView(); }
    } catch (e) { root.innerHTML = '<div class="qf-msg err">' + esc(e.message || 'Could not load this quote request.') + ' <a href="/admin/pricing/quotation-approval">Back to requests</a></div>'; }
  })();
})();
