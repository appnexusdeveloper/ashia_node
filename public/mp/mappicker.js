/* Admin map picker (item 123): MapPicker.open({lat, lng, query, title}, function (r) {...}) opens a search + pin dialog.
 * r = { lat, lng, address, city, state, country, country_code, postal_code }. Uses the Google Maps JS API with the admin key
 * from <meta name="gmaps-key"> only to draw the map; search and address lookup go through the server's /api/maps (Geocoding API, no Places API needed); without a key it explains that the point can still be typed in as latitude / longitude. */
(function () {
  'use strict';
  var loading = null;
  function key() { var m = document.querySelector('meta[name="gmaps-key"]'); return m ? m.content : ''; }
  function load() {
    if (window.google && window.google.maps && window.google.maps.Map) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise(function (res, rej) { window.__mpReady = res; var s = document.createElement('script'); s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(key()) + '&callback=__mpReady'; s.async = true; s.onerror = function () { loading = null; rej(new Error('Google Maps could not be loaded.')); }; document.head.appendChild(s); });
    return loading;
  }
  function comp(list, type, short) { for (var i = 0; i < (list || []).length; i++) if (list[i].types.indexOf(type) >= 0) return short ? list[i].short_name : list[i].long_name; return ''; }
  function open(o, cb) {
    o = o || {};
    var back = document.createElement('div'); back.style.cssText = 'position:fixed;inset:0;background:rgba(15,30,60,.55);z-index:9999;display:flex;align-items:center;justify-content:center';
    var box = document.createElement('div'); box.style.cssText = 'background:#fff;border-radius:14px;width:min(820px,94vw);max-height:92vh;display:flex;flex-direction:column;overflow:hidden';
    box.innerHTML = '<div style="padding:14px 18px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e3e9f2"><b>' + (o.title || 'Pick a point on the map') + '</b><button type="button" class="btn" data-x>Close</button></div>' +
      '<div style="padding:10px 18px;display:flex;gap:8px"><input data-q placeholder="Search an address, place or city, then press Enter" style="flex:1;padding:9px 11px;border:1px solid #cfd8e6;border-radius:8px"><button type="button" class="btn" data-s>Search</button></div><div data-res style="padding:0 18px"></div>' +
      '<div data-map style="height:380px;margin:0 18px;border-radius:10px;background:#eaf1fa"></div>' +
      '<div style="padding:12px 18px;display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap"><small data-info style="color:#55657f">Click the map or drag the pin to set the point.</small><span><button type="button" class="btn btn-primary" data-ok disabled>Use this point</button></span></div>';
    back.appendChild(box); document.body.appendChild(back);
    var close = function () { if (back.parentNode) back.parentNode.removeChild(back); };
    box.querySelector('[data-x]').onclick = close; back.addEventListener('mousedown', function (e) { if (e.target === back) close(); });
    var info = box.querySelector('[data-info]'), ok = box.querySelector('[data-ok]'), pick = null;
    if (!key()) { info.textContent = 'Google Maps is not configured on this server. Type the latitude and longitude into the form instead.'; box.querySelector('[data-map]').style.display = 'none'; box.querySelector('[data-q]').style.display = 'none'; return; }
    load().then(function () {
      var g = window.google.maps, start = (isFinite(o.lat) && isFinite(o.lng) && o.lat !== null && o.lng !== null && (o.lat || o.lng)) ? { lat: +o.lat, lng: +o.lng } : { lat: 20.5937, lng: 78.9629 };
      var map = new g.Map(box.querySelector('[data-map]'), { center: start, zoom: start.lat === 20.5937 ? 5 : 15, mapTypeControl: false, streetViewControl: false }), marker = new g.Marker({ map: map, draggable: true, position: start, visible: !(start.lat === 20.5937) });
      var resBox = box.querySelector('[data-res]');
      function fromResult(pos, r) { var c = r.address_components || []; return { lat: +(+pos.lat).toFixed(7), lng: +(+pos.lng).toFixed(7), address: r.formatted_address || '', city: comp(c, 'locality') || comp(c, 'administrative_area_level_2') || comp(c, 'sublocality'), state: comp(c, 'administrative_area_level_1'), country: comp(c, 'country'), country_code: comp(c, 'country', true), postal_code: comp(c, 'postal_code') }; }
      function set(pos, found) {
        marker.setPosition(pos); marker.setVisible(true); map.panTo(pos); resBox.innerHTML = '';
        var done = function (r) { pick = r ? fromResult(pos, r) : { lat: +(+pos.lat).toFixed(7), lng: +(+pos.lng).toFixed(7), address: '', city: '', state: '', country: '', country_code: '', postal_code: '' }; info.textContent = (pick.address ? pick.address + '  ' : 'Point set ') + '(' + pick.lat + ', ' + pick.lng + ')'; ok.disabled = false; };
        if (found) return done(found);
        info.textContent = 'Finding the address…';
        fetch('/api/maps/reverse?lat=' + pos.lat + '&lng=' + pos.lng, { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) { done(j && j.data && j.data.results && j.data.results[0]); }).catch(function () { done(null); });
      }
      map.addListener('click', function (e) { set({ lat: e.latLng.lat(), lng: e.latLng.lng() }); });
      marker.addListener('dragend', function (e) { set({ lat: e.latLng.lat(), lng: e.latLng.lng() }); });
      var qi = box.querySelector('[data-q]');
      function search() {
        var v = qi.value.trim(); if (!v) return; resBox.innerHTML = '<small>Searching…</small>';
        fetch('/api/maps/geocode?address=' + encodeURIComponent(v), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
          var all = (j && j.data && j.data.results || []), fine = all.filter(function (x) { return !(x.types && x.types.indexOf('country') > -1); }), list = (fine.length ? fine : all).slice(0, 5);   // drop country-only matches (e.g. a stray "Cameroon") when real places were found if (!list.length) { resBox.innerHTML = '<small style="color:#c0392b">' + ((j && j.message) || 'No match. Try a nearby place, or click the map.') + '</small>'; return; }
          resBox.innerHTML = list.map(function (x, i) { return '<div data-i="' + i + '" style="padding:6px 8px;border:1px solid #e3e9f2;border-radius:8px;margin-bottom:4px;cursor:pointer;font-size:13px">' + x.formatted_address.replace(/</g, '&lt;') + '</div>'; }).join('');
          [].forEach.call(resBox.querySelectorAll('[data-i]'), function (d) { d.onclick = function () { var x = list[+d.dataset.i], loc = x.geometry.location; map.setZoom(16); set({ lat: loc.lat, lng: loc.lng }, x); }; });
        }).catch(function () { resBox.innerHTML = '<small style="color:#c0392b">Search is unavailable. Click the map to place the pin.</small>'; });
      }
      box.querySelector('[data-s]').onclick = search; qi.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); search(); } });
      if (o.query) qi.value = o.query;
      ok.onclick = function () { if (pick) { close(); if (cb) cb(pick); } };
    }).catch(function (e) { info.textContent = e.message; });
  }
  window.MapPicker = { open: open };
})();
