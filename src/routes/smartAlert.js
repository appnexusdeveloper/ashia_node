'use strict';
/** Admin JSON API for the smart-alert booking workflow, mounted at /admin/smart-alert-api (session + CSRF + RBAC). */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const SA = require('../services/SmartAlert');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req); if (!res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[smart-alert]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const c = (req) => ({ user: req.user, ip: req.ip }); const B = (req) => req.body || {};
r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'bookings') ? next() : res.status(403).json({ success: false, message: 'You do not have access to this module.' })));
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Booking not found.' })));

// Shared truck loading: monitoring only
r.get('/shared-trips', h(() => require('../services/SharedTrips').adminList()));
r.get('/shared-trips/:id', h((q) => require('../services/SharedTrips').adminDetail(q.params.id)));
const DA = require('../services/DepotAdmin');
r.get('/depots', h((q) => DA.list(q.query))); r.put('/depots/:id/status', h((q) => DA.setStatus(q.params.id, B(q), q.user)));
r.get('/depot-report', h((q) => DA.report(q.query.days)));
r.get('/depot-report.csv', async (req, res) => { try { const d = await DA.report(req.query.days); res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="depot-report.csv"' }); res.send(DA.csv(d.depots, [['depot', 'Depot'], ['transporter', 'Transporter'], ['type', 'Type'], ['visits', 'Visits'], ['completed_stays', 'Completed stays'], ['avg_minutes', 'Avg minutes'], ['longest_minutes', 'Longest minutes']])); } catch (e) { res.status(500).json({ success: false, message: 'Could not build the report.' }); } });
r.get('/geofence-settings', h(() => require('../services/TripGeo').cfgSettings())); r.put('/geofence-settings', h((q) => require('../services/TripGeo').saveCfg(B(q), c(q))));
r.get('/settings-audit', h((q) => SA.settingsAudit(q.query.limit)));
r.get('/bookings/:id/inspection', h((q) => require('../services/TripInspection').forAdmin(q.params.id)));
r.get('/bookings/:id/inspection/photos/:idx', async (q, res) => { try { const f = await require('../services/TripInspection').photoFile(q.params.id, q.params.idx); res.setHeader('Content-Type', f.mime); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `inline; filename="${String(f.name).replace(/["\r\n]/g, '')}"`); res.sendFile(f.abs); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
r.put('/bookings/:id/inspection/review', h((q) => require('../services/TripInspection').review(q.params.id, B(q), q.user)));
r.post('/test-exception', h((q) => require('../services/TripGeo').testException(B(q)), 201));
r.get('/settings', h(() => SA.settings())); r.put('/settings', h((q) => SA.saveSettings(B(q), c(q))));
r.param('bid', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Booking not found.' })));
const tcUpload = (req, res, next) => { req.file = (req.files || []).find((f) => f.fieldname === 'file') || null; next(); };   // multipart bodies are parsed globally (memory storage)
// TRIP CONTROL: Admin moves any active trip stage by stage; every app follows (see services/TripControl.js)
const TC = require('../services/TripControl');
r.get('/trip-control/trips', h((q) => TC.list(c(q), q.query)));
r.get('/trip-control/:bid', h((q) => TC.detail(q.params.bid, c(q))));
r.post('/trip-control/:bid/move', h(async (q) => { const b = B(q); if (String(b.note || '').trim().length < 3) throw Object.assign(new Error('Enter the reason for moving the trip as Admin.'), { status: 422, errors: { note: 'A reason is required.' } }); const to = b.to || null; const cur = await TC.stageOf(q.params.bid); const target = to || (cur.index < TC.KEY.length - 1 ? TC.KEY[cur.index + 1] : null); if (!target) throw Object.assign(new Error('The trip is already completed.'), { status: 409 }); await TC.applyStage(q.params.bid, target, { actor: 'admin', note: b.note, location: b.location, at: b.at, lat: b.lat, lng: b.lng, skip_pod: b.skip_pod === true || b.skip_pod === 'true' }, c(q)); return TC.detail(q.params.bid, c(q)); }));
r.post('/trip-control/:bid/hold', h(async (q) => { await TC.hold(q.params.bid, B(q), c(q)); return TC.detail(q.params.bid, c(q)); }));
r.post('/trip-control/:bid/resume', h(async (q) => { await TC.resume(q.params.bid, B(q), c(q)); return TC.detail(q.params.bid, c(q)); }));
r.post('/trip-control/:bid/checkpoints', h(async (q) => { await TC.addCheckpoint(q.params.bid, B(q), c(q)); return TC.detail(q.params.bid, c(q)); }));
r.delete('/trip-control/:bid/checkpoints/:cp', h(async (q) => { await TC.removeCheckpoint(q.params.bid, q.params.cp, c(q)); return TC.detail(q.params.bid, c(q)); }));
r.post('/trip-control/:bid/position', h(async (q) => { await TC.setPosition(q.params.bid, B(q), c(q)); return TC.detail(q.params.bid, c(q)); }));
r.post('/trip-control/:bid/pod', tcUpload, h(async (q) => { await TC.pod(q.params.bid, B(q), q.file || null, c(q)); return TC.detail(q.params.bid, c(q)); }));
// DEMO / QA: move a live trip's truck by hand along its route (non-production only; super admin / operations manager)
r.get('/demo/trips', h((q) => require('../services/DemoDrive').trips(c(q))));
r.post('/demo/trips/:id/move', h((q) => require('../services/DemoDrive').move(q.params.id, B(q), c(q))));
r.get('/live-positions', h(async () => { const v = await require('../services/FleetGeo').allPositions(); return { vehicles: v, server_time: new Date().toISOString() }; }));
r.post('/exceptions/:id/actions', h((q) => SA.exceptionAction(q.params.id, B(q), c(q)), 201));
r.get('/exceptions', h((q) => require('../services/FleetGeo').exceptions(q.query.days)));
r.get('/delayed-at-risk', h(() => require('../services/FleetGeo').delayedAtRisk()));
r.get('/overview', h(() => require('../services/FleetGeo').overview()));
r.get('/analytics/:name', h(async (q) => { const d = await require('../services/DashboardAnalytics').build(q.params.name); if (!d) { const e = new Error('Unknown dashboard.'); e.status = 404; throw e; } return d; }));
r.post('/test-alert', h((q) => SA.sendTestAlert(B(q).transporter_id, B(q), c(q)), 201));
// Test tool (item 144): replay a path of pings for a trip; also sweep for gps_lost. Body { dispatch_id, pings:[{lat,lng,accuracy?,speed?,is_mock?,captured_at?}] }
r.post('/test-pings', h(async (q) => { const b = B(q); if (!b.dispatch_id) { const e = new Error('dispatch_id is required.'); e.status = 422; throw e; } const TG = require('../services/TripGeo'); const out = await TG.process(Number(b.dispatch_id), b.pings || []); if (b.sweep) await TG.sweep(); return out; }));
r.post('/expire-due', h(() => SA.expireDue()));
r.get('/bookings/:id/preview', h((q) => SA.preview(q.params.id, q.query.radius_km)));
r.post('/bookings/:id/distribute', h((q) => SA.distribute(q.params.id, { ...B(q), redistribute: !!B(q).redistribute }, c(q)), 201));
r.get('/bookings/:id/distribution', h((q) => SA.distributionOf(q.params.id)));
r.post('/bookings/:id/extend-deadline', h((q) => SA.extendDeadline(q.params.id, B(q).hours, c(q))));
r.post('/bookings/:id/cancel', h((q) => SA.cancelBooking(q.params.id)));
r.put('/drivers/:id/duty', h((q) => SA.setDutyByStaff(q.params.id, B(q).on_duty === true || B(q).on_duty === 'true', 'ASHIA Admin', null, q.user && q.user.id)));
r.get('/extra-charges', h((q) => SA.extraCharges(/^\d+$/.test(String(q.query.booking_id || '')) ? q.query.booking_id : null)));
r.post('/extra-charges/:cid/decision', h((q) => SA.decideExtraCharge(q.params.cid, B(q), c(q))));
r.get('/quotations', h((q) => SA.allQuotations(/^\d+$/.test(String(q.query.booking_id || '')) ? q.query.booking_id : null)));
r.get('/bookings/:id/quotations', h((q) => SA.quotations(q.params.id)));
r.get('/bookings/:id/offer', h((q) => SA.adminOffer(q.params.id)));
r.put('/bookings/:id/pricing', async (q, s, next) => { try { await require('../services/AutoFlow').refuseInAuto(q.params.id, 'Admin pricing'); next(); } catch (e) { s.status(e.status || 500).json({ success: false, message: e.message }); } }, h((q) => SA.setPricing(q.params.id, B(q), c(q))));
r.put('/bookings/:id/payout', h((q) => SA.setPayout(q.params.id, B(q), c(q))));
r.post('/bookings/:id/reassign', h((q) => SA.reassignTransporter(q.params.id, B(q), c(q))));
r.get('/bookings/:id/acceptance', h((q) => SA.acceptanceOf(q.params.id)));
r.post('/bookings/:id/payment', h(async (q) => { await require('../services/FreightAdminSync').assertTransporterConfirmed(q.params.id); return SA.recordVerifiedPayment(q.params.id, B(q).gateway_ref, B(q).amount); }));
r.post('/bookings/:id/trip', h((q) => { const { source, actor, ...b } = B(q); if (!['VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(b.status) && String(b.reason || '').trim().length < 3) throw Object.assign(new Error('Only the driver moves a trip. To override as Admin, enter the reason.'), { status: 422, errors: { reason: 'A reason is required.' } }); return SA.advanceTrip(q.params.id, b.status, null, b); }));
r.put('/bookings/:id/assignment', h((q) => SA.changeAssignment(null, q.params.id, B(q))));
r.post('/bookings/:id/payout/:action', h((q) => SA.payoutAction(q.params.id, q.params.action, B(q))));
// ── Quotation -> transporter bidding workflow (admin only; transporter prices are never sent to customer/transporter endpoints)
const BD = require('../services/Bidding');
r.param('bid', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Bid not found.' })));
r.get('/bidding/settings', h(() => BD.cfg())); r.put('/bidding/settings', h((q) => BD.saveConfig(B(q), c(q))));
r.get('/bids', h((q) => BD.list({ status: q.query.status, booking_id: /^\d+$/.test(String(q.query.booking_id || '')) ? q.query.booking_id : null })));
r.get('/bookings/:id/bid', h((q) => BD.bookingState(q.params.id)));
r.get('/bookings/:id/lifecycle', h(async (q) => ({ lifecycle: await BD.lifecycle(q.params.id), history: await BD.history(q.params.id) })));
r.get('/bookings/:id/customer-quotations', h((q) => BD.customerAcceptance(q.params.id)));
r.post('/bookings/:id/bids', h((q) => BD.createBid(q.params.id, B(q), c(q)), 201));
r.post('/bookings/:id/rebid', h((q) => BD.rebid(q.params.id, B(q), c(q))));
r.get('/bids/:bid', h((q) => BD.detail(q.params.bid)));
r.post('/bids/:bid/publish', h((q) => BD.publish(q.params.bid, B(q), c(q))));
r.post('/bids/:bid/extend-radius', h((q) => BD.publish(q.params.bid, B(q), c(q))));
r.get('/bids/:bid/comparison', h((q) => BD.comparison(q.params.bid)));
r.post('/bids/:bid/select', async (q, s, next) => { try { const [x] = await require('../models').sequelize.query('SELECT booking_id FROM transporter_bids WHERE id = :i', { replacements: { i: q.params.bid }, type: 'SELECT' }); if (x) await require('../services/AutoFlow').refuseInAuto(x.booking_id, 'Admin transporter selection'); next(); } catch (e) { s.status(e.status || 500).json({ success: false, message: e.message }); } }, h((q) => BD.select(q.params.bid, B(q), c(q))));
r.post('/bids/:bid/cancel', h((q) => BD.cancelBid(q.params.bid, B(q), c(q))));
module.exports = r;
