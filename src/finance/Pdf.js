'use strict';
/** PDF documents (pdfkit): invoice, receipt, payment advice and generic statements/reports. Each helper resolves to a Buffer. */
const PDFDocument = require('pdfkit');

const NAVY = '#123B78'; const INK = '#202B3C'; const GREY = '#6b7280';
function render(build) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: 'ASHIA Logistics', Author: 'ASHIA Logistics' } }); const chunks = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    try { build(doc); doc.end(); } catch (e) { reject(e); }
  });
}
function header(doc, title, sub) {
  doc.rect(0, 0, doc.page.width, 70).fill(NAVY); doc.fillColor('#F5B800').fontSize(20).font('Helvetica-Bold').text('ASHIA LOGISTICS', 40, 22); doc.fillColor('#fff').fontSize(10).font('Helvetica').text('Freight & logistics across Central Africa', 40, 46);
  doc.fillColor('#fff').fontSize(16).font('Helvetica-Bold').text(title, 300, 22, { width: doc.page.width - 340, align: 'right' }); if (sub) doc.fontSize(10).font('Helvetica').text(sub, 300, 46, { width: doc.page.width - 340, align: 'right' }); doc.fillColor(INK); doc.y = 90;
}
function kv(doc, pairs, x = 40, w = 250) { for (const [k, v] of pairs) { const y = doc.y; doc.font('Helvetica').fontSize(9).fillColor(GREY).text(k, x, y, { width: 90 }); doc.font('Helvetica-Bold').fillColor(INK).text(String(v === null || v === undefined ? '—' : v), x + 92, y, { width: w - 92 }); doc.y = Math.max(doc.y, y + 14); } }
function table(doc, cols, rows, { widths, right = [] } = {}) {
  const total = doc.page.width - 80; const w = widths || cols.map(() => total / cols.length); let y = doc.y + 4;
  const head = () => { doc.rect(40, y, total, 18).fill('#EAF1FA'); doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(9); let x = 40; cols.forEach((c, i) => { doc.text(c, x + 4, y + 5, { width: w[i] - 8, align: right.includes(i) ? 'right' : 'left' }); x += w[i]; }); y += 20; doc.fillColor(INK).font('Helvetica'); };
  head();
  for (const r of rows) { if (y > doc.page.height - 70) { doc.addPage(); y = 50; head(); } let x = 40; let h = 14; r.forEach((c, i) => { const t = String(c === null || c === undefined ? '' : c); doc.font('Helvetica').fontSize(8.5).text(t, x + 4, y + 2, { width: w[i] - 8, align: right.includes(i) ? 'right' : 'left' }); h = Math.max(h, doc.y - y + 2); x += w[i]; }); doc.moveTo(40, y + h).lineTo(40 + total, y + h).strokeColor('#e5e7eb').lineWidth(0.5).stroke(); y += h + 1; }
  doc.y = y + 6; doc.x = 40;
}
const money = (v, cur) => `${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ''}`.trim();
const footer = (doc) => { doc.fontSize(8).fillColor(GREY).text(`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · ASHIA Logistics`, 40, doc.page.height - 40, { width: doc.page.width - 80, align: 'center' }); };

