/* Wallet panel for one owner (customer or partner): balance, ledger, Add money / Deduct. window.AshiaWalletPanel.mount(el, { type, id, token }) */
(function () {
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var n = function (v) { return Number(v || 0).toLocaleString(); };
  function mount(el, o) {
    var base = '/admin/wallets-api/' + o.type + '/' + o.id;
    function api(method, url, body) { return fetch(url, { method: method, headers: Object.assign({ accept: 'application/json', 'x-csrf-token': o.token }, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' }).then(function (r) { return r.json(); }); }
    el.innerHTML = '<div class="card" style="padding:14px"><div class="w-bal" style="font-size:20px;font-weight:700;margin-bottom:10px">Loading…</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px"><input class="w-amt" type="number" min="1" placeholder="Amount (XAF)" style="padding:8px"><input class="w-reason" placeholder="Reason (required)" style="padding:8px;min-width:220px"><input class="w-ref" placeholder="Reference (required in live)" style="padding:8px"><button class="btn primary w-add" type="button">Add money</button><button class="btn w-sub" type="button">Deduct</button></div>' +
      '<div class="w-msg" style="margin-bottom:8px;color:#6b7a90"></div><div style="overflow:auto"><table class="tbl" style="width:100%"><thead><tr><th>When (UTC)</th><th>Type</th><th>Amount</th><th>Balance after</th><th>Reference</th><th>Actor</th><th>Note</th></tr></thead><tbody class="w-tx"></tbody></table></div></div>';
    var q = function (s) { return el.querySelector(s); };
    function load() {
      api('GET', base).then(function (j) { if (!j.success) { q('.w-bal').textContent = j.message || 'Wallet unavailable.'; return; } var w = j.data.wallet; q('.w-bal').innerHTML = 'Balance: ' + n(w.balance) + ' ' + esc(w.currency) + (w.test_money ? ' <span style="background:#FFF4CC;border:1px solid #F5B800;padding:2px 8px;border-radius:6px;font-size:12px">TEST MONEY</span>' : ''); });
      api('GET', base + '/transactions?per_page=50').then(function (j) { var items = (j.data && j.data.items) || []; q('.w-tx').innerHTML = items.length ? items.map(function (x) { return '<tr><td>' + esc((x.created_at || '').slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(x.type) + '</td><td>' + n(x.amount) + '</td><td>' + n(x.balance_after) + '</td><td>' + esc(x.reference || '') + '</td><td>' + esc(x.actor || '') + '</td><td>' + esc(x.note || '') + '</td></tr>'; }).join('') : '<tr><td colspan="7">No transactions yet.</td></tr>'; });
    }
    function act(kind) {
      api('POST', '/admin/wallets/' + o.type + '/' + o.id + '/' + kind, { amount: q('.w-amt').value, reason: q('.w-reason').value, reference: q('.w-ref').value }).then(function (j) {
        if (!j.success) { var e = j.errors ? Object.keys(j.errors).map(function (k) { return [].concat(j.errors[k]).join(' '); }).join(' ') : ''; q('.w-msg').textContent = (j.message || 'Failed') + ' ' + e; return; }
        q('.w-msg').textContent = 'Done.'; q('.w-amt').value = ''; q('.w-reason').value = ''; load();
      });
    }
    q('.w-add').onclick = function () { act('credit'); }; q('.w-sub').onclick = function () { act('debit'); };
    load();
  }
  window.AshiaWalletPanel = { mount: mount };
})();
