'use strict';
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const php = require('../utils/compat');
const Datasets = require('./Datasets');
const Mock = require('./Mock');
const Access = require('./Access');
const Portal = require('./Portal');

const models = () => require('../models');
const Domain = () => require('../services/Domain');

/**
 * Database-backed replacement for Mock::table(). The first time a dataset is
 * requested it is seeded from the mock generator; after that every row is a
 * real database record that can be added, edited and deleted.
 */
class Store {
  static exists(key) {
    return Object.prototype.hasOwnProperty.call(Datasets.all(), key);
  }

  /** @returns {Promise<{cols: Array, rows: Array, ids: Array, total?: number}>} */
  static async table(key, window = null) {
    const mock = Mock.table(key, Store.SEED_ROWS);
    if (key === 'users' || key === 'roles') {
      return Store.realAccessTable(key, mock.cols);
    }
    const D = Domain();
    if (D.handles(key)) {
      if (window) D.window(window);
      let res; let total;
      try {
        const t = await D.table(key);
        res = { cols: mock.cols }; // PHP: ['cols' => ...] + Domain::table() (left wins, then the other keys)
        for (const k of Object.keys(t)) if (!(k in res)) res[k] = t[k];
      } finally {
        total = D.total();
        D.window(null);
      }
      if (!window) return res;
      const out = { ...res };
      if (!('total' in out)) out.total = (total !== null && total !== undefined) ? total : res.rows.length;
      return out;
    }
    await Store.seed(key, mock.rows);

    const { DatasetRecord } = models();
    const recs = await DatasetRecord.findAll({ where: { dataset: key }, order: [['position', 'ASC'], ['id', 'ASC']] });

    return {
      cols: mock.cols,
      rows: recs.map((r) => {
        let d = r.data;
        if (typeof d === 'string') d = JSON.parse(d);
        return Array.isArray(d) ? d.slice() : Object.values(d || {});
      }),
      ids: recs.map((r) => r.id),
    };
  }

  /** Users & Roles come from the real users table and Access, not dataset_records. */
  static async realAccessTable(key, cols) {
    const { User, sequelize } = models();
    if (key === 'roles') {
      const grouped = await User.findAll({ attributes: ['role', [sequelize.fn('count', sequelize.col('*')), 'c']], group: ['role'], raw: true });
      const counts = {};
      for (const g of grouped) counts[g.role] = Number(g.c);
      const rows = [];
      for (const k of Object.keys(Access.ROLES)) {
        const r = Access.ROLES[k];
        const n = r.modules === '*' ? Object.keys(Portal.modules()).length : r.modules.length;
        rows.push([r.label, parseInt(counts[k] || 0, 10), n, r.modules === '*' ? 'Global' : 'Department',
          Access.READ_ONLY.includes(k) ? 'Read-only' : 'Read/Write', 'Active']);
      }
      return { cols, rows, ids: Object.keys(Access.ROLES) };
    }
    const users = await User.findAll({ order: [['id', 'ASC']] });
    return {
      cols,
      ids: users.map((u) => u.id),
      rows: users.map((u) => [
        u.name, u.email, (Access.ROLES[u.role] && Access.ROLES[u.role].label !== undefined && Access.ROLES[u.role].label !== null) ? Access.ROLES[u.role].label : u.role, 'All Branches', '—',
        u.updated_at ? dayjs.utc(u.updated_at).format('YYYY-MM-DD') : null, u.is_active ? 'Active' : 'Suspended',
      ]),
    };
  }

  static async seed(key, rows = null) {
    const { db } = models();
    if (await db.table('dataset_meta').where('dataset', key).exists()) {
      return;
    }
    if (rows === null || rows === undefined) rows = Mock.table(key, Store.SEED_ROWS).rows;
    // Sample rows are opt-in (SEED_DEMO_DATA=true). By default every dataset starts empty so figures only ever reflect real entries.
    if (process.env.SEED_DEMO_DATA !== 'true') rows = [];
    const now = new Date();
    await db.transaction(async (tx) => {
      const t = tx && typeof tx.table === 'function' ? tx : db;
      for (const [i, row] of rows.entries()) {
        await t.table('dataset_records').insert({
          dataset: key, position: i, data: row, // json column: stringified by db helper (JSON_UNESCAPED_UNICODE == JSON.stringify)
          created_at: now, updated_at: now,
        });
      }
      await t.table('dataset_meta').insert({ dataset: key, seeded_at: now });
    });
  }

  static async seedAll() {
    for (const k of Object.keys(Datasets.all())) {
      await Store.seed(k);
    }
  }

