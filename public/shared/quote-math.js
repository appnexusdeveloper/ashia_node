/* Quotation maths - ONE implementation used by the server (require) and the admin pricing form (<script>).
 * All money is handled in integer MINOR units (XAF/XOF: 1, INR/USD/EUR: 100) so there is no floating-point drift.
 * The server result is authoritative; the browser only previews with the same function. */
(function (root) {
  'use strict';
  var ZERO_DECIMAL = { XAF: 1, XOF: 1, JPY: 1, KRW: 1, RWF: 1, UGX: 1, GNF: 1, DJF: 1, KMF: 1, PYG: 1, VND: 1 };
  var SYMBOLS = { XAF: 'FCFA', XOF: 'CFA', INR: '₹', USD: '$', EUR: '€', CNY: '¥', NGN: '₦', GBP: '£', AED: 'AED' };
  function decimals(cur) { return ZERO_DECIMAL[String(cur || '').toUpperCase()] ? 0 : 2; }
  function symbol(cur) { cur = String(cur || '').toUpperCase(); return SYMBOLS[cur] || cur; }
  /** "1234.5" -> 123450 (INR). Returns null when the text is not a plain non-negative decimal with <= currency decimals. */
  function toMinor(v, cur) {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    var s = String(v).trim().replace(/,/g, ''); var d = decimals(cur);
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    var p = s.split('.'); var frac = p[1] || ''; if (frac.length > d) return null;
    while (frac.length < d) frac += '0';
    var n = Number(p[0] + frac); return Number.isSafeInteger(n) ? n : null;
  }
  function fromMinor(m, cur) { var d = decimals(cur); var neg = m < 0; var a = Math.abs(m); var s = String(a); if (d === 0) return (neg ? '-' : '') + s; while (s.length <= d) s = '0' + s; return (neg ? '-' : '') + s.slice(0, s.length - d) + '.' + s.slice(s.length - d); }
  function fmt(m, cur) { var s = fromMinor(m, cur); var neg = s.charAt(0) === '-'; if (neg) s = s.slice(1); var p = s.split('.'); p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ','); return (neg ? '-' : '') + p.join('.'); }
  /** rate in percent with up to 3 decimals -> thousandths of a percent (integer). */
  function rateMilli(r) { var n = Number(r); if (!isFinite(n) || n < 0 || n > 100) return null; var m = Math.round(n * 1000); return Math.abs(m / 1000 - n) < 1e-9 ? m : null; }
  /** round-half-up of minor*milli/100000 using integers only. */
  function pct(minor, milli) { var num = minor * milli; return Math.floor((num + 50000) / 100000); }

  /**
   * input: { currency, components:[{code,label,applicable:true|false|null,amount,taxable?}], discount:{type:'percent'|'amount',value}, taxes:[{code,label,rate}], rounding:'none'|'unit' }
   * out:   { ok, errors:{...}, lines:[{code,label,amount_minor,taxable}], subtotal_minor, taxable_minor, taxes:[{code,label,rate,amount_minor}], tax_minor, exact_total_minor, rounding_minor, total_minor, strings:{...} }
   * Amount strings (never numbers) are accepted so "100.10" is exact. A blank or undecided component is an error, never zero.
   */
  function calc(input) {
    var cur = String((input && input.currency) || '').toUpperCase(); var errors = {}; var lines = []; var sub = 0; var taxable = 0; var rowDisc = 0;
    if (!/^[A-Z]{3}$/.test(cur)) errors.currency = ['Select a currency.'];
    var comps = (input && input.components) || [];
    for (var i = 0; i < comps.length; i++) {
      var c = comps[i]; var key = 'components.' + c.code;
      if (c.applicable !== true && c.applicable !== false) { errors[key] = ['Decide whether "' + (c.label || c.code) + '" is applicable.']; continue; }
      if (c.applicable === false) continue;
      if (c.custom && !String(c.label || '').trim()) { errors[key] = ['Give this charge a name.']; continue; }
      var isDisc = !!c.custom && /discount/i.test(String(c.label || ''));   // a charge row named "Discount" is a discount on the total price, never an extra charge
      var m = toMinor(c.amount, cur);
      if (m === null) { errors[key] = [String(c.amount === undefined || c.amount === null || String(c.amount).trim() === '' ? 'Enter an amount for "' : 'Invalid amount for "') + (c.label || c.code) + '" (non-negative, max ' + decimals(cur) + ' decimals).']; continue; }
      if (isDisc) { rowDisc += m; continue; }
      if (c.required_positive && m <= 0) { errors[key] = ['"' + (c.label || c.code) + '" must be greater than zero.']; continue; }
      var tx = c.taxable !== false; lines.push({ code: c.code, label: c.label, description: c.description || null, amount_minor: m, taxable: tx, custom: !!c.custom });
      sub += m; if (tx) taxable += m;
    }
    var taxes = []; var taxMinor = 0; var ts = (input && input.taxes) || [];
    for (var j = 0; j < ts.length; j++) {
      var t = ts[j]; var milli = rateMilli(t.rate);
      if (milli === null) { errors['taxes.' + (t.code || j)] = ['Tax rate for "' + (t.label || t.code) + '" must be between 0 and 100 (max 3 decimals).']; continue; }
      var a = pct(taxable, milli); taxes.push({ code: t.code, label: t.label, rate: Number(t.rate), amount_minor: a }); taxMinor += a;
    }
    // Discount on the TOTAL price (charges + tax): a percentage or a fixed amount, taken off before rounding.
    var gross = sub + taxMinor; var discMinor = 0; var dsc = input && input.discount; var dType = dsc && dsc.type === 'amount' ? 'amount' : 'percent'; var dVal = dsc && dsc.value !== undefined && dsc.value !== null ? String(dsc.value).trim().replace(/,/g, '') : '';
    if (dVal !== '' && Number(dVal) !== 0) {
      if (dType === 'percent') { var dm = rateMilli(dVal); if (dm === null) errors.discount = ['Discount percentage must be between 0 and 100 (max 3 decimals).']; else discMinor = pct(gross, dm); }
      else { var da = toMinor(dVal, cur); if (da === null) errors.discount = ['Invalid discount amount (non-negative, max ' + decimals(cur) + ' decimals).']; else discMinor = da; }
      if (!errors.discount && discMinor > gross) errors.discount = ['The discount cannot be more than the total price (' + fmt(gross, cur) + ').'];
      if (errors.discount) discMinor = 0;
    }
    var sectionDisc = discMinor; discMinor += rowDisc;
    if (!errors.discount && discMinor > gross) { errors.discount = ['The discount cannot be more than the total price (' + fmt(gross, cur) + ').']; discMinor = 0; }
    var dLabel = discMinor > 0 ? (rowDisc === 0 && dType === 'percent' && dVal !== '' ? 'Discount (' + Number(dVal) + '%)' : 'Discount') : null;
    var exact = gross - discMinor; var rounding = 0; var mode = (input && input.rounding) || 'none';
    if (mode === 'unit') { var unit = decimals(cur) === 0 ? 1 : 100; var r = Math.floor((exact + unit / 2) / unit) * unit; rounding = r - exact; }
    var total = exact + rounding;
    var ok = !Object.keys(errors).length;
    return { ok: ok, errors: errors, currency: cur, lines: lines, subtotal_minor: sub, gross_total_minor: gross, discount_minor: discMinor, discount_label: dLabel, discount_type: dType, taxable_minor: taxable, taxes: taxes, tax_minor: taxMinor, exact_total_minor: exact, rounding_minor: rounding, total_minor: total,
      subtotal: fromMinor(sub, cur), discount: fromMinor(discMinor, cur), gross_total: fromMinor(gross, cur), tax_total: fromMinor(taxMinor, cur), rounding: fromMinor(rounding, cur), total: fromMinor(total, cur) };
  }
  var api = { decimals: decimals, symbol: symbol, toMinor: toMinor, fromMinor: fromMinor, fmt: fmt, rateMilli: rateMilli, calc: calc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.QuoteMath = api;
})(typeof window !== 'undefined' ? window : this);
