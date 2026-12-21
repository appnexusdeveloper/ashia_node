import './bootstrap';
import { createIcons, icons } from 'lucide';
import Chart from 'chart.js/auto';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const safe = (fn) => { try { return fn(); } catch (e) { return null; } };

Chart.defaults.font.family = "'Inter','Segoe UI',sans-serif";
Chart.defaults.font.size = 12;
Chart.defaults.color = '#475569';

document.addEventListener('DOMContentLoaded', () => {
    createIcons({ icons });

    // ── persisted UI state
    if (safe(() => localStorage.getItem('ashia.collapsed')) === '1') document.body.classList.add('collapsed');
    const lang = safe(() => localStorage.getItem('ashia.lang')) || 'en';
    setLang(lang, false);

    $('#sb-toggle')?.addEventListener('click', () => {
        if (window.innerWidth < 1100) return document.body.classList.toggle('sb-open');
        document.body.classList.toggle('collapsed');
        safe(() => localStorage.setItem('ashia.collapsed', document.body.classList.contains('collapsed') ? '1' : '0'));
    });

    // ── mobile drawer: close on backdrop / link tap / Esc / resize
    const closeSb = () => document.body.classList.remove('sb-open');
    $('#sb-backdrop')?.addEventListener('click', closeSb);
    $$('.sidebar a').forEach((a) => a.addEventListener('click', closeSb));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSb(); });
    window.addEventListener('resize', () => { if (window.innerWidth >= 1100) closeSb(); });

    // ── sidebar accordion
    $$('.sb-item > button').forEach((b) => b.addEventListener('click', () => b.parentElement.classList.toggle('open')));
    $('.sb-item.active')?.scrollIntoView({ block: 'center' });

    $$('.sb-tg').forEach((b) => b.addEventListener('click', () => b.closest('.sb-top-wrap').classList.toggle('open')));

    // ── dropdowns
    $$('.dd > [data-dd]').forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        const dd = b.parentElement; const was = dd.classList.contains('open');
        $$('.dd.open').forEach((d) => d.classList.remove('open'));
        if (!was) dd.classList.add('open');
    }));
    document.addEventListener('click', () => $$('.dd.open').forEach((d) => d.classList.remove('open')));

    // ── language / RTL
    $$('[data-lang]').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.lang, true)));
    $('#fs')?.addEventListener('click', () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());

    // ── tabs (visual + row filter)
    $$('.tabs').forEach((t) => t.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.href) { location.href = b.dataset.href; return; }
        $$('button', t).forEach((x) => x.classList.remove('on')); b.classList.add('on');
        const card = t.closest('.card'); const key = b.textContent.trim().toLowerCase();
        if (card && card.querySelector('table.tbl') && t.dataset.filter !== undefined) {
            card._tab = key; card._page = 1; refreshTable(card);
        }
    }));

    // ── table search
    const PAGE = 10;
    function refreshTable(card) {
        if (card.hasAttribute('data-server')) return;   // filtering/paging is done by the server
        const q = ($('[data-search]', card)?.value || '').toLowerCase();
        const st = $('[data-f-status]', card)?.value || '';
        const dr = $('[data-f-date]', card)?.value || '';
        const tab = card._tab && card._tab !== 'all' ? card._tab : '';
        const now = Date.now(), day = 864e5;
        const rows = $$('tbody tr[data-row]', card);
        const hit = rows.filter((tr) => {
            if (q && !tr.textContent.toLowerCase().includes(q)) return false;
            if (tab && !tr.textContent.toLowerCase().includes(tab)) return false;
            if (st && tr.dataset.status !== st) return false;
            if (dr) {
                const d = Date.parse(tr.dataset.date); if (isNaN(d)) return false;
                if (dr === 'future') { if (d < now - day) return false; } else if (d > now + day || d < now - dr * day) return false;
            }
            return true;
        });
        const paged = card.hasAttribute('data-paged');
        const pages = paged ? Math.max(1, Math.ceil(hit.length / PAGE)) : 1;
        card._page = Math.min(card._page || 1, pages);
        const from = paged ? (card._page - 1) * PAGE : 0, to = paged ? from + PAGE : hit.length;
        rows.forEach((tr) => { tr.style.display = 'none'; });
        hit.slice(from, to).forEach((tr) => { tr.style.display = ''; });
        const nm = $('[data-nomatch]', card); if (nm) nm.hidden = !(rows.length && !hit.length);
        const info = $('[data-info]', card);
        if (info) info.textContent = `Showing ${hit.length ? from + 1 : 0}–${Math.min(to, hit.length)} of ${hit.length} records` + (hit.length !== rows.length ? ` (filtered from ${rows.length})` : '');
        const pg = $('[data-pager]', card);
        if (pg) { pg.hidden = pages < 2; $('[data-pg]', card).textContent = `Page ${card._page} of ${pages}`; $('[data-prev]', card).disabled = card._page <= 1; $('[data-next]', card).disabled = card._page >= pages; }
    }
    $$('.card').forEach((card) => {
        if (!$('tbody tr[data-row]', card) && !$('[data-nomatch]', card)) return;
        const go = () => { card._page = 1; refreshTable(card); };
        $('[data-search]', card)?.addEventListener('input', go);
        $$('[data-f-status],[data-f-date]', card).forEach((s) => s.addEventListener('change', go));
        $('[data-prev]', card)?.addEventListener('click', () => { card._page--; refreshTable(card); });
        $('[data-next]', card)?.addEventListener('click', () => { card._page++; refreshTable(card); });
        refreshTable(card);
    });
    $$('[data-checkall]').forEach((c) => c.addEventListener('change', () => $$('tbody .cb', c.closest('table')).forEach((x) => (x.checked = c.checked))));

    // ── CRUD modal (add / edit rows backed by the database)
    const openModal = (uid, vals, id) => {
        const m = document.getElementById(uid + '-modal'); if (!m) return;
        const f = $('form', m); const edit = !!id;
        f.action = edit ? `${f.dataset.update}/${id}` : f.dataset.store;
        $('[data-method]', f).value = edit ? 'PUT' : 'POST';
        $('[data-mtitle]', m).textContent = edit ? 'Edit Record' : 'Add New';
        $$('[data-col]', f).forEach((i) => {
            const v = edit ? (vals[i.dataset.col] ?? '') : '';
            // keep a record's current value selectable even if it is no longer in the dropdown list
            if (i.tagName === 'SELECT' && v !== '' && ![...i.options].some((o) => o.value === v)) i.add(new Option(v, v));
            i.value = v;
        });
        $$('[data-password]', f).forEach((i) => { i.value = ''; });
        m.hidden = false; $('[data-col]', f)?.focus();
    };
    document.addEventListener('click', (e) => {
        const a = e.target.closest('[data-add]'); if (a) return openModal(a.dataset.add, [], null);
        const ed = e.target.closest('[data-edit]'); if (ed) return openModal(ed.dataset.edit, JSON.parse(ed.dataset.vals || '[]'), ed.dataset.id);
        if (e.target.closest('[data-mclose]') || e.target.classList.contains('modal')) e.target.closest('.modal').hidden = true;
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.modal').forEach((m) => (m.hidden = true)); });
    // success toasts fade after 4s; errors stay 12s so they can be read, and any toast closes on click
    { const tt = $('#toast'); if (tt) { tt.style.cursor = 'pointer'; tt.title = 'Click to dismiss'; tt.addEventListener('click', () => tt.remove()); setTimeout(() => tt.remove(), tt.classList.contains('err') ? 12000 : 4000); } }

    // ── generic modal opener (info / profile edit)
    document.addEventListener('click', (e) => {
        const o = e.target.closest('[data-open-modal]'); if (!o) return;
        e.preventDefault(); const m = document.getElementById(o.dataset.openModal); if (m) { m.hidden = false; $('input', m)?.focus(); }
    });

    // ── toast + generic action buttons (logged in DB, CSV export, refresh, filters)
    const csrf = () => document.querySelector('meta[name=csrf-token]').content;
    const toast = (msg, err) => {
        $('#toast')?.remove();
        const t = document.createElement('div'); t.id = 'toast'; t.className = 'toast ' + (err ? 'err' : 'ok'); t.textContent = '✓ ' + msg;
        document.body.appendChild(t); setTimeout(() => t.remove(), 3500);
    };
    const exportCsv = (card) => {
        const tbl = $('table.tbl', card); if (!tbl) return false;
        const skip = [...$$('thead th', tbl)].findIndex((th) => th.textContent.trim() === 'Actions');
        const rows = [...$$('tr', tbl)].filter((r) => r.style.display !== 'none').map((r) => [...r.children].filter((_, i) => i !== skip).map((c) => '"' + c.textContent.replace(/\s+/g, ' ').trim().replace(/"/g, '""') + '"').join(','));
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + rows.join('\n')], { type: 'text/csv' }));
        a.download = (($('.card-h h3', card)?.textContent || 'export').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')) + '.csv'; a.click();
        return true;
    };
    document.addEventListener('click', (e) => {
        const row = e.target.closest('.tbl a.lk');
        if (row) {
            const edit = row.closest('tr')?.querySelector('[data-edit]');
            const href = row.getAttribute('href');
            if (edit) { e.preventDefault(); edit.click(); return; }       // editable table rows open their editor
            if (href && href !== '#') return;                              // a real link (e.g. dashboard Recent Shipments) just navigates
            e.preventDefault(); return;
        }
        const el = e.target.closest('.content .btn, .content a.link[href="#"], .content .state button');
        if (!el || el.closest('#hr-actions, #hr-body, #hr-modal, #iam-actions, #iam-body, #iam-modal') || el.closest('.modal') || el.type === 'submit' || el.closest('form') || el.hasAttribute('data-add') || el.closest('[data-own]') || el.hasAttribute('data-edit') || el.hasAttribute('data-open-modal') || el.hasAttribute('data-mclose') || el.hasAttribute('data-ops') || el.closest('#da-root') || el.closest('#pr-root, #pr-actions, #pr-body, #pr-modal, #qp-card, #cr-actions, #cr-body, #cr-modal')) return;
        if (el.tagName === 'A' && el.getAttribute('href') !== '#') return;
        e.preventDefault();
        const label = el.textContent.replace(/\s+/g, ' ').trim();
        if (/refresh|reload/i.test(label)) return location.reload();
        const card = el.closest('.card');
        if (/export|download|csv|xlsx|pdf/i.test(label)) {
            if (/pdf|print/i.test(label)) return window.print();            // browser "Save as PDF"
            const url = card?.dataset.exportUrl || $('#page-export')?.dataset.url;  // server-side CSV from the database
            if (url) { location.href = url; return toast(label + ' — download started'); }
        }
        if (/^filters?$/i.test(label) && card) { $('[data-search]', card)?.focus(); return toast('Use the search box or tabs to filter'); }
        if (/view all/i.test(label) && card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
        fetch(base + '/admin/action', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': csrf(), Accept: 'application/json' }, body: JSON.stringify({ label, page: location.pathname, context: $('h1')?.textContent.trim() }) })
            .then((r) => (r.ok ? toast(label + ' — recorded') : toast('Could not complete action', true))).catch(() => toast('Network error', true));
    });

    const base = (document.querySelector('meta[name=base-url]')?.content || '').replace(/\/$/, '');

    // ── persisted toggles
    $$('[data-toggle]').forEach((c) => c.addEventListener('change', () => {
        fetch(base + '/admin/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': document.querySelector('meta[name=csrf-token]').content, Accept: 'application/json' }, body: JSON.stringify({ key: c.dataset.toggle, value: c.checked }) });
    }));

    // ── password eye
    $$('[data-eye]').forEach((b) => b.addEventListener('click', () => {
        const i = b.parentElement.querySelector('input'); i.type = i.type === 'password' ? 'text' : 'password';
    }));

    // ── segmented
    $$('.seg').forEach((s) => s.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; $$('button', s).forEach((x) => x.classList.remove('on')); b.classList.add('on'); }));

    // ── OTP
    $$('.otp').forEach((o) => {
        const ins = $$('input', o);
        ins.forEach((i, idx) => {
            i.addEventListener('input', () => { i.value = i.value.replace(/\D/g, '').slice(0, 1); if (i.value && ins[idx + 1]) ins[idx + 1].focus(); });
            i.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !i.value && ins[idx - 1]) ins[idx - 1].focus(); });
        });
    });
    // resend countdown
    const rc = $('#resend'); if (rc) { let s = 59; const t = setInterval(() => { s--; rc.textContent = s > 0 ? `Resend Code (${s}s)` : 'Resend Code'; if (s <= 0) clearInterval(t); }, 1000); }

    // ── password strength
    $$('[data-strength]').forEach((i) => i.addEventListener('input', () => {
        const v = i.value; let s = 0; if (v.length >= 8) s++; if (/[A-Z]/.test(v) && /[a-z]/.test(v)) s++; if (/\d/.test(v)) s++; if (/[^A-Za-z0-9]/.test(v)) s++;
        const segs = $$('#strength i'); segs.forEach((x, n) => (x.style.background = n < s ? (s < 3 ? '#f59e0b' : '#22a559') : '#d9e2f1'));
        const l = $('#strength-label'); if (l) { l.textContent = ['Too short', 'Weak', 'Fair', 'Good', 'Strong Password'][s]; l.style.color = s < 3 ? '#d97706' : '#16a34a'; }
    }));

    // ── permission matrix role tabs: randomise ticks
    $$('[data-roletabs]').forEach((t) => t.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return; const n = b.textContent.length;
        $$('.mx tbody tr').forEach((tr, r) => $$('.cb', tr).forEach((c, k) => { c.checked = ((r * 7 + k * 3 + n) % 5) !== 0; }));
    }));

    // ── charts
    $$('canvas[data-chart]').forEach(drawChart);
});

