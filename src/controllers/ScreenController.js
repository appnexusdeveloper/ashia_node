'use strict';
/** Port of app/Http/Controllers/ScreenController.php */
const Portal = require('../support/Portal');
const registry = require('../routes/registry');
const { abort_unless } = require('../utils/HttpError');

class ScreenController {
  static async module(req, res) {
    const module = req.params.module;
    abort_unless(await Portal.module(module), 404);
    return res.redirect(registry.route('screen', [module, await Portal.firstScreen(module)], true, req));
  }

  /** Shipment create / edit / detail pages (same SPA as the list screens; data comes from /admin/shipments-api). */
  static async shipmentPage(req, res, next, mode) {
    const Ship = require('../services/ShipmentOps'); if (!require('../support/Access').can(req.user, 'shipments')) return res.status(403).render('auth/denied', { code: 403 }); const id = req.params.id || null;
    if (id) { try { await Ship.exists(id); } catch (e) { return next(e.status === 404 ? new (require('../utils/HttpError').HttpError)(404, 'Shipment not found') : e); } }
    const slug = mode === 'detail' ? 'shipment-details' : 'all-shipments'; const m = await Portal.module('shipments'); const s = await Portal.screen('shipments', slug);
    return res.render('screens/shipments', { module: 'shipments', mod: m, slug, screen: s, dash: null, mode, sid: id });
  }

  static async marketplacePage(req, res, next, mode) {
    if (!require('../support/Access').can(req.user, 'marketplace')) return res.status(403).render('auth/denied', { code: 403 });
    const { HttpError } = require('../utils/HttpError'); const slug = { load: 'available-loads', edit: 'create-load', award: 'load-awards' }[mode];
    const table = { load: 'marketplace_loads', edit: 'marketplace_loads', award: 'marketplace_awards' }[mode];
    const row = await require('../models').sequelize.query(`SELECT id FROM ${table} WHERE id = :i`, { replacements: { i: req.params.id }, type: 'SELECT' });
    if (!row.length) return next(new HttpError(404, mode === 'award' ? 'Award not found' : 'Load not found'));
    const m = await Portal.module('marketplace'); const s = await Portal.screen('marketplace', slug);
    return res.render('screens/marketplace', { module: 'marketplace', mod: m, slug, screen: s, dash: null, mode, sid: req.params.id, auth_user: req.user });
  }

  static async intlPage(req, res, next, mode) {
    const { HttpError } = require('../utils/HttpError'); const I = require('../services/IntlFreight');
    if (!I.canView(req.user)) return res.status(403).render('auth/denied', { code: 403 });
    const slug = req.params.slug || req.params.screen; const id = req.params.id; const key = I.SLUG_RESOURCE[slug];
    const m = await Portal.module('international'); const s = await Portal.screen('international', slug);
    if (!m || !s) return next(new HttpError(404, 'Page not found'));
    if (slug === 'air-freight' && mode === 'list') return res.render('screens/air-freight', { module: 'international', mod: m, slug, screen: s, dash: null });
    if (mode !== 'list') {
      if (!key || slug === 'intl-overview') return next(new HttpError(404, 'Page not found'));
      if (id) { const row = await require('../models').sequelize.query('SELECT id FROM ' + require('../support/IntlConfig').R[key].table + ' WHERE id = :i', { replacements: { i: /^\d+$/.test(id) ? id : 0 }, type: 'SELECT' }); if (!row.length) return next(new HttpError(404, 'Record not found')); }
    }
    const sea_summary = slug === 'sea-ports' && mode === 'list' ? await I.seaSummary() : null;
    return res.render('screens/international', { module: 'international', mod: m, slug, screen: s, dash: null, mode, sid: id || null, auth_user: req.user, sea_summary });
  }

