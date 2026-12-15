'use strict';
/** International Freight JSON API (session + CSRF). Mounted at /admin/api/international-freight before the generic /admin/api/{ds} route; static routes precede /:id routes. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const S = require('../services/IntlFreight');
const r = express.Router();
const body = (req) => req.body || {};
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (!res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || e.statusCode || (e.name === 'SequelizeUniqueConstraintError' ? 409 : 500);
    if (s >= 500) console.error('[intl-api]', e);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Something went wrong. Please try again.' : (e.message || 'Request failed.'), errors: e.errors || undefined });
  }
};
r.use(auth, portalAccess, (req, res, next) => (S.canView(req.user) ? next() : res.status(403).json({ success: false, message: 'You do not have access to International Freight.' })));
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
r.param('legId', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
r.param('shipmentId', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
const U = (req) => req.user;
const file = (req) => (req.files || []).find((f) => f.fieldname === 'file') || (req.files || [])[0];

// International Agents integration: active, verified agents with matching coverage/route/service (origin_country_id, destination_country_id, mode, service)
r.get('/eligible-agents', wrap((req) => require('../services/IntlAgents').eligibleFor(req.query)));
r.get('/meta', wrap(async (req) => { await S.ensureReference(); return S.meta(U(req)); }));
r.get('/options/:src', wrap((req) => S.options(req.params.src, req.query)));
r.get('/dashboard/statistics', wrap((req) => S.dashboard(req.query, U(req))));
r.get('/dashboard/activities', wrap(() => S.activities()));
r.get('/audit-logs', wrap((req) => { if (!['super_admin', 'operations_manager', 'auditor'].includes(U(req).role || 'super_admin')) { const e = new Error('Not allowed.'); e.status = 403; throw e; } return S.audit(req.query); }));
r.get('/reports/border-crossings', wrap((req) => S.borderReport(req.query)));
r.get('/reports/customs', wrap(() => S.customsReport()));
r.get('/shipments/:shipmentId', wrap((req) => S.shipmentView(req.params.shipmentId, U(req))));
r.get('/shipments/:shipmentId/timeline', wrap((req) => S.shipmentTimeline(req.params.shipmentId)));

// documents (customs / border / partner / carrier / booking)
r.get('/documents/:id/file', async (req, res) => { try { const d = await S.docFile(req.params.id); res.download(d.path, d.name); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.post('/documents/:id/verify', wrap((req) => S.verifyDoc(req.params.id, body(req), U(req))));
r.get('/:slug/:id/documents', wrap((req) => S.listDocs(slugKey(req.params.slug), req.params.id)));
r.post('/:slug/:id/documents', wrap((req) => S.upload(slugKey(req.params.slug), req.params.id, body(req), file(req), U(req)), 201));

const SLUGS = { countries: 'countries', 'customs-requirements': 'requirements', routes: 'routes', 'multi-routes': 'multi_routes', 'border-crossings': 'borders', customs: 'customs', partners: 'partners', 'air-carriers': 'air_carriers', airports: 'airports', 'air-bookings': 'air_bookings', ports: 'ports', 'shipping-lines': 'shipping_lines', vessels: 'vessels', 'sea-bookings': 'sea_bookings' };
function slugKey(slug) { const k = SLUGS[slug]; if (!k) { const e = new Error('Unknown resource.'); e.status = 404; throw e; } return k; }

// legs (multi-leg routes)
r.get('/routes/:id/legs', wrap((req) => S.legs(req.params.id)));       // spec alias: legs of a route configuration
r.post('/routes/:id/legs', wrap((req) => S.legAdd(req.params.id, body(req), U(req)), 201));
r.get('/multi-routes/:id/legs', wrap((req) => S.legs(req.params.id)));
r.post('/multi-routes/:id/legs', wrap((req) => S.legAdd(req.params.id, body(req), U(req)), 201));
r.post('/multi-routes/:id/legs/reorder', wrap((req) => S.legReorder(req.params.id, body(req).order, U(req))));
r.get('/multi-routes/:id/timeline', wrap((req) => S.routeTimeline(req.params.id)));
r.get('/legs/:legId', wrap((req) => S.get('legs', req.params.legId, U(req))));
r.put('/legs/:legId', wrap((req) => S.update('legs', req.params.legId, body(req), U(req))));
r.delete('/legs/:legId', wrap((req) => S.legDelete(req.params.legId, U(req))));
r.post('/legs/:legId/events', wrap((req) => S.legEvent(req.params.legId, body(req), U(req))));

// specific actions before the generic resource routes
r.post('/border-crossings/:id/inspection', wrap((req) => S.borderInspection(req.params.id, body(req), U(req))));
r.post('/customs/:id/inspection', wrap((req) => S.customsInspection(req.params.id, body(req), U(req))));
r.patch('/customs/:id/duty-tax', wrap((req) => S.customsDuty(req.params.id, body(req), U(req))));
r.get('/customs/:id/requirements', wrap((req) => S.missingDocs(req.params.id)));
r.post('/sea-bookings/:id/containers', wrap((req) => S.addContainer(req.params.id, body(req), U(req)), 201));
r.post('/sea-bookings/:id/events', wrap((req) => S.addTrackingEvent('sea', req.params.id, body(req), U(req))));
r.post('/air-bookings/:id/events', wrap((req) => S.addTrackingEvent('air', req.params.id, body(req), U(req))));

// generic CRUD
r.get('/:slug', wrap((req) => S.list(slugKey(req.params.slug), req.query, U(req))));
r.post('/:slug', wrap((req) => S.create(slugKey(req.params.slug), body(req), U(req)), 201));
r.get('/:slug/:id', wrap((req) => S.get(slugKey(req.params.slug), req.params.id, U(req))));
r.put('/:slug/:id', wrap((req) => S.update(slugKey(req.params.slug), req.params.id, body(req), U(req))));
r.patch('/:slug/:id/status', wrap((req) => S.setStatus(slugKey(req.params.slug), req.params.id, body(req), U(req))));
// unknown API paths: JSON 404 (no HTML fallback)
r.use((req, res) => res.status(404).json({ success: false, message: 'API endpoint not found.' }));
module.exports = r;
