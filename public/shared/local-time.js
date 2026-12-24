/* One display zone for every admin screen: the browser's local time. The server stores and returns UTC; a value without a zone is UTC. */
(function () {
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  function parse(v) {
    if (v == null || v === '') return null; if (v instanceof Date) return isNaN(v.getTime()) ? null : v; var s = String(v).trim();
    if (/^\d{4}-\d\d-\d\d$/.test(s)) return null;                       /* a calendar date has no zone */
    if (!/(Z|[+-]\d\d:?\d\d)$/i.test(s)) s = s.replace(' ', 'T') + 'Z';   /* naive server value = UTC */
    var d = new Date(s); return isNaN(d.getTime()) ? null : d;
  }
  function fmt(v, withSeconds) { var d = parse(v); if (!d) return v ? String(v).replace('T', ' ').slice(0, 16) : '\u2014'; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + (withSeconds ? ':' + p(d.getSeconds()) : ''); }
  window.AshiaTime = { parse: parse, fmt: fmt, zone: function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return 'local'; } } };
  function convert() { var els = document.querySelectorAll('[data-utc]'); for (var i = 0; i < els.length; i++) { var t = fmt(els[i].getAttribute('data-utc')); els[i].textContent = t; els[i].title = 'Local time (' + window.AshiaTime.zone() + ')'; } }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', convert); else convert();
})();
