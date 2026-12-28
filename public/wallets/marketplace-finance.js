(function () {
  var $ = function (s) { return document.querySelector(s); };
  var tok = $('#mf-root').getAttribute('data-token');
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var n = function (v) { return Number(v || 0).toLocaleString(); };
  var day = function (v) { return v ? String(v).slice(0, 10) : '—'; };
  var API = '/admin/earnings-api/';
  function api(method, url, body) {
    return fetch(API + url, { method: method, credentials: 'same-origin', headers: { accept: 'application/json', 'x-csrf-token': tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j.success) { var e = j.errors ? Object.keys(j.errors).map(function (k) { return [].concat(j.errors[k]).join(' '); }).join(' ') : ''; $('#mf-msg').textContent = (j.message || 'Failed') + ' ' + e; throw new Error(j.message); }
        return j.data;
      });
  }
  var rows = function (id, list, cols, fn) { $(id).innerHTML = list.length ? list.map(fn).join('') : '<tr><td colspan="' + cols + '">Nothing yet.</td></tr>'; };
  var SUM = [['currency', 'Currency'], ['collected', 'Collected'], ['successful_payments', 'Payments'], ['commission_earned', 'Commission earned'], ['commission_pending', 'Commission pending'], ['transporter_pending', 'Transporter pending'], ['transporter_available', 'Transporter available'], ['payouts_in_progress', 'Payouts in progress'], ['transporter_payouts', 'Paid out'], ['refunds', 'Refunds'], ['gateway_balance', 'Gateway balance']];
  function summary() {
    api('GET', 'summary?from=' + $('#mf-from').value + '&to=' + $('#mf-to').value).then(function (d) {
      $('#mf-sh').innerHTML = '<tr>' + SUM.map(function (c) { return '<th>' + c[1] + '</th>'; }).join('') + '</tr>';
      rows('#mf-sum', d.currencies, SUM.length, function (x) { return '<tr>' + SUM.map(function (c) { return '<td>' + esc(c[0] === 'currency' ? x[c[0]] : n(x[c[0]])) + '</td>'; }).join('') + '</tr>'; });
      $('#mf-msg').textContent = 'Failed payments in period: ' + d.failed_payments;
    });
  }
  function rates() {
    api('GET', 'commissions').then(function (d) { rows('#c-rows', d, 5, function (x) { return '<tr><td>' + Number(x.percent) + '%</td><td>' + esc(x.booking_id ? 'Booking ' + (x.booking_number || x.booking_id) : x.transporter_id ? (x.transporter_name || 'Transporter ' + x.transporter_id) : 'Default') + '</td><td>' + day(x.effective_from) + '</td><td>' + day(x.effective_to) + '</td><td>' + esc(x.note || '') + '</td></tr>'; }); });
  }
  var NEXT = { PENDING: ['approve', 'reject'], APPROVED: ['process', 'reject'], PROCESSING: ['paid', 'failed'] };
  function withdrawals() {
    api('GET', 'withdrawals').then(function (d) {
      rows('#w-rows', d, 7, function (x) { return '<tr><td>' + x.id + '</td><td>' + esc(x.transporter_name) + '</td><td>' + n(x.amount) + ' ' + esc(x.currency) + '</td><td>' + esc(x.account_label) + '</td><td>' + esc(x.status) + '</td><td>' + esc(x.reference || x.reason || '') + '</td><td>' + (NEXT[x.status] || []).map(function (a) { return '<button class="btn" data-w="' + x.id + '" data-a="' + a + '">' + a + '</button>'; }).join(' ') + '</td></tr>'; });
    });
  }
  function bookings() {
    api('GET', 'bookings').then(function (d) {
      rows('#b-rows', d, 7, function (x) { return '<tr><td>' + esc(x.booking_number) + '</td><td>' + n(x.customer_fare) + ' ' + esc(x.currency) + '</td><td>' + n(x.commission) + ' (' + x.commission_percent + '%)</td><td>' + n(x.net_earnings) + '</td><td>' + esc(x.payment_status || '') + '</td><td>' + esc(x.settlement_status) + '</td><td>' + (x.settlement_status !== 'Available' ? '<button class="btn" data-r="' + x.booking_id + '">Record refund</button>' : '') + '</td></tr>'; });
    });
  }
  document.addEventListener('click', function (ev) {
    var w = ev.target.closest('[data-w]'); var r = ev.target.closest('[data-r]');
    if (w) {
      var a = w.getAttribute('data-a'); var body = {};
      if (a === 'paid') body.reference = window.prompt('Payout reference from the bank / provider'); else if (a === 'reject' || a === 'failed') body.reason = window.prompt('Reason');
      if (body.reference === null || body.reason === null) return;
      api('POST', 'withdrawals/' + w.getAttribute('data-w') + '/' + a, body).then(function () { withdrawals(); summary(); });
    }
    if (r) {
      var amount = window.prompt('Amount already refunded through the payment provider'); if (!amount) return;
      var reference = window.prompt('Provider refund reference'); if (!reference) return;
      var reason = window.prompt('Reason'); if (!reason) return;
      api('POST', 'bookings/' + r.getAttribute('data-r') + '/refund', { amount: amount, reference: reference, reason: reason }).then(function () { bookings(); summary(); });
    }
  });
  $('#mf-go').onclick = summary;
  $('#c-add').onclick = function () { api('POST', 'commissions', { percent: $('#c-pct').value, transporter_id: $('#c-tr').value, booking_id: $('#c-bk').value, effective_from: $('#c-from').value, effective_to: $('#c-to').value, note: $('#c-note').value }).then(rates); };
  summary(); rates(); withdrawals(); bookings();
})();
