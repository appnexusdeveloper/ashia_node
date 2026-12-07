'use strict';
/**
 * Port of app/Http/Controllers/Api/DatasetController.php - read-only JSON API over every list dataset.
 *   GET /admin/api/{ds}          ?q= &status= &page= &per=   -> rows + pagination meta
 *   GET /admin/api/{ds}/options                              -> dropdown values loaded from the database
 * Same session auth / 2FA as the portal; a dataset is visible only to roles that can open a module showing it.
 */
const Domain = require('../../services/Domain');
const Portal = require('../../support/Portal');
const Store = require('../../support/Store');
const { abort_unless } = require('../../utils/HttpError');

const phpEmpty = (v) => v === undefined || v === null || v === '' || v === '0' || v === 0 || v === false;
const isScalar = (v) => ['string', 'number', 'boolean'].includes(typeof v);
const phpStr = (v) => (v === true ? '1' : v === false ? '' : String(v));

class DatasetController {
  static authorizeDataset(req, ds) {
    abort_unless(Store.exists(ds), 404, 'Unknown dataset.');
    abort_unless(Portal.canAccessDataset(req.user, ds), 403, 'You do not have access to this dataset.');
  }

  static async index(req, res) {
    const ds = req.params.ds;
    DatasetController.authorizeDataset(req, ds);
    const v = req.validate({ q: 'nullable|string|max:100', status: 'nullable|string|max:60', page: 'nullable|integer|min:1', per: 'nullable|integer|min:1|max:100' });
    const t = await Store.table(ds);
    let st = t.cols.findIndex((c) => c.type === 'status');
    if (st === -1) st = false;
    for (let ci = 0; ci < t.cols.length; ci++) {
      const c = t.cols[ci];
      if (c.type === 'status' && String(c.label).toLowerCase() === 'status') { st = ci; break; }
    }
    const q = String(v.q ?? '').trim().toLowerCase();
    const labels = t.cols.map((c) => c.label);

    const rows = [];
    t.rows.forEach((row, i) => {
      if (q !== '' && !row.filter(isScalar).map(phpStr).join(' ').toLowerCase().includes(q)) return;
      if (!phpEmpty(v.status) && st !== false && String(row[st] ?? '') !== v.status) return;
      const out = { id: (t.ids && t.ids[i]) ?? null };
      labels.forEach((label, li) => { if (label !== 'id') out[label] = row[li] === undefined ? null : row[li]; }); // `['id' => ..] + array_combine(..)`: left side wins
      rows.push(out);
    });
    const per = parseInt(v.per ?? 15, 10);
    const page = parseInt(v.page ?? 1, 10);
    const total = rows.length;
    return res.json({
      data: rows.slice((page - 1) * per, (page - 1) * per + per),
      meta: { total, page, per_page: per, last_page: Math.max(1, Math.ceil(total / per)) },
    });
  }

  static async options(req, res) {
    const ds = req.params.ds;
    DatasetController.authorizeDataset(req, ds);
    const labels = (await Store.table(ds)).cols.map((c) => c.label);
    const out = {};
    if (Domain.handles(ds)) {
      const opts = await Domain.options(ds);
      const entries = Array.isArray(opts) ? opts.map((x, i) => [i, x]) : Object.entries(opts);
      for (const [i, values] of entries) {
        out[labels[i] ?? String(i)] = Array.isArray(values) ? values.slice() : Object.values(values);
      }
    }
    return res.json({ data: out });
  }
}

module.exports = DatasetController;
