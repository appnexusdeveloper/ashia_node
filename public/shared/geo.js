/* Global Country > State/Region > City cascade. Auto-enhances any group of fields named
   [prefix.|prefix_]country / state / city inside one form (inputs get a searchable datalist, selects are re-filled).
   Opt out with data-geo-skip on the field or a parent. Data: /api/locations/*. */
(function () {
  var API = '/api/locations', cache = {}, uid = 0;
  var RX = /^(.*?)[._\-\[]?(country|state|city)\]?$/i;
  var norm = function (v) { return String(v == null ? '' : v).trim().toLowerCase(); };
  var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); };
  function get(url) {
    return cache[url] || (cache[url] = fetch(url, { credentials: 'same-origin' }).then(function (r) { return r.json(); })
      .then(function (j) { return j.data || []; }).catch(function () { delete cache[url]; return []; }));
  }
  var find = function (list, v) { v = norm(v); return v ? list.filter(function (x) { return norm(x.name) === v || (x.code && norm(x.code) === v); })[0] : null; };
  function setOpts(el, list, ph, other) {
    if (el.tagName === 'SELECT') {
      var cur = el.value;
      el.innerHTML = '<option value="">' + esc(ph) + '</option>' + list.map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('') + (other ? '<option value="__other">Other (type manually)…</option>' : '');
      if (cur && !list.some(function (x) { return x.name === cur; })) el.insertAdjacentHTML('afterbegin', '<option value="' + esc(cur) + '">' + esc(cur) + '</option>');
      el.value = cur;
    } else {
      if (!el._geoDl) { el._geoDl = document.createElement('datalist'); el._geoDl.id = 'geo-dl-' + (++uid); el.insertAdjacentElement('afterend', el._geoDl); el.setAttribute('list', el._geoDl.id); el.autocomplete = 'off'; }
      el._geoDl.innerHTML = list.map(function (x) { return '<option value="' + esc(x.name) + '">'; }).join('');
      el.placeholder = ph;
    }
  }
  function setState(el, disabled) { el.disabled = disabled; if (disabled) el.value = ''; }

  function toSelect(el) {
    if (!el || el.tagName === 'SELECT') return el;
    var s = document.createElement('select');
    ['name', 'id', 'class', 'style', 'required', 'disabled', 'title', 'aria-label'].forEach(function (a) { if (el.hasAttribute(a)) s.setAttribute(a, el.getAttribute(a)); });
    for (var k in el.dataset) s.dataset[k] = el.dataset[k];
    s.innerHTML = '<option value="">Select</option>';
    if (el.value) { s.insertAdjacentHTML('beforeend', '<option value="' + esc(el.value) + '">' + esc(el.value) + '</option>'); s.value = el.value; }
    el.replaceWith(s); if (el._geoDl) el._geoDl.remove(); s._geo = 1; return s;
  }
  function init(g) {
    g.country = toSelect(g.country); g.state = toSelect(g.state); g.city = toSelect(g.city); g.els = [g.country, g.state, g.city].filter(Boolean);

    var C = g.country, S = g.state, T = g.city, countries = [], states = [], seq = 0, last = {};
    function sync(restore) {
      var n = ++seq;
      var cc = find(countries, C.value);
      if (cc && C.value !== cc.name) C.value = cc.name;
      var legacy = !cc && !!C.value;                      // saved free-text country we cannot match: keep data editable
      last = { c: C.value, s: S ? S.value : '', t: T ? T.value : '' };
      var pS = cc && S ? get(API + '/states?country_code=' + cc.code) : Promise.resolve([]);
      return pS.then(function (list) {
        if (n !== seq) return;
        states = list;
        if (S) {
          if (!restore) S.value = '';
          setOpts(S, states, 'Select State/Region', !!cc);
          setState(S, !cc && !legacy);
        }
        var sc = S ? find(states, S.value) : null;
        if (sc && S.value !== sc.name) S.value = sc.name;
        if (!T) return;
        if (!restore) T.value = '';
        var q = cc && sc ? API + '/cities?country_code=' + cc.code + '&state_code=' + encodeURIComponent(sc.code)
          : cc && (!S || !states.length) ? API + '/cities?country_code=' + cc.code : null;
        return (q ? get(q) : Promise.resolve([])).then(function (cl) {
          if (n !== seq) return;
          setOpts(T, cl, 'Select City', !!q);
          setState(T, !q && !legacy && !(S && S.value));
          last.s = S ? S.value : ''; last.t = T.value;
        });
      });
    }
    function onParent(el, reset) {                         // exact match / cleared / blur-validated change
      return function (e) {
        if (e.type === 'input' && el.value && !find(el === C ? countries : states, el.value)) return;
        if (el === C && C.value === last.c) return validate(el);
        if (el === S && S.value === last.s) return validate(el);
        validate(el); reset();
      };
    }
    function validate(el) {                                // never keep a value that is not in the loaded list
      var list = el === C ? countries : el === S ? states : null;
      if (list && list.length && el.value && !find(list, el.value) && el.tagName !== 'SELECT') el.value = '';
    }
    get(API + '/countries').then(function (list) {
      if (!list.length) return;
      countries = list; setOpts(C, countries, 'Select Country');
      sync(true);
      [S, T].forEach(function (el) { if (el) el.addEventListener('change', function () {
        if (el.value !== '__other') return;
        var v = (window.prompt('Enter ' + (el === S ? 'state / region' : 'city') + ' name') || '').trim();
        el.value = ''; if (v) { el.insertAdjacentHTML('afterbegin', '<option value="' + esc(v) + '">' + esc(v) + '</option>'); el.value = v; }
      }); });
      var ev = ['change', 'input'];
      ev.forEach(function (t) {
        C.addEventListener(t, onParent(C, function () { sync(false); }));
        if (S) S.addEventListener(t, onParent(S, function () { sync(true).then(function () { if (T) { T.value = ''; } }); }));
      });
      if (S) S.addEventListener('change', function () { if (T && S.value !== last.s) { T.value = ''; } });
      if (T) T.addEventListener('change', function () { var l = T._geoDl ? [].map.call(T._geoDl.options, function (o) { return o.value; }) : []; if (l.length && T.value && l.map(norm).indexOf(norm(T.value)) < 0 && T.tagName !== 'SELECT') T.value = ''; });
      // value set by app code after render (edit forms): re-sync when the user touches any field of the group
      g.els.forEach(function (el) { el.addEventListener('focusin', function () { if (C.value !== last.c || (S && S.value !== last.s)) sync(true); }); });
    });
  }

  function skip(el) {
    if (el._geo || el.onchange || el.closest('[data-geo],[data-geo-skip]') || el.hasAttribute('data-geo-skip')) return true;
    if (el.tagName === 'SELECT' && el.options.length && /^(all|any)\b/i.test(el.options[0].text.trim())) return true;   // filter bars
    return false;
  }
  function scan(root) {
    var all = (root || document).querySelectorAll('input[name],select[name]'), groups = new Map();
    [].forEach.call(all, function (el) {
      var m = RX.exec(el.name); if (!m || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio' || skip(el)) return;
      var box = el.closest('form') || el.closest('[role=dialog],.modal') || document.body;
      var key = m[1].toLowerCase(), gm = groups.get(box) || groups.set(box, {}).get(box);
      (gm[key] = gm[key] || {})[m[2].toLowerCase()] = el;
    });
    groups.forEach(function (gm) {
      Object.keys(gm).forEach(function (k) {
        var g = gm[k]; if (!g.country) return;
        g.els = [g.country, g.state, g.city].filter(Boolean); g.els.forEach(function (e) { e._geo = 1; });
        init(g);
      });
    });
  }
  var t; function later() { clearTimeout(t); t = setTimeout(scan, 60); }
  document.addEventListener('DOMContentLoaded', function () { scan(); new MutationObserver(later).observe(document.body, { childList: true, subtree: true }); });
  window.AshiaGeo = { scan: scan };
})();