  static async bookingPage(req, res, next, mode) {
    const Bk = require('../services/BookingOps'); const { HttpError } = require('../utils/HttpError');
    if (!require('../support/Access').can(req.user, 'bookings')) return res.status(403).render('auth/denied', { code: 403 }); const id = req.params.id;
    try { await Bk.exists(id); } catch (e) { return next(e.status === 404 ? new HttpError(404, 'Booking not found') : e); }
    const slug = mode === 'detail' ? 'booking-details' : 'create-booking'; const m = await Portal.module('bookings'); const s = await Portal.screen('bookings', slug);
    return res.render('screens/bookings', { module: 'bookings', mod: m, slug, screen: s, dash: null, mode, sid: id });
  }

  static async iePage(req, res, next, mode) {
    const { HttpError } = require('../utils/HttpError'); const Access = require('../support/Access');
    if (!Access.can(req.user, 'trade')) return res.status(403).render('auth/denied', { code: 403 });
    if (!/^[0-9]+$/.test(req.params.id)) return next(new HttpError(404, 'Page not found'));
    const { sequelize } = require('../models'); const tbl = mode === 'order' ? 'trade_orders' : 'shipments';
    const [row] = await sequelize.query('SELECT id FROM ' + tbl + ' WHERE id = :i AND deleted_at IS NULL', { replacements: { i: req.params.id }, type: 'SELECT' });
    if (!row) return next(new HttpError(404, mode === 'order' ? 'Order not found' : 'Shipment not found'));
    const m = await Portal.module('trade'); const slug = mode === 'order' ? 'import-orders' : 'ie-shipments'; const s = await Portal.screen('trade', slug);
    return res.render('screens/ie', { module: 'trade', mod: m, slug, screen: s, dash: null, mode, sid: req.params.id });
  }

  /** Customers & Corporate create / edit / detail pages (same SPA as the list screens; data comes from /admin/customers-api). */
  static async customersPage(req, res, next, mode) {
    const { HttpError } = require('../utils/HttpError'); const slug = req.params.slug; const id = req.params.id || null;
    if (!require('../support/Access').can(req.user, 'customers')) return res.status(403).render('auth/denied', { code: 403 });
    const m = await Portal.module('customers'); const s = await Portal.screen('customers', slug); if (!m || !s) return next(new HttpError(404, 'Page not found'));
    const CREATE = ['customer-directory', 'customer-profile', 'corporate-directory', 'customer-app-requests']; const EDIT = ['customer-directory', 'customer-profile', 'corporate-directory'];
    if (mode === 'new' && !CREATE.includes(slug)) return next(new HttpError(404, 'Page not found'));
    if (mode === 'edit' && !EDIT.includes(slug)) return next(new HttpError(404, 'Page not found'));
    if (id) {
      if (!/^[0-9]+$/.test(id)) return next(new HttpError(404, 'Page not found'));
      const { sequelize } = require('../models'); const type = { 'customer-profile': 'Individual', 'corporate-directory': 'Corporate', 'corporate-details': 'Corporate' }[slug];
      const [row] = slug === 'customer-app-requests' ? await sequelize.query('SELECT id FROM customer_requests WHERE id = :i AND deleted_at IS NULL', { replacements: { i: id }, type: 'SELECT' })
        : await sequelize.query('SELECT id FROM customers WHERE id = :i AND deleted_at IS NULL' + (type ? ' AND customer_type = :t' : ''), { replacements: { i: id, t: type }, type: 'SELECT' });
      if (!row) return next(new HttpError(404, slug === 'customer-app-requests' ? 'Request not found' : 'Customer not found'));
    }
    return res.render('screens/customers', { module: 'customers', mod: m, slug, screen: s, dash: null, mode, sid: id, auth_user: req.user });
  }

  /** Branches & Regions detail page (same SPA as the list screens; data comes from /admin/branches-api). */
  static async branchPage(req, res, next) {
    const { HttpError } = require('../utils/HttpError'); const id = req.params.id;
    if (!require('../support/Access').can(req.user, 'branches')) return res.status(403).render('auth/denied', { code: 403 });
    if (!/^\d+$/.test(String(id))) return next(new HttpError(404, 'Branch not found'));
    const m = await Portal.module('branches'); const s = await Portal.screen('branches', 'branch-directory'); if (!m || !s) return next(new HttpError(404, 'Not found'));
    const [row] = await require('../models').sequelize.query('SELECT id, name FROM branches WHERE id = :i AND deleted_at IS NULL', { replacements: { i: id }, type: 'SELECT' });
    if (!row) return next(new HttpError(404, 'Branch not found'));
    try { await require('../services/BranchOps').canSeeBranch(req.user, id); } catch (e) { return res.status(403).render('auth/denied', { code: 403 }); }
    return res.render('screens/branches', { module: 'branches', mod: m, slug: 'branch-directory', screen: { ...s, title: row.name }, dash: null, sid: row.id });
  }

