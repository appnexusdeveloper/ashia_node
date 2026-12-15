'use strict';
/** Glue for the Customer / Driver / Transporter apps: service errors -> ApiError, own-record file downloads (public files only, never internal notes). */
const fs = require('node:fs');
const K = require('./kit');
const { ApiError } = require('../../utils/apiResponse');

const toApi = (e) => {
  if (e instanceof ApiError || !e || !e.status || e.status >= 500) return e;
  const errors = {}; for (const [k, v] of Object.entries(e.errors || {})) errors[k] = [].concat(typeof v === 'string' ? v : 'Invalid.');
  return new ApiError(e.status, e.message, errors, e.status === 409 ? 'CONFLICT' : undefined);
};
/** svc(fn)(...args): runs a service call and rethrows its validation / conflict errors as API errors. */
const svc = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw toApi(e); } };
const run = async (fn) => { try { return await fn(); } catch (e) { throw toApi(e); } };

const COL = { customer: 'customer_id', transporter: 'transporter_id', driver: 'driver_id' };
/** Resolves a file the caller is allowed to download: public, and attached to one of their own records. */
async function ownFile(party, P, id) {
  return run(async () => {
    const f = await K.attachmentFile(parseInt(id, 10) || 0); const a = f.row; if (a.visibility !== 'public') throw K.err(404, 'File not found.');
    let own = null;
    if (a.entity === 'ticket') own = await K.one(`SELECT id FROM tickets WHERE id = :i AND party_type = :pt AND ${COL[party]} = :p AND deleted_at IS NULL`, { i: a.entity_id, pt: party, p: P.id });
    else if (party === 'customer' && ['complaint', 'claim'].includes(a.entity)) own = await K.one(`SELECT id FROM ${a.entity === 'claim' ? 'claims' : 'complaints'} WHERE id = :i AND customer_id = :p AND deleted_at IS NULL`, { i: a.entity_id, p: P.id });
    if (!own) throw K.err(404, 'File not found.'); return f;
  });
}
const sendFile = (res, f) => { res.set({ 'Content-Type': f.row.mime || 'application/octet-stream', 'Content-Disposition': `attachment; filename="${f.row.filename.replace(/[^\w.\- ]/g, '_')}"`, 'Cache-Control': 'private, no-store' }); res.send(fs.readFileSync(f.abs)); };
/** attachments as the app sees them (public only) with a download path */
const fileView = (base) => (a) => ({ id: a.id, filename: a.filename, kind: a.kind, mime: a.mime, size: a.size, created_at: a.created_at, download_url: `${base}/${a.id}` });

module.exports = { svc, run, toApi, ownFile, sendFile, fileView };
