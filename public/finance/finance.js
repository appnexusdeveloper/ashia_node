(function () {
  'use strict';
  var root = document.getElementById('f-root'); if (!root) return;
  var TOKEN = root.dataset.token, PAGE = root.dataset.page, MODE = root.dataset.mode, RID = root.dataset.rid;
  var API = '/admin/finance-api';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  function msg(t, bad) { var m = $('f-msg'); m.textContent = t; m.style.display = t ? 'block' : 'none'; m.style.background = bad ? '#FDE8E8' : '#E6F6EC'; m.style.color = bad ? '#9B1C1C' : '#14532D'; }
  function call(method, path, body, qs) {
    var u = API + path + (qs ? '?' + new URLSearchParams(qs) : '');
    var o = { method: method, headers: { 'Accept': 'application/json', 'X-CSRF-TOKEN': TOKEN }, credentials: 'same-origin' };
    if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(u, o).then(function (r) { return r.json().catch(function () { return { success: false, message: 'Bad response' }; }).then(function (j) { if (!j.success) { var e = new Error(j.message || 'Request failed'); e.errors = j.errors; throw e; } return j.data; }); });
  }
  function fmt(v, k) { if (v == null || v === '') return '—'; if (/amount|total|net|paid|outstanding|balance|gross|tax|price|cost|revenue|profit|debit|credit/i.test(k) && !isNaN(v)) return Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return esc(v); }
  function pill(s) { var c = /paid|posted|approved|issued|matched|success|reconciled/i.test(s) ? '#E6F6EC;color:#14532D' : /overdue|reject|fail|cancel|void|hold/i.test(s) ? '#FDE8E8;color:#9B1C1C' : '#FFF4CC;color:#7a5a00'; return '<span style="padding:2px 8px;border-radius:10px;font-size:12px;background:' + c + '">' + esc(s) + '</span>'; }

  /* per page: tabs of { label, path, cols, actions: [{label, path(id), perm?, confirm?, prompt?}] } */
  var CFG = {
    dashboard: { sub: 'Live financial position from the general ledger and sub-ledgers.', dash: true },
    revenue: { sub: 'Revenue recognised on delivery and manual revenue.', tabs: [{ label: 'Revenue records', path: '/revenue', cols: ['number', 'revenue_date', 'customer_name', 'category', 'net_amount', 'tax_amount', 'status'], actions: [{ label: 'Reverse', path: function (i) { return '/revenue/' + i + '/reverse'; }, prompt: 'Reason for reversal', confirm: true }] }] },
    invoices: { sub: 'Create, approve, issue and collect customer invoices.', tabs: [{ label: 'Invoices', path: '/customer-invoices', cols: ['number', 'customer_name', 'issued_on', 'due_on', 'amount', 'paid', 'outstanding', 'status'], actions: [{ label: 'Submit', path: function (i) { return '/customer-invoices/' + i + '/submit'; }, when: function (r) { return r.status === 'Draft'; } }, { label: 'Send', path: function (i) { return '/customer-invoices/' + i + '/send'; }, when: function (r) { return ['Issued', 'Partially Paid', 'Paid', 'Overdue'].includes(r.status); } }], pdf: function (i) { return '/admin/finance/customer-invoices/' + i + '/pdf'; } }] },
    transporter: { sub: 'Transporter settlements: calculate, verify, approve and pay.', tabs: [{ label: 'Settlements', path: '/transporter-payments', cols: ['number', 'transporter_name', 'trip_ref', 'net_payable', 'paid_amount', 'status'], actions: [{ label: 'Verify', path: function (i) { return '/transporter-payments/' + i + '/verify'; }, when: function (r) { return r.status === 'Pending' && !r.verified_at; } }, { label: 'Approve', path: function (i) { return '/transporter-payments/' + i + '/approve'; }, confirm: true, when: function (r) { return r.status === 'Pending' && !!r.verified_at; } }, { label: 'Reject', path: function (i) { return '/transporter-payments/' + i + '/reject'; }, prompt: 'Reason', when: function (r) { return r.status === 'Pending'; } }] }] },
    driver: { sub: 'Driver payments, allowances and advances.', tabs: [{ label: 'Driver payments', path: '/driver-payments', cols: ['number', 'driver_name', 'period', 'net_payable', 'paid_amount', 'status'], actions: [{ label: 'Verify', path: function (i) { return '/driver-payments/' + i + '/verify'; }, when: function (r) { return r.status === 'Pending' && !r.verified_at; } }, { label: 'Approve', path: function (i) { return '/driver-payments/' + i + '/approve'; }, confirm: true, when: function (r) { return r.status === 'Pending' && !!r.verified_at; } }, { label: 'Reject', path: function (i) { return '/driver-payments/' + i + '/reject'; }, prompt: 'Reason', when: function (r) { return r.status === 'Pending'; } }] }, { label: 'Advances', path: '/driver-advances', cols: ['ref', 'driver_name', 'amount', 'recovered', 'status'], actions: [{ label: 'Approve', path: function (i) { return '/driver-advances/' + i + '/approve'; }, confirm: true, when: function (r) { return r.status === 'Pending'; } }, { label: 'Reject', path: function (i) { return '/driver-advances/' + i + '/reject'; }, prompt: 'Reason', when: function (r) { return r.status === 'Pending'; } }] }] },
    agents: { sub: 'Agent commissions and settlements.', tabs: [{ label: 'Commissions', path: '/agent-commissions', cols: ['agent_name', 'shipment_number', 'amount', 'status'] }, { label: 'Settlements', path: '/agent-settlements', cols: ['number', 'agent_name', 'net_amount', 'status'], actions: [{ label: 'Approve', path: function (i) { return '/agent-settlements/' + i + '/approve'; }, confirm: true }, { label: 'Hold', path: function (i) { return '/agent-settlements/' + i + '/hold'; }, prompt: 'Reason' }] }] },
    expenses: { sub: 'Submit, verify, approve and pay expenses.', tabs: [{ label: 'Expenses', path: '/expenses', cols: ['number', 'expense_date', 'category', 'description', 'amount', 'status'], actions: [{ label: 'Verify', path: function (i) { return '/expenses/' + i + '/verify'; } }, { label: 'Reject', path: function (i) { return '/expenses/' + i + '/reject'; }, prompt: 'Reason' }] }] },
    arap: { sub: 'Receivables and payables with ageing.', tabs: [{ label: 'Receivables', path: '/accounts-receivable', cols: ['number', 'customer_name', 'due_on', 'outstanding', 'days_overdue', 'status'] }, { label: 'Payables', path: '/accounts-payable', cols: ['payee_name', 'source_type', 'due_on', 'outstanding', 'status'], actions: [{ label: 'Approve', path: function (i) { return '/accounts-payable/' + i + '/approve'; }, confirm: true }] }] },
    recon: { sub: 'Bank and mobile-money statements, matching and reconciliation.', tabs: [{ label: 'Accounts', path: '/bank-accounts', cols: ['account_name', 'provider', 'kind', 'currency', 'masked_number', 'book_balance'] }, { label: 'Reconciliations', path: '/bank-reconciliation/summary', cols: ['account_name', 'status', 'difference'] }] },
    statements: { sub: 'Profit & loss, balance sheet, cash flow, trial balance and ledgers.', tabs: [{ label: 'Journal entries', path: '/journal-entries', cols: ['number', 'entry_date', 'description', 'source_type', 'status'] }, { label: 'Audit log', path: '/audit-log', cols: ['created_at', 'actor', 'action', 'entity', 'detail'] }], exports: ['profit-loss', 'balance-sheet', 'trial-balance', 'cash-flow', 'general-ledger'] }
  };
  var cfg = CFG[PAGE] || { tabs: [] }; var cur = 0, page = 1, qstr = '';
  $('f-sub').textContent = cfg.sub || '';

  function kpis(list) { $('f-kpis').innerHTML = (list || []).map(function (k) { return '<div class="card" style="padding:12px"><div class="muted" style="font-size:12px">' + esc(k.label) + '</div><div style="font-size:20px;font-weight:700">' + fmt(k.value, 'amount') + '</div></div>'; }).join(''); }
  function rows(d) { return Array.isArray(d) ? d : (d && (d.rows || d.items)) || []; }
  function load() {
    var t = cfg.tabs[cur]; if (!t) return;
    $('f-rows').innerHTML = '<tr><td>Loading…</td></tr>';
    var qs = { page: page }; if (qstr) qs.q = qstr;
    call('GET', t.path, null, qs).then(function (d) {
      var rs = rows(d); var cols = t.cols;
      $('f-head').innerHTML = '<tr>' + cols.map(function (c) { return '<th>' + esc(c.replace(/_/g, ' ')) + '</th>'; }).join('') + '<th></th></tr>';
      $('f-rows').innerHTML = rs.length ? rs.map(function (r) {
        var acts = (t.actions || []).filter(function (a) { return !a.when || a.when(r); }).map(function (a, n) { return '<button class="btn" type="button" data-a="' + t.actions.indexOf(a) + '" data-id="' + esc(r.id) + '">' + esc(a.label) + '</button>'; }).join(' ') + (t.pdf ? ' <a class="btn" href="' + t.pdf(r.id) + '" target="_blank">PDF</a>' : '');
        return '<tr>' + cols.map(function (c) { return '<td>' + (c === 'status' ? pill(r.display_status || r[c]) : fmt(r[c], c)) + '</td>'; }).join('') + '<td>' + acts + '</td></tr>';
      }).join('') : '<tr><td colspan="' + (cols.length + 1) + '" class="muted">No records yet.</td></tr>';
      var tot = d && d.total, per = (d && d.per_page) || 20;
      $('f-pager').innerHTML = tot > per ? '<button class="btn" id="f-prev" type="button">Prev</button><span>Page ' + page + ' of ' + Math.ceil(tot / per) + '</span><button class="btn" id="f-next" type="button">Next</button>' : '';
      if ($('f-prev')) { $('f-prev').onclick = function () { if (page > 1) { page--; load(); } }; $('f-next').onclick = function () { if (page * per < tot) { page++; load(); } }; }
    }).catch(function (e) { $('f-rows').innerHTML = '<tr><td style="color:#9B1C1C">' + esc(e.message) + '</td></tr>'; });
  }
  $('f-rows').addEventListener('click', function (ev) {
    var b = ev.target.closest('button[data-a]'); if (!b) return; var a = cfg.tabs[cur].actions[+b.dataset.a], body = {};
    if (a.prompt) { var r = window.prompt(a.prompt); if (!r) return; body.reason = r; } else if (a.confirm && !window.confirm(a.label + ' this record?')) return;
    b.disabled = true;
    call('POST', a.path(b.dataset.id), body).then(function () { msg(a.label + ' completed.'); load(); }).catch(function (e) { msg(e.message, true); b.disabled = false; });
  });
  function tabs() { var t = cfg.tabs || []; $('f-tabs').innerHTML = t.length > 1 ? t.map(function (x, i) { return '<button class="btn' + (i === cur ? ' primary' : '') + '" type="button" data-t="' + i + '">' + esc(x.label) + '</button>'; }).join('') : ''; }
  $('f-tabs').addEventListener('click', function (ev) { var b = ev.target.closest('button[data-t]'); if (!b) return; cur = +b.dataset.t; page = 1; tabs(); load(); });
  $('f-filters').innerHTML = '<input id="f-q" placeholder="Search" style="padding:8px;min-width:220px"><button class="btn primary" id="f-go" type="button">Search</button>';
  $('f-go').onclick = function () { qstr = $('f-q').value.trim(); page = 1; load(); };
  var ex = (cfg.exports || (cfg.tabs && cfg.tabs[0] ? [] : [])).map(function (r) { return ['csv', 'xlsx', 'pdf'].map(function (f) { return '<a class="btn" href="' + API + '/export/' + r + '?format=' + f + '">' + esc(r) + ' .' + f + '</a>'; }).join(''); }).join('');
  $('f-actions').innerHTML = ex;
  tabs();
  if (cfg.dash) {
    $('f-filters').parentNode.parentNode.hidden = true;
    // Period filter: the API already scopes revenue, expenses and profit to from/to (receivables, payables, overdue and cash are always "as of now").
    var bar = document.createElement('div'); bar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px';
    bar.innerHTML = '<label class="muted" style="font-size:12px">From <input type="date" id="f-df" class="input" style="margin-left:4px"></label><label class="muted" style="font-size:12px">To <input type="date" id="f-dt" class="input" style="margin-left:4px"></label><button type="button" class="btn btn-primary" id="f-dapply">Apply</button><button type="button" class="btn" id="f-dreset">Reset</button>';
    $('f-kpis').parentNode.insertBefore(bar, $('f-kpis'));
    var loadDash = function () {
      var q = {}; var f = $('f-df').value, t = $('f-dt').value;
      if (f && t && f > t) { msg('"From" cannot be after "To".', true); return; }
      if (f) q.from = f; if (t) q.to = t;
      call('GET', '/dashboard', null, Object.keys(q).length ? q : null).then(function (d) { kpis(d.kpis); var a = d.alerts || []; msg(a.length ? a.map(function (x) { return x.title ? (x.title + (x.detail ? ' — ' + x.detail : '')) : String(x); }).join(' · ') : ''); }).catch(function (e) { msg(e.message, true); });
    };
    $('f-dapply').onclick = loadDash; $('f-dreset').onclick = function () { $('f-df').value = ''; $('f-dt').value = ''; loadDash(); };
    loadDash();
  }
  else { call('GET', '/dashboard').then(function (d) { kpis((d.kpis || []).slice(0, 6)); }).catch(function () {}); load(); }
})();
