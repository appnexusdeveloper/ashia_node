(function () {
  var $ = function (s) { return document.querySelector(s); };
  var tok = $('#w-root').getAttribute('data-token'); var cur = null;
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var n = function (v) { return Number(v || 0).toLocaleString(); };
  function api(method, url, body) { return fetch(url, { method: method, headers: Object.assign({ accept: 'application/json', 'x-csrf-token': tok }, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' }).then(function (r) { return r.json().then(function (j) { j._s = r.status; return j; }); }); }
  function list() {
    api('GET', '/admin/wallets-api/list?search=' + encodeURIComponent($('#w-q').value) + '&owner_type=' + $('#w-t').value).then(function (j) {
      var d = j.data || { items: [] };
      $('#w-rows').innerHTML = d.items.length ? d.items.map(function (x) { return '<tr><td><b>' + esc(x.name) + '</b><br><small>' + esc(x.code || '') + '</small></td><td>' + esc(x.owner_type) + '</td><td>' + n(x.balance) + ' ' + esc(x.currency) + (d.test_money ? ' <small>(TEST MONEY)</small>' : '') + '</td><td>' + esc(x.last_transaction_at ? x.last_transaction_at.slice(0, 16).replace('T', ' ') : '—') + '</td><td><button class="btn" data-o="' + x.owner_type + '" data-i="' + x.owner_id + '" data-n="' + esc(x.name) + '">Open</button></td></tr>'; }).join('') : '<tr><td colspan="5">No wallets found.</td></tr>';
      Array.prototype.forEach.call(document.querySelectorAll('#w-rows [data-o]'), function (b) { b.onclick = function () { open(b.getAttribute('data-o'), b.getAttribute('data-i'), b.getAttribute('data-n')); }; });
    });
  }
  function open(t, id, name) {
    cur = { t: t, id: id, name: name }; $('#w-detail').hidden = false; $('#w-title').textContent = name + ' (' + t + ')'; $('#w-msg').textContent = '';
    api('GET', '/admin/wallets-api/' + t + '/' + id).then(function (j) { var w = j.data.wallet; $('#w-bal').innerHTML = 'Balance: ' + n(w.balance) + ' ' + esc(w.currency) + (w.test_money ? ' <span style="background:#FFF4CC;border:1px solid #F5B800;padding:2px 8px;border-radius:6px;font-size:12px">TEST MONEY</span>' : ''); });
    api('GET', '/admin/wallets-api/' + t + '/' + id + '/transactions?per_page=50').then(function (j) {
      $('#w-tx').innerHTML = (j.data.items.length ? j.data.items.map(function (x) { return '<tr><td>' + esc((x.created_at || '').slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(x.type) + '</td><td>' + n(x.amount) + (x.original_currency ? '<br><small>' + n(x.original_amount) + ' ' + esc(x.original_currency) + '</small>' : '') + '</td><td>' + n(x.balance_after) + '</td><td>' + esc(x.reference || '') + '</td><td>' + esc(x.actor || '') + '</td><td>' + esc(x.note || '') + '</td></tr>'; }).join('') : '<tr><td colspan="7">No transactions yet.</td></tr>');
    });
  }
  function act(kind) {
    if (!cur) return;
    api('POST', '/admin/wallets/' + cur.t + '/' + cur.id + '/' + kind, { amount: $('#w-amt').value, reason: $('#w-reason').value, reference: $('#w-ref').value }).then(function (j) {
      if (!j.success) { var e = j.errors ? Object.keys(j.errors).map(function (k) { return [].concat(j.errors[k]).join(' '); }).join(' ') : ''; $('#w-msg').textContent = (j.message || 'Failed') + ' ' + e; return; }
      $('#w-msg').textContent = 'Done.'; $('#w-amt').value = ''; $('#w-reason').value = ''; open(cur.t, cur.id, cur.name); list(); all();
    });
  }
  function all() {
    api('GET', '/admin/wallets-api/transactions?per_page=100').then(function (j) {
      var items = (j.data && j.data.items) || [];
      $('#w-all').innerHTML = items.length ? items.map(function (x) { return '<tr><td>' + esc((x.at || '').slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(x.owner || '') + '<br><small>' + esc(x.owner_type) + '</small></td><td>' + esc(x.type) + '</td><td>' + n(x.amount) + ' ' + esc(x.currency) + (x.original_currency ? '<br><small>' + n(x.original_amount) + ' ' + esc(x.original_currency) + '</small>' : '') + ' <small>(TEST MONEY)</small></td><td>' + esc(x.source) + '</td><td>' + esc(x.reference || '') + '</td><td>' + esc(x.note || '') + '</td></tr>'; }).join('') : '<tr><td colspan="7">No test transactions yet.</td></tr>';
    });
  }
  all();
  $('#w-go').onclick = list; $('#w-add').onclick = function () { act('credit'); }; $('#w-sub').onclick = function () { act('debit'); };
  list();
})();
