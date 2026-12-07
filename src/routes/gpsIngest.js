'use strict';
/** Machine-to-machine GPS feed: POST /api/gps/positions with header X-GPS-Key (env GPS_INGEST_KEY). Disabled (503) until the key is configured. */
const express = require('express');
const crypto = require('node:crypto');
const Ship = require('../services/ShipmentOps');

const r = express.Router();
const keyOk = (given) => { const k = process.env.GPS_INGEST_KEY || ''; const a = Buffer.from(String(given || '')); const b = Buffer.from(k); return k.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b); };
r.post('/positions', express.json({ limit: '256kb' }), async (req, res) => {
  if (!process.env.GPS_INGEST_KEY || process.env.GPS_INGEST_KEY.length < 16) return res.status(503).json({ success: false, message: 'GPS ingestion is not configured.' });
  if (!keyOk(req.get('X-GPS-Key'))) return res.status(401).json({ success: false, message: 'Invalid GPS key.' });
  try {
    const list = Array.isArray(req.body && req.body.positions) ? req.body.positions : [req.body];
    if (!list.length || list.length > 500) return res.status(422).json({ success: false, message: 'Send 1-500 positions.' });
    const out = { saved: 0, skipped: [] };
    for (const p of list) { try { if (p && p.device_id) { const plate = await require('../services/driver/ops').deviceSeen(p); if (plate) p.plate = plate; else if (!p.shipment_number) throw new Error('Device is not bound to a vehicle.'); } await Ship.ingestGps(p, req.ip); out.saved++; } catch (e) { out.skipped.push({ ref: (p && (p.shipment_number || p.device_id || p.plate)) || null, reason: e.message }); } }
    return res.status(out.saved ? 201 : 422).json({ success: out.saved > 0, data: out });
  } catch (e) { return res.status(500).json({ success: false, message: 'Unexpected server error.' }); }
});
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));
module.exports = r;
