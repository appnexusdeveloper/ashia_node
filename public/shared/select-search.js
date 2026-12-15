/* Adds a search box above every long <select> (countries, states, cities, banks...). Opt out with data-no-search. */
(function () {
  var MIN = 12;
  function enhance(sel) {
    if (sel.__ss || sel.multiple || sel.hasAttribute('data-no-search') || sel.options.length < MIN) return;
    sel.__ss = true;
    var box = document.createElement('input');
    box.type = 'search'; box.placeholder = 'Search…'; box.setAttribute('aria-label', 'Search options'); box.autocomplete = 'off';
    box.style.cssText = 'display:block;width:100%;box-sizing:border-box;margin-bottom:4px;padding:5px 8px;font-size:12.5px;border:1px solid #cfd8e6;border-radius:6px';
    sel.parentNode.insertBefore(box, sel);
    function filter() {
      var t = box.value.trim().toLowerCase(); var first = null;
      Array.prototype.forEach.call(sel.options, function (o) {
        var hit = !t || o.text.toLowerCase().indexOf(t) >= 0 || o.selected;
        o.hidden = !hit; o.style.display = hit ? '' : 'none'; if (hit && !first && o.value !== '') first = o;
      });
      if (t && first && sel.selectedOptions[0] && sel.selectedOptions[0].hidden) { sel.value = first.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    box.addEventListener('input', filter);
    box.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sel.dispatchEvent(new Event('change', { bubbles: true })); sel.focus(); } });
  }
  function scan(root) { (root.querySelectorAll ? root.querySelectorAll('select') : []).forEach(enhance); }
  function start() {
    scan(document);
    new MutationObserver(function (ms) {
      ms.forEach(function (m) { m.addedNodes.forEach(function (n) { if (n.nodeType === 1) { if (n.tagName === 'SELECT') enhance(n); else scan(n); } }); });
      scan(document);   // selects whose options are filled after insertion
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
