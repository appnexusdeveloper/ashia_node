/* Support & Claims admin UI. One script drives the 8 screens (cfg.kind). Every figure, list and form option comes from /admin/support-api; nothing is hardcoded. */
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s); const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const root = $('#sp-root'); const tok = root.getAttribute('data-token'); const cfg = JSON.parse(root.getAttribute('data-cfg')); const API = '/admin/support-api'; const PAGE = '/admin/support/' + cfg.screen;
  const can = (p) => (cfg.perms || []).indexOf(p) >= 0; let REF = {}; const QS = new URLSearchParams(location.search);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, c) => (v == null || v === '' ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }) + (c ? ' ' + c : ''));
  const dt = (v) => { if (!v) return '—'; const d = new Date(String(v).replace(' ', 'T').replace(/ \+00:00$/, 'Z')); return isNaN(d) ? esc(v) : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const day = (v) => { if (!v) return '—'; const d = new Date(String(v).replace(' ', 'T')); return isNaN(d) ? esc(v) : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); };
  const G = /^(Resolved|Closed|Approved|Paid|Settled|Delivered|Active|ok|Completed)$/, R = /^(Rejected|Cancelled|Failed|breached|Urgent|Overdue)$/, A = /^(Pending|New|Open|Draft|Processing|Evidence Required|Info Requested|warned|High|Reopened|Submitted|Unpaid|Pending Approval|Pending Customer Response|Pending Internal Response|Assessment Pending|Resolution Proposed)$/, P = /^(Under Investigation|In Progress|Assigned|Assessment Completed|Compensation Processing)$/;
  const pill = (t) => (t == null || t === '' ? '' : `<span class="sp-pill ${G.test(t) ? 'g' : R.test(t) ? 'r' : A.test(t) ? 'a' : P.test(t) ? 'p' : ''}">${esc(t)}</span>`);
  function api(method, url, body) {
    const fd = body instanceof FormData; const h = { accept: 'application/json', 'x-csrf-token': tok }; if (!fd) h['content-type'] = 'application/json';
    return fetch(API + url, { method, headers: h, body: body ? (fd ? body : JSON.stringify(body)) : undefined, credentials: 'same-origin' })
      .then((r) => r.json().then((j) => { j._s = r.status; return j; }, () => ({ success: false, message: 'Unexpected response (' + r.status + ').', _s: r.status })), () => ({ success: false, message: 'Network error. Check your connection.' }));
  }
  const qs = (o) => Object.keys(o).filter((k) => o[k] !== '' && o[k] != null).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(o[k])).join('&');
  const msg = (t, text) => { $('#sp-msg').innerHTML = text ? `<div class="sp-msg ${t}">${esc(text)}</div>` : ''; if (text && t === 'ok') setTimeout(() => { if ($('#sp-msg .ok')) $('#sp-msg').innerHTML = ''; }, 6000); };
  const errText = (j) => { let t = j.message || 'Request failed.'; if (j.errors) { const f = Object.keys(j.errors).map((k) => k + ': ' + [].concat(j.errors[k]).join(' ')); if (f.length && !/invalid/i.test(f[0])) t += ' ' + f.join('; '); else if (f.length) t += ' (' + f.join('; ') + ')'; } return t; };
  const modal = (title, html, w2) => { const s = w2 ? '2' : ''; $('#sp-mt' + s).textContent = title; $('#sp-mb' + s).innerHTML = html; $('#sp-modal' + s).hidden = false; };
  const closeM = (w2) => { const s = w2 ? '2' : ''; $('#sp-modal' + s).hidden = true; $('#sp-mb' + s).innerHTML = ''; if (!w2 && cfg.kind !== 'dashboard' && location.pathname !== PAGE) history.replaceState(null, '', PAGE + location.search); };
  $('#sp-mx').onclick = () => closeM(); $('#sp-mx2').onclick = () => closeM(true);
  const confirmBox = (text, ok) => { modal('Please confirm', `<p>${esc(text)}</p><div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn" type="button" id="sp-no">No</button><button class="btn btn-primary" type="button" id="sp-yes">Yes, continue</button></div>`, true); $('#sp-no').onclick = () => closeM(true); $('#sp-yes').onclick = () => { closeM(true); ok(); }; };

  /* ── form builder: spec item {n,l,t,o,r,lk,v,full,help}. t: text|textarea|select|number|date|datetime|lookup|file|checkbox ── */
  const optsOf = (o) => (typeof o === 'string' ? (REF[o] || []) : (o || [])).map((x) => (typeof x === 'object' ? x : { v: x, l: x }));
  function fieldHtml(f, vals) {
    const v = vals && vals[f.n] != null ? vals[f.n] : (f.v != null ? f.v : ''); const r = f.r ? ' <span class="req">*</span>' : ''; const id = 'f_' + f.n; const cl = f.full || f.t === 'textarea' ? ' class="full"' : '';
    let c; switch (f.t) {
      case 'textarea': c = `<textarea id="${id}" name="${f.n}" rows="3">${esc(v)}</textarea>`; break;
      case 'select': c = `<select id="${id}" name="${f.n}"><option value="">${f.r ? 'Select…' : '— None —'}</option>${optsOf(f.o).map((o) => `<option value="${esc(o.v)}"${String(o.v) === String(v) ? ' selected' : ''}>${esc(o.l)}</option>`).join('')}</select>`; break;
      case 'lookup': c = `<input id="${id}_t" list="${id}_l" autocomplete="off" placeholder="Type to search…" value="${esc(f.vl || '')}" data-lk="${f.lk}" data-for="${f.n}"><datalist id="${id}_l"></datalist><input type="hidden" id="${id}" name="${f.n}" value="${esc(v)}">`; break;
      case 'subcat': c = `<input id="${id}" name="${f.n}" list="${id}_l" autocomplete="off" value="${esc(v)}"><datalist id="${id}_l"></datalist>`; break;
      case 'file': c = `<input type="file" id="${id}" name="${f.n}" multiple>`; break;
      case 'checkbox': return `<label class="chk"><input type="checkbox" id="${id}" name="${f.n}" ${v ? 'checked' : ''}> ${esc(f.l)}</label>`;
      default: c = `<input id="${id}" name="${f.n}" type="${f.t === 'datetime' ? 'datetime-local' : (f.t || 'text')}" value="${esc(v)}"${f.t === 'number' ? ' step="any" min="0"' : ''}${f.max ? ` max="${f.max}"` : ''}>`;
    }
    return `<label${cl}>${esc(f.l)}${r}${c}<span class="sp-err" id="${id}_e"></span>${f.help ? `<small style="font-weight:400">${esc(f.help)}</small>` : ''}</label>`;
  }
  function wireSubcat(box) {
    const cat = $('#f_category', box); const sub = $('#f_subcategory_l', box); if (!cat || !sub) return;
    const fill = () => { const m = (window.__sp && window.__sp.ref().subcategories) || {}; sub.innerHTML = (m[cat.value] || []).map((x) => '<option value="' + esc(x) + '">').join(''); };
    cat.addEventListener('change', fill); fill();
  }
  function wireLookups(box, extra) {
    wireSubcat(box);
    $$('input[data-lk]', box).forEach((inp) => {
      const hid = $('#f_' + inp.getAttribute('data-for'), box); const dl = $('#' + inp.getAttribute('list'), box); let map = {}; let tm;
      const load = () => { const p = Object.assign({ q: inp.value }, (extra && extra(inp.getAttribute('data-for'), box)) || {}); api('GET', '/lookup/' + inp.getAttribute('data-lk') + '?' + qs(p)).then((j) => { map = {}; dl.innerHTML = ''; (j.data || []).forEach((x) => { map[x.label] = x; dl.insertAdjacentHTML('beforeend', `<option value="${esc(x.label)}"></option>`); }); }); };
      inp.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(load, 250); if (!inp.value) hid.value = ''; });
      inp.addEventListener('focus', load); inp.addEventListener('change', () => { const x = map[inp.value]; hid.value = x ? x.id : ''; hid._row = x || null; hid.dispatchEvent(new Event('change')); });
    });
  }
  /** Opens a form in the second modal. onSubmit(payload, formData) -> promise of api result. */
  /* escalation owner list follows the chosen level: only users whose role may own that level */
  function wireLevelOwner(box) {
    const lv = $('#f_level', box), ow = $('#f_to_user_id', box); if (!lv || !ow || !Array.isArray(REF.escalation_levels)) return;
    const all = Array.from(ow.options).map((o) => ({ v: o.value, t: o.textContent }));
    const apply = () => { const cfg = REF.escalation_levels.find((x) => String(x.level) === String(lv.value)); const roles = cfg && cfg.roles; const cur = ow.value;
      const ok = (id) => !id || !roles || (REF.agents || []).some((a) => String(a.id) === String(id) && roles.includes(a.role));
      ow.innerHTML = all.filter((o) => ok(o.v)).map((o) => `<option value="${esc(o.v)}">${esc(o.t)}</option>`).join(''); if (Array.from(ow.options).some((o) => o.value === cur)) ow.value = cur; };
    lv.addEventListener('change', apply); apply();
  }
  function form(title, spec, o) {
    o = o || {}; const hasFile = spec.some((f) => f.t === 'file');
    modal(title, `<form class="sp-f" id="sp-form" novalidate>${o.note ? `<div class="sp-note full">${esc(o.note)}</div>` : ''}${spec.map((f) => fieldHtml(f, o.vals)).join('')}<div class="full" style="grid-column:1/-1;display:flex;gap:8px;justify-content:flex-end;margin-top:6px"><button class="btn" type="button" id="sp-cancel">Cancel</button><button class="btn btn-primary" type="submit" id="sp-go">${esc(o.cta || 'Save')}</button></div></form>`, true);
    const box = $('#sp-mb2'); wireLookups(box, o.lkExtra); wireLevelOwner(box); $('#sp-cancel').onclick = () => closeM(true);
    $('#sp-form').onsubmit = (e) => {
      e.preventDefault(); $$('.sp-err', box).forEach((x) => { x.textContent = ''; }); const body = hasFile ? new FormData() : {}; let bad = false;
      spec.forEach((f) => { const el = $('#f_' + f.n, box); let v; if (f.t === 'checkbox') v = el.checked; else if (f.t === 'file') { Array.from(el.files).forEach((x) => body.append('files', x)); return; } else v = el.value;
        if (f.r && (v === '' || v == null)) { $('#f_' + f.n + '_e', box).textContent = 'Required.'; bad = true; }
        if (f.t === 'datetime' && v) v = new Date(v).toISOString(); if (hasFile) { if (v !== '' && v != null) body.append(f.n, v); } else body[f.n] = v; });
      if (bad) return; const btn = $('#sp-go'); btn.disabled = true; btn.textContent = 'Saving…';
      o.onSubmit(body).then((j) => { btn.disabled = false; btn.textContent = o.cta || 'Save'; if (j.success) { closeM(true); msg('ok', o.ok || 'Saved.'); if (o.done) o.done(j.data); } else { if (j.errors) Object.keys(j.errors).forEach((k) => { const e = $('#f_' + k + '_e', box); if (e) e.textContent = [].concat(j.errors[k]).join(' '); }); $('#sp-mb2').insertAdjacentHTML('afterbegin', `<div class="sp-msg err" id="sp-ferr">${esc(errText(j))}</div>`); setTimeout(() => { const x = $('#sp-ferr'); if (x) x.remove(); }, 8000); } });
    };
  }
  const refreshAfter = (fn) => (d) => { if (fn) fn(d); };

  /* ── tables ── */
  function table(cols, rows, onRow) {
    if (!rows.length) return '<div class="muted" style="padding:22px;text-align:center">No records match these filters.</div>';
    return `<div style="overflow:auto"><table class="sp-t" style="width:100%;border-collapse:collapse"><thead><tr>${cols.map((c) => `<th>${esc(c[0])}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr class="row" data-id="${r.id}">${cols.map((c) => `<td>${c[2] ? c[2](r) : esc(r[c[1]] == null ? '—' : r[c[1]])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  function pager(meta, go) { if (!meta || meta.last_page <= 1) return `<div class="sp-pg"><span class="muted">${meta ? meta.total : 0} record(s)</span></div>`; return `<div class="sp-pg"><span class="muted">${meta.total} record(s) — page ${meta.page} of ${meta.last_page}</span><button class="btn" data-pg="${meta.page - 1}" ${meta.page <= 1 ? 'disabled' : ''}>Prev</button><button class="btn" data-pg="${meta.page + 1}" ${meta.page >= meta.last_page ? 'disabled' : ''}>Next</button></div>`; }

  /* ── dashboard ── */
  const bars = (list, cls) => { const max = Math.max(1, ...list.map((x) => x.value)); return list.length ? list.slice(0, 10).map((x) => `<div class="sp-bar"><span class="l" title="${esc(x.label)}">${esc(x.label)}</span><i class="${cls || ''}" style="width:${Math.max(2, 180 * x.value / max)}px"></i><span class="v">${x.value}</span></div>`).join('') : '<div class="muted">No data for these filters.</div>'; };
  const trend = (rows) => { const w = 560, h = 110, n = rows.length; const peak = Math.max(0, ...rows.map((r) => Math.max(r.created, r.resolved))); const max = Math.max(1, peak); const pt = (k) => rows.map((r, i) => `${(i * (w - 20) / Math.max(1, n - 1) + 10).toFixed(1)},${(h - 14 - (r[k] / max) * (h - 28)).toFixed(1)}`).join(' ');
    return `<svg class="sp-trend" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="#1765C0" stroke-width="2" points="${pt('created')}"/><polyline fill="none" stroke="#F5B800" stroke-width="2" points="${pt('resolved')}"/></svg><div class="muted" style="font-size:11.5px"><span style="color:#1765C0">■</span> Created <span style="color:#d49a00;margin-left:8px">■</span> Resolved · peak ${peak} · ${esc(rows[0].label)} → ${esc(rows[n - 1].label)}</div>`; };
  const card = (t, inner, extra) => `<div class="card"><div class="card-h" style="padding:12px 16px;font-weight:700;display:flex;justify-content:space-between">${esc(t)}${extra || ''}</div><div class="card-b" style="padding:12px 16px">${inner}</div></div>`;
  const F = { from: '', to: '', branch_id: '', agent_id: '', ticket_type: '', priority: '', status: '', customer_id: '', transporter_id: '', driver_id: '' };
  async function dashboard() {
    const body = $('#sp-body'); const f = Object.assign({}, F); QS.forEach((v, k) => { if (k in f) f[k] = v; });
    const j = await api('GET', '/dashboard?' + qs(f)); if (!j.success) { body.innerHTML = `<div class="card"><div class="card-b sp-msg err">${esc(errText(j))}</div></div>`; return; }
    const d = j.data; const vals = Object.assign({}, f);
    const filters = `<form class="sp-tools" id="sp-dfilter"><input type="date" name="from" value="${esc(f.from)}" title="From"><input type="date" name="to" value="${esc(f.to)}" title="To">
      <select name="branch_id"><option value="">All branches</option>${REF.branches.map((b) => `<option value="${b.id}"${String(b.id) === f.branch_id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
      <select name="agent_id"><option value="">All agents</option>${REF.agents.map((b) => `<option value="${b.id}"${String(b.id) === f.agent_id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
      <select name="ticket_type"><option value="">All ticket types</option>${['customer', 'transporter', 'driver'].map((x) => `<option value="${x}"${x === f.ticket_type ? ' selected' : ''}>${x[0].toUpperCase() + x.slice(1)}</option>`).join('')}</select>
      <select name="priority"><option value="">Any priority</option>${REF.priorities.map((x) => `<option${x === f.priority ? ' selected' : ''}>${x}</option>`).join('')}</select>
      <select name="status"><option value="">Any status</option>${REF.ticket_statuses.map((x) => `<option${x === f.status ? ' selected' : ''}>${x}</option>`).join('')}</select>
      <input id="dl_c" list="dl_cl" placeholder="Customer…" data-lk="customers" data-for="customer_id" style="width:150px"><datalist id="dl_cl"></datalist><input type="hidden" id="f_customer_id" name="customer_id" value="${esc(f.customer_id)}">
      <input id="dl_t" list="dl_tl" placeholder="Transporter…" data-lk="transporters" data-for="transporter_id" style="width:150px"><datalist id="dl_tl"></datalist><input type="hidden" id="f_transporter_id" name="transporter_id" value="${esc(f.transporter_id)}">
      <input id="dl_d" list="dl_dl" placeholder="Driver…" data-lk="drivers" data-for="driver_id" style="width:130px"><datalist id="dl_dl"></datalist><input type="hidden" id="f_driver_id" name="driver_id" value="${esc(f.driver_id)}">
      <button class="btn btn-primary" type="submit">Apply</button><button class="btn" type="button" id="sp-dreset">Reset</button></form>`;
    const kp = d.kpis.map((k) => `<button class="sp-kpi ${k.tone || ''}" data-k="${esc(k.key)}"><b>${k.value == null ? '—' : esc(k.value)}${k.value != null && k.unit ? ` <small>${esc(k.unit)}</small>` : ''}</b><small>${esc(k.label)}</small></button>`).join('');
    const ch = d.charts; const cl = ch.claims; const rf = ch.refunds;
    body.innerHTML = filters + `<div class="sp-kpis">${kp}</div><div id="sp-drill"></div><div class="sp-grid">
      ${card('Tickets by Category', bars(ch.by_category))}${card('Tickets by Priority', bars(ch.by_priority))}${card('Tickets by Status', bars(ch.by_status))}${card('Tickets by Source', bars(ch.by_source))}${card('Tickets by Branch', bars(ch.by_branch))}${card('Tickets by Support Agent', bars(ch.by_agent))}${card('Customer vs Transporter vs Driver', bars(ch.by_party))}
      ${card('Daily Ticket Trend (30 days)', trend(ch.daily))}${card('Monthly Ticket Trend (12 months)', trend(ch.monthly))}
      ${card('SLA Breaches by Category', ch.sla_breach.by_category.length ? ch.sla_breach.by_category.slice(0, 8).map((x) => `<div class="sp-bar"><span class="l">${esc(x.label)}</span><i class="r" style="width:${Math.max(2, 150 * x.breached / Math.max(1, x.total))}px"></i><span class="v">${x.breached} / ${x.total}</span></div>`).join('') : '<div class="muted">No tickets.</div>', '<button class="btn" id="sp-sla">SLA report</button>')}
      ${card('Resolution Time', bars(ch.resolution_time, 'y'))}${card('Damage & Loss Claims by Type', cl.by_type.length ? cl.by_type.map((x) => `<div class="sp-bar"><span class="l">${esc(x.label)}</span><span class="v">${x.count} claim(s) · requested ${money(x.requested)} · approved ${money(x.approved)}</span></div>`).join('') : '<div class="muted">No claims.</div>')}
      ${card('Refunds & Compensation', rf.by_type.length ? rf.by_type.map((x) => `<div class="sp-bar"><span class="l">${esc(x.label)}</span><span class="v">${x.count} · requested ${money(x.requested)} · approved ${money(x.approved)} · paid ${money(x.paid)}</span></div>`).join('') : '<div class="muted">No requests.</div>')}</div>`;
    const sel = [['dl_c', 'Customer', vals.customer_name], ['dl_t', 'Transporter'], ['dl_d', 'Driver']]; void sel; wireLookups(body);
    $('#sp-dfilter').onsubmit = (e) => { e.preventDefault(); const o = {}; new FormData(e.target).forEach((v, k) => { if (v) o[k] = v; }); history.replaceState(null, '', PAGE + (Object.keys(o).length ? '?' + qs(o) : '')); QS.forEach((_, k) => QS.delete(k)); Object.keys(o).forEach((k) => QS.set(k, o[k])); dashboard(); };
    $('#sp-dreset').onclick = () => { history.replaceState(null, '', PAGE); QS.forEach((_, k) => QS.delete(k)); dashboard(); };
    $('#sp-sla').onclick = slaReport;
    $$('.sp-kpi', body).forEach((b) => { b.onclick = () => { const k = d.kpis.find((x) => x.key === b.getAttribute('data-k')); if (k.link) { location.href = k.link; return; } if (k.drill && k.drill.type === 'sla') return slaReport(); drill(k, f); }; });
  }
  async function drill(k, f) {
    const box = $('#sp-drill'); box.innerHTML = '<div class="card"><div class="card-b">Loading…</div></div>'; const base = Object.assign({}, f, { agent_id: undefined, assignee_id: f.agent_id, ticket_type: undefined, party_type: f.ticket_type }, k.drill.params || {}); const pg = 1;
    const run = async (page) => { const j = await api('GET', '/dashboard/tickets?' + qs(Object.assign({}, base, { page: page, per_page: 10 }))); if (!j.success) { box.innerHTML = `<div class="sp-msg err">${esc(errText(j))}</div>`; return; }
      box.innerHTML = card(k.label + ' — ' + j.data.meta.total + ' ticket(s)', table(TCOLS('all'), j.data.items) + pager(j.data.meta), '<button class="btn" id="sp-dclose">Close</button>'); $('#sp-dclose').onclick = () => { box.innerHTML = ''; };
      $$('tr.row', box).forEach((r) => { r.onclick = () => { const t = j.data.items.find((x) => String(x.id) === r.getAttribute('data-id')); location.href = '/admin/support/' + t.party_type + '-tickets/' + t.id; }; }); $$('[data-pg]', box).forEach((b) => { b.onclick = () => run(Number(b.getAttribute('data-pg'))); }); box.scrollIntoView({ behavior: 'smooth' }); };
    run(pg);
  }
  async function slaReport() {
    const f = {}; QS.forEach((v, k) => { f[k] = v; }); const j = await api('GET', '/dashboard/sla?' + qs(f)); if (!j.success) return msg('err', errText(j)); const d = j.data;
    const tbl = (rows) => `<div style="overflow:auto"><table class="sp-t" style="width:100%"><thead><tr><th>Group</th><th>Tickets</th><th>Resolved</th><th>Breached</th><th>Overdue</th><th>Escalated</th><th>Avg 1st response (min)</th><th>Avg resolution (h)</th><th>1st-resp. SLA</th><th>Resolution SLA</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.total}</td><td>${r.resolved}</td><td>${r.breached}</td><td>${r.overdue}</td><td>${r.escalated}</td><td>${r.avg_first_response_min == null ? '—' : r.avg_first_response_min}</td><td>${r.avg_resolution_h == null ? '—' : r.avg_resolution_h}</td><td>${r.first_response_compliance == null ? '—' : r.first_response_compliance + '%'}</td><td>${r.resolution_compliance == null ? '—' : r.resolution_compliance + '%'}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No tickets.</td></tr>'}</tbody></table></div>`;
    modal('SLA performance report', `<p class="muted">${d.total} ticket(s) in scope · escalations: ${d.escalations.total} total, ${d.escalations.open} open, ${d.escalations.breached} breached (levels 2/3/4: ${d.escalations.by_level.map((x) => x.count).join(' / ')})</p><h4>By category</h4>${tbl(d.by_category)}<h4>By priority</h4>${tbl(d.by_priority)}<h4>By ticket type</h4>${tbl(d.by_party)}<div style="margin-top:10px">${can('export') ? '<a class="btn" href="' + API + '/dashboard/export">Export dashboard CSV</a>' : ''}</div>`);
  }

  /* ── lists ── */
  const TCOLS = (party) => [['Ticket', 'number', (r) => `<b>${esc(r.number)}</b>${r.is_emergency ? ' <span class="sp-pill r">EMERGENCY</span>' : ''}`], ['Subject', 'subject', (r) => esc(String(r.subject || '').slice(0, 60))], [party === 'driver' ? 'Driver' : party === 'transporter' ? 'Transporter' : party === 'all' ? 'From' : 'Customer', 'party_name', (r) => esc((party === 'all' ? r.party_type + ': ' : '') + (r.party_name || '—'))], ['Category', 'category'], ['Priority', 'priority', (r) => pill(r.priority)], ['Status', 'status', (r) => pill(r.status) + (Number(r.escalation_level) > 1 ? ` <span class="sp-pill r">L${r.escalation_level}</span>` : '')], ['Agent', 'assignee_name', (r) => esc(r.assignee_name || 'Unassigned')], ['Due', 'due_at', (r) => dt(r.due_at) + (r.overdue ? ' ' + pill('Overdue') : '')], ['SLA', 'sla_state', (r) => pill(r.sla_state)]];
  const KINDS = {
    customer: { path: '/customer-tickets', cols: () => TCOLS('customer'), one: 'ticket', label: 'Ticket', q: 'Search ticket, subject, customer, shipment…', status: 'ticket_statuses', newBtn: 'New Ticket', perm: 'ticket_create', export: 'customer_tickets', extra: ['priority', 'category', 'assignee_id', 'branch_id'] },
    transporter: { path: '/transporter-tickets', cols: () => TCOLS('transporter'), one: 'ticket', label: 'Ticket', q: 'Search ticket, subject, transporter, shipment…', status: 'ticket_statuses', newBtn: 'New Ticket', perm: 'ticket_create', export: 'transporter_tickets', extra: ['priority', 'category', 'assignee_id', 'branch_id'] },
    driver: { path: '/driver-tickets', cols: () => TCOLS('driver'), one: 'ticket', label: 'Ticket', q: 'Search ticket, subject, driver, shipment…', status: 'ticket_statuses', newBtn: 'New Ticket', perm: 'ticket_create', export: 'driver_tickets', extra: ['priority', 'category', 'assignee_id', 'branch_id'], emergency: true },
    complaints: { path: '/shipment-complaints', one: 'complaint', label: 'Complaint', q: 'Search complaint, shipment, customer…', status: 'complaint_statuses', newBtn: 'Log Complaint', perm: 'complaint_manage', export: 'complaints', extra: ['priority', 'category', 'owner_id', 'branch_id'],
      cols: () => [['Complaint', 'number', (r) => `<b>${esc(r.number)}</b>`], ['Customer', 'customer_name'], ['Shipment', 'shipment_number'], ['Category', 'category'], ['Priority', 'priority', (r) => pill(r.priority)], ['Status', 'status', (r) => pill(r.status)], ['Investigator', 'owner_name', (r) => esc(r.owner_name || 'Unassigned')], ['Raised', 'raised_on', (r) => day(r.raised_on)]] },
    claims: { path: '/claims', one: 'claim', label: 'Claim', q: 'Search claim, shipment, customer…', status: 'claim_statuses', newBtn: 'New Claim', perm: 'claim_manage', export: 'claims', extra: ['type', 'investigator_id', 'branch_id'],
      cols: () => [['Claim', 'number', (r) => `<b>${esc(r.number)}</b>`], ['Customer', 'customer_name'], ['Shipment', 'shipment_number'], ['Type', 'type'], ['Requested', 'claimed', (r) => money(r.claimed, r.currency)], ['Approved', 'approved_amount', (r) => money(r.approved_amount, r.currency)], ['Status', 'status', (r) => pill(r.status)], ['Investigator', 'investigator_name', (r) => esc(r.investigator_name || '—')], ['Settlement', 'settlement_status'], ['Created', 'created_at', (r) => day(r.created_at)]] },
    refunds: { path: '/refund-compensation', one: 'refund', label: 'Request', q: 'Search request, customer, claim, invoice, reference…', status: 'refund_statuses', newBtn: 'New Refund / Compensation', perm: 'refund_create', export: 'refund_compensation', extra: ['type', 'kind', 'payment_status'],
      cols: () => [['Request', 'number', (r) => `<b>${esc(r.number)}</b>`], ['Type', 'type'], ['Customer', 'customer_name'], ['Claim', 'claim_number', (r) => esc(r.claim_number || '—')], ['Invoice', 'invoice_number', (r) => esc(r.invoice_number || '—')], ['Requested', 'requested_amount', (r) => money(r.requested_amount, r.currency)], ['Approved', 'approved_amount', (r) => money(r.approved_amount, r.currency)], ['Status', 'status', (r) => pill(r.status)], ['Payment', 'payment_status', (r) => pill(r.payment_status)], ['Reference', 'settlement_ref', (r) => esc(r.settlement_ref || '—')]] },
    escalations: { path: '/escalations', one: 'escalation', label: 'Escalation', q: 'Search escalation, ticket, complaint, claim, reason…', status: 'escalation_statuses', newBtn: 'Escalate Case', perm: 'escalation_manage', export: 'escalations', extra: ['level', 'priority', 'to_user_id'],
      cols: () => [['Escalation', 'number', (r) => `<b>${esc(r.number)}</b>${r.auto ? ' <span class="sp-pill">auto</span>' : ''}`], ['Case', 'ticket_number', (r) => esc(r.ticket_number || r.complaint_number || r.claim_number || '—')], ['Level', 'level', (r) => 'L' + r.level], ['Reason', 'reason', (r) => esc(String(r.reason).slice(0, 50))], ['Owner', 'to_name', (r) => esc(r.to_name || 'Unassigned')], ['Priority', 'priority', (r) => pill(r.priority)], ['Status', 'status', (r) => pill(r.status) + (r.overdue ? ' ' + pill('Overdue') : '')], ['Target', 'resolution_target_at', (r) => dt(r.resolution_target_at)]] },
  };
  const EXTRA = { priority: ['Any priority', 'priorities'], category: ['Any category', null], assignee_id: ['Any agent', 'agents'], owner_id: ['Any investigator', 'agents'], investigator_id: ['Any investigator', 'agents'], to_user_id: ['Any owner', 'agents'], branch_id: ['Any branch', 'branches'], type: ['Any type', null], kind: ['Any kind', 'kinds'], payment_status: ['Any payment status', ['Unpaid', 'Processing', 'Paid', 'Failed']], level: ['Any level', [2, 3, 4]] };
  const state = {}; let lastList = null;
  async function list() {
    const K = KINDS[cfg.kind]; const body = $('#sp-body'); const st = state[cfg.kind] = state[cfg.kind] || { page: 1, sort: '', dir: 'desc', f: {} }; QS.forEach((v, k) => { if (!(k in st.f)) st.f[k] = v; });
    const opt = (list0) => optsOf(list0).map((o) => `<option value="${esc(o.v)}"${String(o.v) === String(cur) ? ' selected' : ''}>${esc(o.l)}</option>`).join(''); let cur = '';
    const sel = (name, lbl, items) => { cur = st.f[name] || ''; return `<select data-f="${name}"><option value="">${lbl}</option>${items.map((o) => `<option value="${esc(o.v)}"${String(o.v) === String(cur) ? ' selected' : ''}>${esc(o.l)}</option>`).join('')}</select>`; };
    const catItems = cfg.kind === 'customer' || cfg.kind === 'transporter' || cfg.kind === 'driver' ? REF.categories[cfg.kind] : (cfg.kind === 'complaints' ? REF.complaint_categories : []); const typeItems = cfg.kind === 'claims' ? REF.claim_types : REF.refund_types;
    const dataFor = (n) => { if (n === 'category') return catItems; if (n === 'type') return typeItems; const e = EXTRA[n][1]; if (Array.isArray(e)) return e; return n.match(/assignee|owner|investigator|to_user/) ? REF.agents.map((a) => ({ v: a.id, l: a.name })) : n === 'branch_id' ? REF.branches.map((a) => ({ v: a.id, l: a.name })) : REF[e]; };
    const norm = (arr) => (arr || []).map((x) => (typeof x === 'object' ? x : { v: x, l: x }));
    body.innerHTML = `<div class="sp-tools" id="sp-filters"><input type="search" id="sp-q" placeholder="${esc(K.q)}" value="${esc(st.f.q || '')}" style="min-width:260px">${sel('status', 'Any status', norm(REF[K.status]))}${K.extra.map((n) => sel(n, EXTRA[n][0], norm(dataFor(n)))).join('')}<input type="date" data-f="from" value="${esc(st.f.from || '')}" title="From"><input type="date" data-f="to" value="${esc(st.f.to || '')}" title="To">
      ${cfg.kind.match(/customer|transporter|driver/) ? `<label style="font-size:13px"><input type="checkbox" data-f="overdue" value="1" ${st.f.overdue === '1' ? 'checked' : ''}> Overdue</label><label style="font-size:13px"><input type="checkbox" data-f="escalated" value="1" ${st.f.escalated === '1' ? 'checked' : ''}> Escalated</label><label style="font-size:13px"><input type="checkbox" data-f="unassigned" value="1" ${st.f.unassigned === '1' ? 'checked' : ''}> Unassigned</label>` : ''}
      <select id="sp-sort"><option value="">Newest first</option><option value="created_at|asc"${st.sort === 'created_at|asc' ? ' selected' : ''}>Oldest first</option>${cfg.kind.match(/customer|transporter|driver/) ? '<option value="due_at|asc">Due soonest</option><option value="priority|desc">Priority</option>' : ''}<option value="status|asc">Status</option></select>
      <button class="btn" id="sp-clear">Clear</button>${K.export && can('export') ? `<a class="btn" id="sp-csv" href="#">CSV</a><a class="btn" id="sp-pdf" href="#">PDF</a>` : ''}</div><div id="sp-list"><div class="card"><div class="card-b">Loading…</div></div></div>`;
    const params = () => { const p = Object.assign({}, st.f, { page: st.page, per_page: 15 }); if (st.sort) { const s = st.sort.split('|'); p.sort = s[0]; p.dir = s[1]; } return p; };
    const run = async () => { const box = $('#sp-list'); box.innerHTML = '<div class="card"><div class="card-b">Loading…</div></div>'; const j = await api('GET', K.path + '?' + qs(params())); if (!j.success) { box.innerHTML = `<div class="sp-msg err">${esc(errText(j))}</div>`; return; } lastList = j.data;
      box.innerHTML = `<div class="card"><div class="card-b" style="padding:6px 8px">${table(K.cols(), j.data.items)}${pager(j.data.meta)}</div></div>`; $$('tr.row', box).forEach((r) => { r.onclick = () => openDetail(r.getAttribute('data-id')); }); $$('[data-pg]', box).forEach((b) => { b.onclick = () => { st.page = Number(b.getAttribute('data-pg')); run(); }; }); };
    let tm; $('#sp-q').oninput = (e) => { clearTimeout(tm); tm = setTimeout(() => { st.f.q = e.target.value; st.page = 1; run(); }, 300); };
    $$('[data-f]', body).forEach((el) => { el.onchange = () => { const v = el.type === 'checkbox' ? (el.checked ? el.value : '') : el.value; if (v) st.f[el.getAttribute('data-f')] = v; else delete st.f[el.getAttribute('data-f')]; st.page = 1; run(); }; });
    $('#sp-sort').onchange = (e) => { st.sort = e.target.value; run(); }; $('#sp-clear').onclick = () => { st.f = {}; st.page = 1; st.sort = ''; QS.forEach((_, k) => QS.delete(k)); history.replaceState(null, '', PAGE); list(); };
    if ($('#sp-csv')) { const ex = (fmt) => (e) => { e.preventDefault(); location.href = API + '/export/' + K.export + '?' + qs(Object.assign({}, params(), { format: fmt, page: 1, per_page: 5000 })); }; $('#sp-csv').onclick = ex('csv'); $('#sp-pdf').onclick = ex('pdf'); }
    refresh = run; await run();
  }
  let refresh = () => {};

  /* ── create forms ── */
  const agentsOpt = () => REF.agents.map((a) => ({ v: a.id, l: `${a.name} (${a.role.replace(/_/g, ' ')})` })); const branchesOpt = () => REF.branches.map((a) => ({ v: a.id, l: a.name }));
  const lk = (n, l, t, r, o) => Object.assign({ n, l, t: 'lookup', lk: t, r }, o || {});
  function createForm() {
    const K = KINDS[cfg.kind]; const party = cfg.kind; let spec; let title = 'New ' + K.label; const custParams = (n, box) => { const c = $('#f_customer_id', box); return c && c.value ? { customer_id: c.value } : {}; };
    const tf = (extra) => [{ n: 'subject', l: 'Subject', r: 1, full: 1 }, { n: 'category', l: 'Issue category', t: 'select', o: REF.categories[party].map((x) => ({ v: x, l: x })), r: 1 }, { n: 'priority', l: 'Priority', t: 'select', o: REF.priorities.map((x) => ({ v: x, l: x })), v: 'Medium' }, { n: 'description', l: 'Description', t: 'textarea', r: 1, full: 1 }].concat(extra || []);
    const tail = [{ n: 'assignee_id', l: 'Assigned support agent', t: 'select', o: agentsOpt() }, { n: 'branch_id', l: 'Branch', t: 'select', o: branchesOpt() }, { n: 'department', l: 'Support department', t: 'select', o: REF.departments.map((x) => ({ v: x, l: x })) }, { n: 'files', l: 'Attachments / evidence', t: 'file', full: 1 }];
    if (party === 'customer') spec = [lk('customer_id', 'Customer', 'customers', 1)].concat(tf([{ n: 'subcategory', l: 'Issue subcategory', t: 'subcat' }, { n: 'source', l: 'Ticket source', t: 'select', o: REF.sources.map((x) => ({ v: x, l: x })), v: 'Phone' }, { n: 'contact_method', l: 'Preferred contact method', t: 'select', o: REF.contact_methods.map((x) => ({ v: x, l: x })) }, lk('booking_id', 'Booking reference', 'bookings'), lk('shipment_id', 'Shipment reference', 'shipments'), lk('invoice_id', 'Invoice reference', 'invoices')]), tail);
    else if (party === 'transporter') spec = [lk('transporter_id', 'Transporter', 'transporters', 1), { n: 'contact_person', l: 'Contact person' }, { n: 'contract_ref', l: 'Contract reference' }].concat(tf([{ n: 'subcategory', l: 'Issue subcategory', t: 'subcat' }, lk('booking_id', 'Booking reference', 'bookings'), lk('shipment_id', 'Shipment reference', 'shipments'), lk('vehicle_id', 'Vehicle reference', 'vehicles')]).concat([]), tail);
    else if (party === 'driver') spec = [lk('driver_id', 'Driver', 'drivers', 1)].concat(tf([{ n: 'subcategory', l: 'Issue subcategory', t: 'subcat' }, { n: 'incident_at', l: 'Incident date', t: 'datetime' }, { n: 'incident_location', l: 'Incident location' }, lk('vehicle_id', 'Vehicle reference', 'vehicles'), lk('shipment_id', 'Shipment reference', 'shipments'), lk('booking_id', 'Booking reference', 'bookings'), lk('dispatch_id', 'Trip (assigned shipment & vehicle)', 'trips'), { n: 'is_emergency', l: 'Emergency — route through the emergency process', t: 'checkbox' }]), tail);
    else if (party === 'complaints') { title = 'Log shipment complaint'; spec = [lk('shipment_id', 'Shipment (tracking number)', 'shipments', 1, { help: 'Booking and customer are taken from the shipment.' }), { n: 'category', l: 'Complaint category', t: 'select', o: REF.complaint_categories.map((x) => ({ v: x, l: x })), r: 1 }, { n: 'priority', l: 'Priority', t: 'select', o: REF.priorities.map((x) => ({ v: x, l: x })), v: 'Medium' }, { n: 'reported_by', l: 'Reported by' }, { n: 'owner_id', l: 'Assigned investigator', t: 'select', o: agentsOpt() }, { n: 'source', l: 'Source', t: 'select', o: REF.sources.map((x) => ({ v: x, l: x })), v: 'Phone' }, { n: 'description', l: 'Complaint description', t: 'textarea', r: 1, full: 1 }, { n: 'files', l: 'Evidence attachments', t: 'file', full: 1 }]; }
    else if (party === 'claims') { title = 'New damage / loss claim'; spec = [lk('shipment_id', 'Shipment', 'shipments', 1, { help: 'Must be a dispatched shipment.' }), { n: 'type', l: 'Claim type', t: 'select', o: REF.claim_types.map((x) => ({ v: x, l: x })), r: 1 }, { n: 'incident_date', l: 'Incident date', t: 'date', max: new Date().toISOString().slice(0, 10) }, { n: 'incident_location', l: 'Incident location' }, { n: 'cargo_value', l: 'Cargo value', t: 'number' }, { n: 'declared_value', l: 'Declared shipment value', t: 'number' }, { n: 'damaged_qty', l: 'Damaged quantity', t: 'number' }, { n: 'missing_qty', l: 'Missing quantity', t: 'number' }, { n: 'requested_compensation', l: 'Requested compensation', t: 'number', r: 1 }, { n: 'investigator_id', l: 'Assigned investigator', t: 'select', o: agentsOpt() }, { n: 'cargo_description', l: 'Cargo description', t: 'textarea', full: 1 }, { n: 'description', l: 'Claim description', t: 'textarea', r: 1, full: 1 }, { n: 'files', l: 'Photos, videos, inspection report, proof of value', t: 'file', full: 1 }]; }
    else if (party === 'refunds') { title = 'New refund / compensation request'; spec = [{ n: 'type', l: 'Request type', t: 'select', o: REF.refund_types.map((x) => ({ v: x, l: x })), r: 1 }, lk('claim_id', 'Claim reference', 'claims'), lk('complaint_id', 'Complaint reference', 'complaints'), lk('invoice_id', 'Invoice reference', 'invoices', 0, { help: 'Required for refunds.' }), lk('shipment_id', 'Shipment reference', 'shipments'), { n: 'requested_amount', l: 'Requested amount', t: 'number', help: 'Leave empty for a full refund (uses the paid, not-yet-refunded amount).' }, { n: 'currency', l: 'Currency', v: 'XAF' }, { n: 'reason', l: 'Reason', t: 'textarea', r: 1, full: 1 }, { n: 'evidence_notes', l: 'Supporting evidence notes', t: 'textarea', full: 1 }]; }
    else if (party === 'escalations') { title = 'Escalate a case'; spec = [{ n: 'case_kind', l: 'Case type', t: 'select', o: [{ v: 'ticket', l: 'Support ticket' }, { v: 'complaint', l: 'Shipment complaint' }, { v: 'claim', l: 'Damage / loss claim' }], r: 1, v: 'ticket' }, lk('case_id', 'Case', 'tickets', 1), { n: 'level', l: 'Escalation level', t: 'select', o: (REF.escalation_levels || []).filter((l) => l.level > 1).map((l) => ({ v: l.level, l: `Level ${l.level}: ${l.name}` })), help: 'Leave empty for the next level.' }, { n: 'to_user_id', l: 'Escalate to', t: 'select', o: agentsOpt(), help: 'Leave empty to auto-assign by level.' }, { n: 'department', l: 'Escalated department', t: 'select', o: REF.departments.map((x) => ({ v: x, l: x })) }, { n: 'priority', l: 'Priority', t: 'select', o: REF.priorities.map((x) => ({ v: x, l: x })) }, { n: 'resolution_target_at', l: 'Resolution target', t: 'datetime' }, { n: 'reason', l: 'Escalation reason', t: 'textarea', r: 1, full: 1 }, { n: 'notes', l: 'Escalation notes', t: 'textarea', full: 1 }]; }
    form(title, spec, { cta: 'Create', ok: K.label + ' created.', lkExtra: (n, box) => { if (cfg.kind === 'escalations' && n === 'case_id') { const k = $('#f_case_kind', box).value; const inp = $('#f_case_id_t', box); inp.setAttribute('data-lk', k === 'ticket' ? 'tickets' : k === 'complaint' ? 'complaints' : 'claims'); return {}; } if (cfg.kind === 'transporter' || cfg.kind === 'driver') { const pid = $('#f_' + cfg.kind + '_id', box); return pid && pid.value ? { [cfg.kind + '_id']: pid.value } : {}; } return ['customer', 'refunds', 'claims'].includes(cfg.kind) || cfg.kind === 'complaints' ? custParams(n, box) : {}; },
      onSubmit: (b) => { if (cfg.kind === 'escalations') { const kind = b.case_kind; delete b.case_kind; b[kind + '_id'] = b.case_id; delete b.case_id; }
        if (b instanceof FormData) { for (const k of ['assignee_id', 'owner_id', 'investigator_id']) { /* optional selects are only appended when chosen */ } } return api('POST', K.path, b); },
      done: (d) => { refresh(); openDetail(d[K.one === 'refund' ? 'refund' : K.one === 'ticket' ? 'ticket' : K.one === 'complaint' ? 'complaint' : K.one === 'claim' ? 'claim' : 'escalation'].id); } });
    const setLk = (n, id, label) => { const h = $('#f_' + n); const t = $('#f_' + n + '_t'); if (h) h.value = id || ''; if (t) t.value = label || ''; };
    const f = (n) => $('#f_' + n); const clr = (...ns) => ns.forEach((n) => setLk(n, '', ''));
    if (party === 'transporter' && f('transporter_id')) f('transporter_id').addEventListener('change', () => { const r = f('transporter_id')._row; clr('shipment_id', 'booking_id', 'vehicle_id'); if (r && f('contact_person') && !f('contact_person').value) f('contact_person').value = r.contact_person || ''; });
    if (party === 'driver' && f('driver_id')) {
      f('driver_id').addEventListener('change', async () => { clr('shipment_id', 'booking_id', 'vehicle_id', 'dispatch_id'); const id = f('driver_id').value; if (!id) return; const j = await api('GET', '/lookup/trips?driver_id=' + id); const t = (j.data || [])[0]; if (t) { setLk('vehicle_id', t.vehicle_id, t.plate || ''); } });
      f('dispatch_id').addEventListener('change', () => { const r = f('dispatch_id')._row; if (r) { setLk('shipment_id', r.shipment_id, r.shipment_number); if (r.vehicle_id) setLk('vehicle_id', r.vehicle_id, r.plate || ''); } });
    }
    if (party === 'transporter' && f('shipment_id')) f('shipment_id').addEventListener('change', () => { const r = f('shipment_id')._row; if (r && r.booking_id) setLk('booking_id', r.booking_id, ''); });
    const kindSel = $('#f_case_kind'); if (kindSel) kindSel.onchange = () => { $('#f_case_id').value = ''; $('#f_case_id_t').value = ''; };
  }
  window.__spInit = true;
  window.__sp = { form, api, modal, msg, pill, esc, dt, day, money, table, closeM, can, ref: () => REF, cfg, KINDS, openDetail: (id) => openDetail(id), refresh: () => refresh(), errText, qs, confirmBox, lk, agentsOpt, branchesOpt, optsOf };

  /* detail + actions are in support-detail.js (loaded next) */
  function openDetail(id) { if (window.__spDetail) return window.__spDetail(id); }

  async function boot() {
    const j = await api('GET', '/reference'); if (!j.success) { $('#sp-body').innerHTML = `<div class="card"><div class="card-b sp-msg err">${esc(errText(j))}</div></div>`; return; } REF = j.data;
    const K = KINDS[cfg.kind]; const bar = $('#sp-actions');
    if (cfg.kind === 'dashboard') { bar.innerHTML = (can('ticket_create') ? '<a class="btn btn-primary" href="/admin/support/customer-tickets?new=1">New Ticket</a>' : '') + (can('export') ? `<a class="btn" href="${API}/dashboard/export">Export CSV</a>` : ''); await dashboard(); return; }
    if (K && K.newBtn && can(K.perm)) { bar.innerHTML = `<button class="btn btn-primary" id="sp-new">${esc(K.newBtn)}</button>`; $('#sp-new').onclick = createForm; }
    if (cfg.kind === 'escalations' && can('settings')) { bar.insertAdjacentHTML('beforeend', '<button class="btn" id="sp-cfgbtn">SLA & Escalation Settings</button>'); $('#sp-cfgbtn').onclick = () => window.__spSettings && window.__spSettings(); }
    if (cfg.kind === 'escalations') bar.insertAdjacentHTML('beforeend', '<button class="btn" id="sp-slabtn">SLA Report</button>'), ($('#sp-slabtn').onclick = slaReport);
    await list(); if (cfg.open) openDetail(cfg.open); if (QS.get('new') === '1' && K && can(K.perm)) createForm();
  }
  boot();
})();