  /** Cast raw form input to the column types of the dataset. */
  static clean(key, input) {
    const cols = Mock.table(key, 1).cols;
    const row = [];
    for (const [i, c] of cols.entries()) {
      let v = (input && input[i] !== undefined && input[i] !== null) ? input[i] : '';
      v = typeof v === 'string' ? php.mb_substr(php.trim(v), 0, 500) : v;
      if (['money', 'xaf', 'num', 'progress', 'rating'].includes(c.type) && php.isNumeric(v)) {
        v = Number(v);
      }
      row.push(v);
    }
    // Achievement is derived (actual / target), never typed in: a hand-entered percentage could contradict the two figures beside it.
    if (key === 'revenue_lines' && typeof row[1] === 'number' && typeof row[2] === 'number' && row[2] > 0) {
      row[3] = Math.round((row[1] / row[2]) * 1000) / 10;
    }
    // Totals and variances are derived from the figures beside them so a row can never contradict itself.
    const nums = (...i) => i.every((k) => typeof row[k] === 'number');
    if (key === 'arap' && nums(2, 3, 4, 5)) row[6] = Math.round((row[2] + row[3] + row[4] + row[5]) * 100) / 100;
    if (key === 'statements' && nums(1, 2) && row[2] !== 0) {
      const v = Math.round(((row[1] - row[2]) / Math.abs(row[2])) * 1000) / 10;
      row[3] = `${v >= 0 ? '+' : '−'}${Math.abs(v)}%`;
    }
    return row;
  }

  /** Business rules for the finance tables that have no dedicated service. Returns { field: [messages] } (empty when valid). */
  static async validate(key, row, ignoreId = null) {
    const errs = []; const num = (i) => typeof row[i] === 'number';
    const blank = (i) => row[i] === '' || row[i] === null || row[i] === undefined;
    const today = new Date().toISOString().slice(0, 10);
    if (key === 'revenue_lines') {
      if (blank(0)) errs.push('Revenue stream is required.');
      [1, 2].forEach((i) => { if (!blank(i) && (!num(i) || row[i] < 0)) errs.push('Revenue and target must be numbers of zero or more.'); });
    }
    if (key === 'arap') {
      if (blank(0)) errs.push('Party is required.');
      if (!['Receivable', 'Payable'].includes(row[1])) errs.push('Type must be Receivable or Payable.');
      [2, 3, 4, 5].forEach((i) => { if (!blank(i) && (!num(i) || row[i] < 0)) errs.push('Ageing amounts must be numbers of zero or more.'); });
    }
    if (key === 'statements') {
      if (blank(0)) errs.push('Line item is required.');
      [1, 2, 4].forEach((i) => { if (!blank(i) && !num(i)) errs.push('Statement amounts must be numbers.'); });
    }
    if (key === 'recon') {
      if (blank(0) || Number.isNaN(Date.parse(row[0]))) errs.push('Enter a valid date.'); else if (String(row[0]).slice(0, 10) > today) errs.push('Date cannot be in the future.');
      if (blank(2)) errs.push('Reference is required.');
      if (!num(3) || row[3] <= 0) errs.push('Amount must be greater than zero.');
      if (!['Reconciled', 'Pending', 'Disputed'].includes(row[5])) errs.push('Status must be Reconciled, Pending or Disputed.');
      if (!blank(2)) {
        const { DatasetRecord } = models();
        const same = (await DatasetRecord.findAll({ where: { dataset: 'recon' } })).filter((r) => String(r.data && r.data[2]).toLowerCase() === String(row[2]).toLowerCase() && String(r.id) !== String(ignoreId));
        if (same.length) errs.push(`Reference ${row[2]} already exists.`);
      }
    }
    if (key === 'exceptions') {
      if (blank(0)) errs.push('Case number is required.');
      if (blank(1)) errs.push('Shipment is required.');
      if (!['Damaged cargo', 'Missing POD', 'Route deviation', 'Temperature breach', 'Theft report', 'Delayed shipment', 'Vehicle breakdown', 'Customs clearance issue', 'Documentation problem', 'Missing shipment information', 'Failed delivery attempt', 'GPS tracking failure', 'Other'].includes(row[2])) errs.push('Select a valid exception type.');
      if (!['Critical', 'High', 'Medium', 'Low'].includes(row[3])) errs.push('Severity must be Critical, High, Medium or Low.');
      if (blank(4)) errs.push('Owner is required.');
      if (!['Open', 'Escalated', 'In Progress', 'Resolved'].includes(row[5])) errs.push('Status must be Open, Escalated, In Progress or Resolved.');
      if (blank(6) || !/^\d{4}-\d{2}-\d{2}/.test(String(row[6])) || Number.isNaN(Date.parse(row[6]))) errs.push('Enter a valid opened date.');
      else if (String(row[6]).slice(0, 10) > today) errs.push('Opened date cannot be in the future.');
      const { DatasetRecord, sequelize } = models();
      if (!blank(1)) {
        const hit = await sequelize.query('SELECT 1 AS x FROM shipments WHERE number = :n AND deleted_at IS NULL', { replacements: { n: String(row[1]).trim() }, type: 'SELECT' });
        if (!hit.length) errs.push(`Shipment ${row[1]} does not exist.`);
      }
      if (!blank(0)) {
        const same = (await DatasetRecord.findAll({ where: { dataset: 'exceptions' } })).filter((r) => String(r.data && r.data[0]).toLowerCase() === String(row[0]).toLowerCase() && String(r.id) !== String(ignoreId));
        if (same.length) errs.push(`Case ${row[0]} already exists.`);
      }
    }
    return errs;
  }

  static async add(key, row, userId = null) {
    await Store.seed(key);
    const { DatasetRecord } = models();
    const min = php.intval(await DatasetRecord.min('position', { where: { dataset: key } }));
    return DatasetRecord.create({ dataset: key, position: min - 1, data: row, created_by: userId, updated_by: userId });
  }
}

Store.SEED_ROWS = 12;

module.exports = Store;