function setLang(l, save) {
    const rtl = l === 'ar';
    document.documentElement.dir = rtl ? 'rtl' : 'ltr';
    document.documentElement.lang = l;
    const names = { en: 'English', fr: 'Français', ar: 'العربية' };
    $$('[data-lang-label]').forEach((e) => (e.textContent = names[l]));
    if (save) safe(() => localStorage.setItem('ashia.lang', l));
    $$('.dd.open').forEach((d) => d.classList.remove('open'));
}

function drawChart(el) {
    const cfg = JSON.parse(el.dataset.chart);
    const colors = ['#1765C0', '#F5B800', '#22A559', '#7C5CFC', '#E5484D'];
    const ctx = el.getContext('2d');
    const isLine = cfg.kind === 'line';
    const datasets = cfg.series.map((s, i) => {
        const c = colors[i % colors.length];
        if (isLine) {
            const g = ctx.createLinearGradient(0, 0, 0, el.height || 240);
            g.addColorStop(0, c + '55'); g.addColorStop(1, c + '05');
            return { label: s.name, data: s.data, borderColor: c, backgroundColor: g, fill: true, tension: 0.38, pointRadius: 3.5, pointBackgroundColor: c, pointBorderColor: '#fff', pointBorderWidth: 1.5, borderWidth: 2.5 };
        }
        return { label: s.name, data: s.data, backgroundColor: c, borderRadius: 6, maxBarThickness: 26 };
    });
    new Chart(el, {
        type: isLine ? 'line' : 'bar',
        data: { labels: cfg.labels, datasets },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { legend: { display: false }, tooltip: { backgroundColor: '#0f2a5c', padding: 10, cornerRadius: 8 } },
            scales: { x: { grid: { display: false }, border: { display: false } }, y: { beginAtZero: true, grid: { color: '#e8eef8' }, border: { display: false } } },
        },
    });
}