  static async fleetPage(req, res, next) {
    const { HttpError } = require('../utils/HttpError'); const id = req.params.id;
    if (!/^\d+$/.test(String(id))) return next(new HttpError(404, 'Vehicle not found'));
    const m = await Portal.module('fleet'); const s = await Portal.screen('fleet', 'all-vehicles'); if (!m || !s) return next(new HttpError(404, 'Not found'));
    const [row] = await require('../models').sequelize.query('SELECT id, plate FROM vehicles WHERE id = :i AND deleted_at IS NULL', { replacements: { i: id }, type: 'SELECT' });
    if (!row) return next(new HttpError(404, 'Vehicle not found'));
    return res.render('screens/vehicles', { module: 'fleet', mod: m, slug: 'all-vehicles', screen: { ...s, title: 'Vehicle ' + row.plate }, dash: null, sid: row.id });
  }

  /** New international booking, opened inside the International Freight menu (same booking wizard as Bookings & Requests). */
  static async intlNewBooking(req, res, next) {
    if (!require('../support/Access').can(req.user, 'bookings')) return res.status(403).render('auth/denied', { code: 403 });
    const m = await Portal.module('international'); const s = await Portal.screen('bookings', 'international-booking');
    if (!m || !s) return next(new HttpError(404, 'Page not found'));
    return res.render('screens/bookings', { module: 'international', mod: m, slug: 'international-booking', screen: { ...s, title: 'New International Booking' }, dash: null, mode: 'list', sid: null });
  }

  /** International Agents: list screens, new-application form and agent/application detail (SPA in screens/agents.ejs; data from /admin/api/international-agents). */
  static async agentsPage(req, res, next, mode) {
    if (!require('../support/Access').can(req.user, 'agents')) return res.status(403).render('auth/denied', { code: 403 });
    const { HttpError } = require('../utils/HttpError'); const slug = req.params.slug || 'agent-onboarding'; const id = req.params.id || '';
    if (mode === 'detail' && !/^[0-9]+$/.test(id)) return next(new HttpError(404, 'Not found'));
    const m = await Portal.module('agents'); const s = await Portal.screen('agents', slug); if (!m || !s) return next(new HttpError(404, 'Not found'));
    return res.render('screens/agents', { module: 'agents', mod: m, slug, screen: s, dash: null, sid: id, mode });
  }

  static async vendorsPage(req, res, next) {
    if (!require('../support/Access').can(req.user, 'vendors')) return res.status(403).render('auth/denied', { code: 403 });
    const { HttpError } = require('../utils/HttpError'); const id=req.params.id||''; if(id&&!/^\d+$/.test(String(id)))return next(new HttpError(404,'Vendor not found'));
    const m=await Portal.module('vendors'), slug='vendor-directory', s=await Portal.screen('vendors',slug); if(!m||!s)return next(new HttpError(404,'Not found'));
    if(id){const [row]=await require('../models').sequelize.query('SELECT id FROM vendors WHERE id=:i AND deleted_at IS NULL',{replacements:{i:id},type:'SELECT'});if(!row)return next(new HttpError(404,'Vendor not found'));}
    return res.render('screens/vendors',{module:'vendors',mod:m,slug,screen:s,dash:null,sid:id,mode:id?'detail':'list'});
  }