const invoice = (inv) => render((doc) => {
  header(doc, inv.workflow_status === 'Draft' ? 'DRAFT INVOICE' : 'TAX INVOICE', inv.number); const y0 = doc.y;
  doc.fontSize(10).font('Helvetica-Bold').fillColor(NAVY).text('Bill to', 40, y0); doc.y = y0 + 14; kv(doc, [['Customer', inv.customer && inv.customer.name], ['Email', inv.customer && inv.customer.email], ['Phone', inv.customer && inv.customer.phone]]);
  const yb = doc.y; doc.y = y0; kv(doc, [['Invoice date', String(inv.issued_on).slice(0, 10)], ['Due date', String(inv.due_on).slice(0, 10)], ['Terms', inv.payment_terms], ['Currency', inv.currency], ['Status', inv.status], ['Service', inv.service_type], ['Route', [inv.pickup_location, inv.delivery_location].filter(Boolean).join(' → ') || null]], 320, 235); doc.y = Math.max(yb, doc.y) + 10;
  table(doc, ['Description', 'Qty', 'Unit price', 'Tax %', 'Discount', 'Line total'], inv.items.map((i) => [i.description, Number(i.quantity), money(i.unit_price), Number(i.tax_rate), money(i.discount), money(i.line_total)]), { widths: [215, 40, 75, 40, 70, 75], right: [1, 2, 3, 4, 5] });
  const sum = [['Subtotal', money(inv.subtotal, inv.currency)], ['Discount', `-${money(inv.discount_total, inv.currency)}`], ['Additional charges', money(inv.additional_charges, inv.currency)], ['Tax', money(inv.tax_total, inv.currency)], ['Grand total', money(inv.amount, inv.currency)], ['Amount paid', money(inv.paid, inv.currency)], ['Credit/debit notes', money(Number(inv.debit_notes_total) - Number(inv.credit_notes_total), inv.currency)], ['Outstanding', money(inv.outstanding, inv.currency)]];
  doc.moveDown(0.5); for (const [k, v] of sum) { const bold = ['Grand total', 'Outstanding'].includes(k); doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9.5).fillColor(bold ? NAVY : INK).text(k, 330, doc.y, { width: 100, continued: false }); doc.text(v, 430, doc.y - (bold ? 13 : 12), { width: 125, align: 'right' }); doc.moveDown(0.15); }
  if (inv.notes) { doc.moveDown().font('Helvetica').fontSize(9).fillColor(GREY).text(`Notes: ${inv.notes}`, 40, doc.y, { width: 300 }); } footer(doc);
});
const receipt = async (p, inv, customer) => { const w = await require('../services/Wallets').paymentDebit(p.number); return render((doc) => {
  header(doc, 'PAYMENT RECEIPT', p.number); kv(doc, [['Received from', customer && customer.name], ['Invoice', inv.number], ['Payment date', String(p.paid_on).slice(0, 10)], ['Method', p.method], ['Reference', p.reference || p.number], ['Amount received', money(p.amount, w.original_currency || p.currency || inv.currency)], ...(w.original_currency ? [['Taken from wallet', `${money(w.wallet_amount, w.wallet_currency)} (1 ${w.original_currency} = ${w.fx_rate} ${w.wallet_currency})`]] : []), ['Invoice outstanding', money(inv.outstanding, inv.currency)], ['Status', p.status]]);
  doc.moveDown(2).font('Helvetica').fontSize(9).fillColor(GREY).text('Thank you for your payment. This receipt is evidence of payment received by ASHIA Logistics.', 40, doc.y, { width: 400 }); footer(doc);
}); };
const advice = (kind, s) => render((doc) => {
  header(doc, 'PAYMENT ADVICE', s.number); kv(doc, [[kind === 'driver' ? 'Driver' : 'Transporter', s.payee_name], ['Reference', s.number], ['Trips', s.trip_ref], ['Status', s.display_status || s.status], ['Currency', s.currency]]); doc.moveDown();
  const rows = kind === 'driver' ? [['Base salary', s.base_salary], ['Trip allowance', s.trip_allowance], ['Daily allowance', s.daily_allowance], ['Night allowance', s.night_allowance], ['Food allowance', s.food_allowance], ['Accommodation allowance', s.accommodation_allowance], ['Fuel reimbursement', s.fuel_reimbursement], ['Other allowances', s.other_allowance], ['Deductions', `-${s.deductions}`], ['Advance recovery', `-${s.advance_recovery}`]]
    : [['Agreed freight', s.agreed_amount], ['Additional charges', s.additional_charges], ['Platform commission', `-${s.commission}`], ['Deductions', `-${s.deductions}`], ['Penalties', `-${s.penalties}`], ['Tax withholding', `-${s.withholding}`]];
  table(doc, ['Item', 'Amount'], [...rows.map(([k, v]) => [k, money(v, s.currency)]), ['NET PAYABLE', money(s.net_payable, s.currency)], ['Paid to date', money(s.paid_amount, s.currency)], ['Outstanding', money(s.outstanding, s.currency)]], { widths: [380, 135], right: [1] });
  if (s.payments && s.payments.length) { doc.moveDown().font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Payments'); table(doc, ['Date', 'Reference', 'Method', 'Amount'], s.payments.map((p) => [String(p.paid_on).slice(0, 10), p.reference, p.method, money(p.amount, p.currency)]), { widths: [90, 180, 120, 125], right: [3] }); } footer(doc);
});
const report = (title, sub, cols, rows, opts) => render((doc) => { header(doc, title, sub); table(doc, cols, rows, opts); footer(doc); });
module.exports = { invoice, receipt, advice, report, money };