window.drawDonuts = () => {};
$$ && document.addEventListener('DOMContentLoaded', () => {
    $$('canvas[data-donut]').forEach((el) => {
        const cfg = JSON.parse(el.dataset.donut);
        new Chart(el, {
            type: 'doughnut',
            data: { labels: cfg.labels, datasets: [{ data: cfg.data, backgroundColor: cfg.colors, borderWidth: 3, borderColor: '#fff', hoverOffset: 4 }] },
            options: { responsive: true, maintainAspectRatio: false, cutout: '68%', plugins: { legend: { display: false }, tooltip: { backgroundColor: '#0f2a5c', cornerRadius: 8 } } },
        });
    });
});

// ── Loading state: disable submit + show spinner on every POST form (prevents double submits)
document.addEventListener('submit', (e) => {
    const f = e.target;
    if (!(f instanceof HTMLFormElement) || (f.method || '').toLowerCase() !== 'post' || e.defaultPrevented) return;
    if (f.dataset.busy) { e.preventDefault(); return; }
    f.dataset.busy = '1';
    const btns = e.submitter ? [e.submitter] : [...f.querySelectorAll('.btn-primary')];   // only the button that was pressed (not e.g. a Resend link inside the form)
    // show the spinner at once; a *named* submit button is disabled one tick later so its value is still sent
    btns.forEach((b) => { b.classList.add('is-loading'); b.name ? setTimeout(() => { b.disabled = true; }, 0) : (b.disabled = true); });
});
// back/forward cache: clear the busy state when the page is restored
window.addEventListener('pageshow', () => document.querySelectorAll('form[data-busy]').forEach((f) => {
    delete f.dataset.busy; f.querySelectorAll('.is-loading').forEach((b) => { b.classList.remove('is-loading'); b.disabled = false; });
}));


// ── global search (debounced, server-side, role-aware)
(() => {
    const inp = document.getElementById('gsearch'); const box = document.getElementById('gsearch-res');
    if (!inp || !box) return;
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    let timer; let seq = 0;
    const hide = () => { box.style.display = 'none'; };
    inp.addEventListener('input', () => {
        clearTimeout(timer); const q = inp.value.trim();
        if (q.length < 2) return hide();
        timer = setTimeout(async () => {
            const me = ++seq;
            try {
                const r = await fetch(inp.dataset.url + '?q=' + encodeURIComponent(q), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
                if (!r.ok || me !== seq) return;
                const rows = await r.json();
                box.innerHTML = rows.length ? rows.map((x) => `<a href="${esc(x.href)}" style="display:block;padding:9px 14px;border-bottom:1px solid #edf2fa"><b>${esc(x.title)}</b> <small style="color:var(--muted)">${esc(x.type)}</small><br><small style="color:var(--muted)">${esc(x.sub)}</small></a>`).join('') : '<div style="padding:14px;color:var(--muted)">No matches found.</div>';
                box.style.display = 'block';
            } catch (e) { hide(); }
        }, 250);
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('.tb-search')) hide(); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
})();