  static async show(req, res) {
    const { module, screen } = req.params;
    const m = await Portal.module(module);
    let s = await Portal.screen(module, screen);
    abort_unless(m && s, 404);
    if (module === 'global-ops' && screen === 'shared-trips') return res.render('screens/shared-trips', { module, mod: m, slug: screen, screen: s, dash: null });
    if (module === 'global-ops' && screen === 'active-trips') return res.render('screens/active-trips', { module, mod: m, slug: screen, screen: s, dash: null });
    if (module === 'payments' && screen === 'wallet-admin') return res.redirect('/admin/payments/wallets');
    if (module === 'customers') return res.render('screens/customers', { module, mod: m, slug: screen, screen: s, dash: null, mode: 'list', sid: null, auth_user: req.user });
    if (module === 'shipments') return res.render('screens/shipments', { module, mod: m, slug: screen, screen: s, dash: null, mode: 'list', sid: null });
    if (module === 'dispatch') return res.render('screens/dispatch', { module, mod: m, slug: screen, screen: s, dash: null, auth_user: req.user });
    if (module === 'bookings') return res.render('screens/bookings', { module, mod: m, slug: screen, screen: s, dash: null, mode: 'list', sid: null });
    // The driver-reviews slug is part of the new Driver Administration SPA by default.
    // Keep the older application review page available through its explicit legacy/apps switch.
    if (module === 'drivers' && !(screen === 'driver-reviews' && (req.query.legacy === '1' || req.query.apps === '1'))) return res.render('screens/driver-admin', { module, mod: m, slug: screen, screen: s, dash: null });
    if (module === 'agents') return res.render('screens/agents', { module, mod: m, slug: screen, screen: s, dash: null, sid: '', mode: 'list' });
    if (module === 'vendors') return res.render('screens/vendors', { module, mod: m, slug: screen, screen: s, dash: null, sid: '', mode: 'list' });
    if (module === 'branches') return res.render('screens/branches', { module, mod: m, slug: screen, screen: s, dash: null, sid: null });
    if (module === 'fleet') return res.render('screens/vehicles', { module, mod: m, slug: screen, screen: s, dash: null, sid: null });
    if (module === 'transporters') return res.render('screens/fleet-partners', { module, mod: m, slug: screen, screen: s, dash: null });
    if (module === 'international') return ScreenController.intlPage(req, res, null, 'list');
    if (module === 'marketplace') return res.render('screens/marketplace', { module, mod: m, slug: screen, screen: s, dash: null, mode: 'list', sid: null, auth_user: req.user });
    if (module === 'smart-wms') return res.render('screens/wms', { module, mod: m, slug: screen, screen: s, dash: null, wms: require('../support/screens/Wms').panels(screen) });
    const Metrics = require('../support/Metrics');
    const dash = module === 'dashboard' ? await require('../services/ExecutiveDashboard').make(req, req.user) : null;
    Metrics.ctx = dash; // per-request (AsyncLocalStorage) - see support/requestContext.js
    try {
      s = await Metrics.apply(module, screen, s);
    } finally {
      Metrics.ctx = null;
    }
    if (module === 'marketplace' && screen === 'bid-comparison') {
      const c = await require('../services/Marketplace').compareBlocks();
      for (const b of s.blocks) {
        if (b.t === 'profile') {
          if (!c) { b.avatar = '—'; b.title = 'No open load has bids yet'; b.sub = 'Bids appear here as transporters respond to a published load.'; b.badges = []; b.meta = []; }
          else {
            const l = c.load;
            b.avatar = 'LD'; b.title = `${l.number} · ${l.cargo}`; b.sub = `${l.origin} → ${l.destination}` + (l.closes_at ? ` · Closes ${new Date(l.closes_at).toISOString().slice(0, 16).replace('T', ' ')}` : '');
            b.badges = [[l.status, 'blue']];
            b.meta = [['Budget', c.fmt(Number(l.budget))], ['Bids', String(c.bids.length)], ['Best Bid', c.fmt(c.amounts[0])], ['Avg. Bid', c.fmt(c.avg)]];
          }
        }
        if (b.t === 'chart' && b.title === 'Bids vs Budget') {
          if (!c) { b.empty = true; b.real = null; }
          else {
            b.empty = false; b.series = ['Bid', 'Budget'];
            b.real = { labels: c.bids.map((x) => x.transporter.name), series: [{ name: 'Bid', data: c.amounts }, { name: 'Budget', data: c.bids.map(() => Number(c.load.budget)) }] };
          }
        }
      }
    }
    if (module === 'customers' && screen === 'customer-profile') await ScreenController.customerProfile(req, s);
    if (module === 'marketplace' && screen === 'create-load') {
      const names = (await require('../models').Customer.findAll({ where: { status: 'Active' }, attributes: ['name'], order: [['name', 'ASC']] })).map((c) => c.name);
      for (const b of s.blocks) if ((b.t || '') === 'form') for (const f of b.fields) if (f.label === 'Customer *') f.opts = names;
    }
    if (module === 'customers' && screen === 'customer-app-requests') {
      const { sequelize } = require('../models'); const kind = String(req.query.kind || '');
      const rows = await sequelize.query(`SELECT r.id, r.kind, r.ref, r.status, r.data, r.created_at, c.name customer FROM customer_records r JOIN customers c ON c.id = r.customer_id WHERE r.deleted_at IS NULL${kind ? ' AND r.kind = :k' : ''} ORDER BY r.id DESC LIMIT 200`, { replacements: { k: kind }, type: 'SELECT' });
      const kinds = (await sequelize.query('SELECT DISTINCT kind FROM customer_records WHERE deleted_at IS NULL ORDER BY kind', { type: 'SELECT' })).map((r) => r.kind);
      return res.render('screens/customer-app-requests', { module, mod: m, slug: screen, screen: s, dash, rows, kinds, q: req.query });
    }
    if (module === 'trade' && ['customs-clearance', 'international-transit', 'document-rules', 'ie-shipments', 'freight-bookings', 'customs-declaration', 'import-documentation', 'export-documentation'].includes(screen)) return res.render('screens/ie', { module, mod: m, slug: screen, screen: s, dash, mode: 'list', sid: null });
    if (module === 'trade' || module === 'business') {
      const ops = await require('../services/OpsScreens').build(module, screen, req.query, req.user);
      return res.render('screens/ops-orders', { module, mod: m, slug: screen, screen: s, dash, ops, q: req.query });
    }
    if (module === 'customers' && screen === 'customer-profile') {
      const tab = ['overview', 'bookings', 'shipments', 'payments', 'wallet', 'documents', 'activity'].includes(req.query.tab) ? req.query.tab : 'overview';
      return res.render('screens/customer-profile', { module, mod: m, slug: screen, screen: s, dash, data: await require('../services/CustomerProfile').load(Number(req.query.customer) || 0), tab });
    }
    if (module === 'master' && screen === 'currencies') {
      return res.render('screens/currencies', { module, mod: m, slug: screen, screen: s, dash, cur: await require('./CurrencyAdminController').page() });
    }
    if (module === 'master' && ['service-categories', 'cargo-types', 'vehicle-types', 'tax-vat', 'document-rules', 'country-partners'].includes(screen)) {
      return res.render('screens/master-items', { module, mod: m, slug: screen, screen: s, dash, mi: await require('./MasterItemsController').page(screen, req.query) });
    }
    if (module === 'master' && ['notification-config', 'language-translation', 'system-settings'].includes(screen)) {
      const MC = require('./MasterConfigController'); const d = screen === 'notification-config' ? await MC.notificationPage() : screen === 'language-translation' ? await MC.languagePage(req.query) : await MC.settingsPage(req);
      return res.render('screens/master-' + screen, { module, mod: m, slug: screen, screen: s, dash, d, q: req.query });
    }
    if (module === 'master' && screen === 'geography') {
      return res.render('screens/geography', { module, mod: m, slug: screen, screen: s, dash, geo: await require('./GeoAdminController').page(req.query) });
    }
    if (module === 'master' && screen === 'partner-options') {
      return res.render('screens/partner-options', { module, mod: m, slug: screen, screen: s, dash, opt: await require('./PartnerOptionsAdminController').page(req.query) });
    }
    if (module === 'master' && screen === 'push-notifications') {
      return res.render('screens/push-admin', { module, mod: m, slug: screen, screen: s, dash, push: await require('./PushAdminController').page(), q: req.query });
    }
    if (module === 'customers' && screen === 'kyc-verification') {
      const out = await require('../services/CustomerKyc').list({ status: req.query.status, search: req.query.search });
      return res.render('screens/kyc-review', { module, mod: m, slug: screen, screen: s, dash, rows: out.rows, counts: out.counts, q: req.query });
    }
    if (module === 'drivers' && screen === 'driver-reviews') {
      const Reviews = require('../services/DriverReviews');
      return res.render('screens/driver-reviews', { module, mod: m, slug: screen, screen: s, dash, rows: await Reviews.list({ kind: req.query.kind, status: req.query.status }), kinds: Object.keys(Reviews.KINDS), q: req.query, payouts: await Reviews.payouts(), partnerRows: await require('../services/PartnerReviews').list({ status: req.query.pstatus }), drivers: Object.fromEntries((await require('../models').Driver.findAll({ attributes: ['id', 'name'] })).map((d) => [d.id, d.name])) });
    }
    if (module === 'global-ops' && screen === 'live-tracking') {
      // The "Shipments Near You" list shows real active shipments (their last reported location), not fixed demo rows.
      const items = await require('../services/GlobalOpsLive').nearbyItems();
      s = { ...s, blocks: (s.blocks || []).map((b) => (b.t === 'alerts' ? { ...b, title: 'Active Shipments', items } : b)) };
    }
    if (module === 'global-ops' && (screen === 'live-tracking' || screen === 'global-overview')) {
      // Maps show real branch pins (coloured by shipment health) and the active shipment routes between branches, not a fixed demo picture.
      try {
        const mp = await (await require('../services/ExecutiveDashboard').make(req, req.user)).map();
        s = { ...s, blocks: (s.blocks || []).map((b) => (b.t === 'map' && !b.live ? { ...b, pins: mp.pins, routes: mp.routes } : b)) };
      } catch (e) { console.error('[global-ops map]', e); }
    }
    {   // Country selects in generic forms come from the central Country master (no hardcoded lists)
      const names = require('../services/Locations').countries().map((c) => c.name);
      s = { ...s, blocks: (s.blocks || []).map((b) => (b.t === 'form' ? { ...b, fields: (b.fields || []).map((f) => (f.type === 'select' && /^country\b/i.test(String(f.label)) ? { ...f, opts: names } : f)) } : b)) };
    }
    return res.render('screens/page', { module, mod: m, slug: screen, screen: s, dash, payment_mode: module === 'payments' ? require('../support/PaymentMode').mode() : null });
  }

  /** Individual customer profile from real records (?customer=<id>, default: most recent customer). */
  static async customerProfile(req, s) {
    const M = require('../models'); const php = require('../utils/compat'); const { QueryTypes } = M;
    const c = (req.query.customer && await M.Customer.findByPk(req.query.customer)) || await M.Customer.findOne({ order: [['id', 'DESC']] });
    const q = (sql, r) => M.sequelize.query(sql, { replacements: r, type: QueryTypes.SELECT });
    const id = c ? c.id : 0;
    const [st] = await q('SELECT COUNT(*) AS n, COALESCE(AVG(customer_rating), NULL) AS r FROM shipments WHERE customer_id = :id AND deleted_at IS NULL', { id });
    const [inv] = await q('SELECT COALESCE(SUM(amount), 0) AS spend, COUNT(*) AS n, COALESCE(SUM(amount - paid), 0) AS due FROM invoices WHERE customer_id = :id AND deleted_at IS NULL', { id });
    const [cr] = await q('SELECT credit_limit, payment_terms FROM credit_accounts WHERE customer_id = :id AND deleted_at IS NULL', { id });
    const recent = await q('SELECT number, origin, destination, status, created_at FROM shipments WHERE customer_id = :id AND deleted_at IS NULL ORDER BY id DESC LIMIT 4', { id });
    const kp = { Shipments: String(Number(st.n)), 'Total Spend': php.number_format(Number(inv.spend)), 'Avg. Order': Number(inv.n) ? php.number_format(Number(inv.spend) / Number(inv.n)) : '—', 'Rating Given': st.r === null ? '—' : php.number_format(Number(st.r), 1) };
    for (const b of s.blocks) {
      if (b.t === 'profile') {
        if (!c) { b.avatar = '—'; b.title = 'No customers yet'; b.sub = 'Create a customer to see a profile here.'; b.badges = []; b.meta = []; continue; }
        b.avatar = String(c.name).split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase(); b.title = c.name; b.sub = `${c.code || ''} · ${c.city || ''}`;
        b.badges = [[c.status, c.status === 'Active' ? 'green' : 'amber'], ['KYC ' + (c.kyc_status || 'Pending'), 'blue']];
        b.meta = [['Phone', c.phone || '—'], ['City', c.city || '—'], ['Total Spend', kp['Total Spend']], ['Outstanding', php.number_format(Number(inv.due))]];
        b.actions = [];
      } else if (b.t === 'kpis') { for (const it of b.items) { if (kp[it.label] !== undefined) { it.value = kp[it.label]; it.delta = ''; } }
      } else if (b.t === 'info' && b.title === 'Contact & Address') { b.pairs = [['Phone', c ? c.phone || '—' : '—'], ['City', c ? c.city || '—' : '—']];
      } else if (b.t === 'info' && b.title === 'Account') { b.pairs = [['Customer ID', c ? c.code || '—' : '—'], ['Payment Terms', cr ? cr.payment_terms : '—'], ['Credit Limit', cr ? php.number_format(Number(cr.credit_limit)) : '—'], ['Outstanding', php.number_format(Number(inv.due))]];
      } else if (b.t === 'timeline') { b.items = recent.map((r) => ({ title: `Shipment ${r.number}`, text: `${r.origin} → ${r.destination} · ${r.status}`, time: String(r.created_at).slice(0, 10), color: r.status === 'Delivered' ? 'green' : 'blue' })); }
    }
  }

  /** Global search: ranked matches across the core records the user's role may open. */
  static async search(req, res) {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (q.length < 2) return res.json([]);
    const M = require('../models'); const Access = require('../support/Access'); const { Op } = M;
    const like = { [Op.like]: `%${q.replace(/[%_\\]/g, '')}%` };   // wildcards are stripped, values are always bound
    const defs = [
      ['shipments', 'Shipment', M.Shipment, ['number', 'origin', 'destination'], (r) => [r.number, `${r.origin} → ${r.destination} · ${r.status}`]],
      ['bookings', 'Booking', M.Booking, ['number', 'origin', 'destination'], (r) => [r.number, `${r.origin} → ${r.destination} · ${r.status}`]],
      ['customers', 'Customer', M.Customer, ['name', 'code', 'phone'], (r) => [r.name, `${r.code || ''} · ${r.city || ''}`]],
      ['finance', 'Invoice', M.Invoice, ['number'], (r) => [r.number, `${r.status}`]],
      ['fleet', 'Vehicle', M.Vehicle, ['plate'], (r) => [r.plate, `${r.type || ''} · ${r.status}`]],
      ['drivers', 'Driver', M.Driver, ['name', 'code', 'licence'], (r) => [r.name, `${r.code || ''} · ${r.status}`]],
    ];
    const out = [];
    for (const [mod, label, Model, cols, fmt] of defs) {
      if (!Access.can(req.user, mod)) continue;
      const rows = await Model.findAll({ where: { [Op.or]: cols.map((c) => ({ [c]: like })) }, limit: 4, order: [['id', 'DESC']] });
      const href = registry.route('screen', [mod, await Portal.firstScreen(mod)], true, req);
      for (const r of rows) { const [title, sub] = fmt(r); out.push({ type: label, title, sub, href }); }
    }
    return res.json(out);
  }

  static async dashboard(req, res) {
    return res.redirect(registry.route('screen', ['dashboard', 'enterprise-overview'], true, req));
  }
}

module.exports = ScreenController;
