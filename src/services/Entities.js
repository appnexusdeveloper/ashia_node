'use strict';
const { QueryTypes } = require('sequelize');
const models = require('../models');
const { sequelize, Customer, User } = models;
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const Domain = require('./Domain');

const { fail, dayjs } = k;
const num = (v) => Number(String(v).trim());                    // numeric value of an is_numeric() input
const mbLen = (s) => Array.from(String(s)).length;
const tx = (t, o = {}) => ({ ...o, transaction: t });
/** DB timestamp (string from sqlite / Date from pg) as a dayjs. */
const ts = (v) => (typeof v === 'string' ? dayjs.utc(v) : dayjs(v));
const nowTs = () => dayjs.utc().format('YYYY-MM-DD HH:mm:ss');

// ── raw table helpers (Illuminate DB::table equivalents; portable SQL) ──
const T = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const select = (sql, replacements = {}, t = null) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction: t });
/** where-array => [sql fragment starting with " AND ", replacements] */
function whereArr(w, prefix = 'w') {
  let sql = ''; const rep = {}; let n = 0;
  for (const [key, v] of Object.entries(w || {})) { sql += ` AND ${T(key)} = :${prefix}${n}`; rep[prefix + n] = v; n++; }
  return [sql, rep];
}
const forUpdate = () => (sequelize.getDialect() === 'postgres' ? ' FOR UPDATE' : '');
const cnt = async (sql, rep, t = null) => parseInt((await select(sql, rep, t))[0].c, 10) || 0;

/**
 * Spec-driven real tables for the directory / pipeline screens:
 * agents, vendors, departments, employees, leads, campaigns, offers, tickets, commissions.
 *
 * Each spec maps screen column index => [field, type, required, extra]. Types:
 *   str(max) int money date rating pct enum(list) ref([table, nameColumn, where]) user
 * Optional keys: code, unique, status/initial/flow/final/restricted/roles/lock/work_needs,
 * delete_status, computed (read-only derived columns), display (override), after (hook).
 * Every callback (protect / computed / display / after) may be async.
 */
class Entities {
  static specs() {
    if (Entities._specs) return Entities._specs;
    const count = (tbl, fk) => async (r) => cnt(`SELECT COUNT(*) AS c FROM ${T(tbl)} WHERE ${T(fk)} = :id AND deleted_at IS NULL`, { id: r.id });
    const base = {
      agents: {
        table: 'agents', code: [1, 'code', 'AGT-', 10080], unique: 'name', status: 7,
        cols: { 0: ['name', 'str', true, 120], 2: ['country', 'str', false, 60], 3: ['routes', 'int', false], 4: ['commission_pct', 'pct', false],
          5: ['rating', 'rating', false], 6: ['contract_ends', 'date', false], 7: ['status', 'enum', true, ['Active', 'Pending', 'Suspended']] },
        protect: async (r) => ((await cnt('SELECT COUNT(*) AS c FROM "commissions" WHERE agent_id = :id', { id: r.id })) > 0 ? 'This agent has commission statements. Suspend the agent instead.' : null),
      },
      vendors: {
        table: 'vendors', code: [1, 'code', 'VND-', 20200], unique: 'name', status: 6,
        cols: { 0: ['name', 'str', true, 120], 2: ['category', 'enum', true, ['Fuel', 'Spare parts', 'Insurance', 'IT Services', 'Security', 'Tyres', 'Cleaning', 'Other']],
          3: ['contact', 'str', false, 120], 5: ['rating', 'rating', false], 6: ['status', 'enum', true, ['Active', 'Pending', 'Suspended']] },
        computed: { 4: async (r) => 0 },   // no vendor-to-expense link yet
      },
      departments: {
        table: 'departments', unique: 'name', status: 5,
        cols: { 0: ['name', 'str', true, 120], 1: ['head', 'str', false, 120], 4: ['budget', 'money', false], 5: ['status', 'enum', true, ['Active', 'Inactive']], 6: ['headcount', 'int', false] },
        computed: {
          2: async (r) => cnt('SELECT COUNT(DISTINCT designation) AS c FROM "employees" WHERE department_id = :id AND deleted_at IS NULL AND designation IS NOT NULL', { id: r.id }),
          3: count('employees', 'department_id'),
        },
        protect: async (r) => ((await cnt('SELECT COUNT(*) AS c FROM "employees" WHERE department_id = :id AND deleted_at IS NULL', { id: r.id })) > 0 ? 'This department still has employees.' : null),
      },
      employees: {
        table: 'employees', code: [1, 'code', 'EMP-', 10300], status: 6,
        cols: { 0: ['name', 'str', true, 120], 2: ['department_id', 'ref', true, ['departments', 'name', { status: 'Active' }]], 3: ['designation', 'str', false, 80],
          4: ['branch', 'str', false, 80], 5: ['joined_on', 'date', true], 6: ['status', 'enum', true, ['Active', 'On Leave', 'Terminated']] },
        stamp: { left_on: (st) => st === 'Terminated' },
      },
      leads: {
        table: 'leads', status: 6, initial: 'New',
        flow: { New: ['Contacted', 'Lost'], Contacted: ['Qualified', 'Lost'], Qualified: ['Proposal', 'Lost'], Proposal: ['Won', 'Lost'] },
        final: ['Won', 'Lost'], delete_status: ['New'],
        cols: { 0: ['name', 'str', true, 120], 1: ['contact', 'str', false, 120], 2: ['source', 'enum', true, ['Website', 'Referral', 'Trade Fair', 'LinkedIn', 'Cold Call']],
          3: ['est_value', 'money', false], 4: ['owner_id', 'user', false], 5: ['last_contact', 'date', false], 6: ['stage', 'enum', true, ['New', 'Contacted', 'Qualified', 'Proposal', 'Won', 'Lost']] },
        // Workflow: a won lead becomes a customer (once).
        after: async (d, old, status, t) => {
          if (status === 'Won' && old !== 'Won' && !((await Customer.count(tx(t, { paranoid: false, where: { name: d.name } }))) > 0)) {
            await Customer.create({ name: d.name, code: 'CUS-' + (10480 + (await k.maxId(Customer, t)) + 1), kyc_status: 'Pending', status: 'Active' }, tx(t));
          }
        },
      },
      campaigns: {
        table: 'campaigns', unique: 'name', status: 6, initial: 'Draft',
        flow: { Draft: ['Scheduled'], Scheduled: ['Live', 'Draft'], Live: ['Completed'] }, final: ['Completed'], delete_status: ['Draft'],
        cols: { 0: ['name', 'str', true, 120], 1: ['channel', 'enum', true, ['Email', 'SMS', 'Push', 'Email + SMS']], 2: ['audience', 'int', false],
          5: ['starts_on', 'date', true], 6: ['status', 'enum', true, ['Draft', 'Scheduled', 'Live', 'Completed']], 7: ['message', 'str', false, 300] },
        computed: {
          3: async (r) => {
            const sent = await cnt('SELECT COUNT(*) AS c FROM campaign_recipients WHERE campaign_id = :id AND sent_at IS NOT NULL', { id: r.id });
            const clicked = await cnt('SELECT COUNT(*) AS c FROM campaign_recipients WHERE campaign_id = :id AND clicked_at IS NOT NULL', { id: r.id });
            return sent ? (clicked / sent * 100).toFixed(1).replace(/\.0$/, '') + '%' : '—';
          },
          4: async (r) => cnt('SELECT COUNT(DISTINCT cr.id) AS c FROM campaign_recipients cr WHERE cr.campaign_id = :id AND cr.clicked_at IS NOT NULL AND EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = cr.customer_id AND b.deleted_at IS NULL AND b.created_at >= cr.clicked_at)', { id: r.id }),
        },
        after: async (d, old, status, t, id) => { if (status === 'Live' && old !== 'Live' && /SMS|Push/.test(d.channel)) require('./Campaigns').launch(d, id); },
      },
      offers: {
        table: 'offers', unique: 'code', status: 5, initial: 'Draft',
        flow: { Draft: ['Active'], Active: ['Expired'] }, final: ['Expired'], delete_status: ['Draft'],
        cols: { 0: ['code', 'str', true, 30], 1: ['description', 'str', true, 190], 3: ['usage_limit', 'int', false], 4: ['valid_until', 'date', true],
          5: ['status', 'enum', true, ['Draft', 'Active', 'Expired']] },
        computed: { 2: async (r) => cnt('SELECT COUNT(*) AS c FROM "bookings" WHERE UPPER(offer_code) = UPPER(:c) AND deleted_at IS NULL', { c: r.code }) },
      },
      tickets: {
        table: 'tickets', code: [0, 'number', 'TKT-', 48900, true], status: 6, initial: 'Open',
        flow: { Open: ['In Progress', 'Escalated'], 'In Progress': ['Resolved', 'Escalated'], Escalated: ['In Progress', 'Resolved'] },
        final: ['Resolved'], work_needs: 4, delete_status: ['Open'],
        stamp: { first_response_at: (st) => st !== 'Open' },
        cols: { 1: ['subject', 'str', true, 190], 2: ['requester', 'str', true, 120], 3: ['priority', 'enum', true, ['Low', 'Medium', 'High', 'Critical']],
          4: ['assignee_id', 'user', false], 6: ['status', 'enum', true, ['Open', 'In Progress', 'Escalated', 'Resolved']],
          7: ['customer_id', 'ref', false, ['customers', 'name', { status: 'Active' }]], 8: ['shipment_id', 'ref', false, ['shipments', 'number', {}]],
          9: ['channel', 'enum', true, ['App', 'Phone', 'Email', 'WhatsApp']], 10: ['csat', 'rating', false] },
        computed: {
          5: async (r) => {
            if (r.status === 'Resolved') return '—';
            const target = ts(r.created_at).add(Entities.SLA_HOURS[r.priority] ?? 24, 'hour');
            const left = Math.floor(target.diff(dayjs(), 'hour', true));   // now()->diffInHours(target, false)
            return left < 0 ? 'Breached' : (left >= 48 ? Math.trunc(left / 24) + 'd left' : left + 'h left');
          },
        },
      },
      commissions: {
        table: 'commissions', code: [0, 'number', 'COM-', 20200, true], status: 6, initial: 'Pending',
        flow: { Pending: ['Approved'], Approved: ['Paid'] }, final: ['Paid'], restricted: ['Approved', 'Paid'], roles: Entities.FINANCE,
        lock: ['Approved'], delete_status: ['Pending'],
        cols: { 1: ['agent_id', 'ref', true, ['agents', 'name', { status: 'Active' }]], 2: ['period', 'str', true, 20], 3: ['shipments', 'int', false],
          4: ['amount', 'money', true], 5: ['due_on', 'date', true], 6: ['status', 'enum', true, ['Pending', 'Approved', 'Paid']] },
        display: { 6: (r) => (r.status !== 'Paid' && ts(k.ymd(r.due_on)).isBefore(dayjs()) ? 'Overdue' : r.status) },
      },
    };
    return (Entities._specs = { ...base, ...require('./EntitiesExtra')(Entities) });
  }

  static handles(ds) {
    return Object.prototype.hasOwnProperty.call(Entities.specs(), ds);
  }

  static readonly(ds) {
    const s = Entities.specs()[ds];
    return [...Object.keys(s.computed || {}).map(Number), ...((s.code && s.code[4] !== undefined) ? [s.code[0]] : [])];
  }

  static async options(ds) {
    const o = {};
    for (const [i, c] of Object.entries(Entities.specs()[ds].cols)) {
      const [type, extra] = [c[1], c[3] ?? null];
      switch (type) {
        case 'enum': o[i] = extra; break;
        case 'ref': {
          const [w, rep] = whereArr(extra[2]);
          o[i] = (await select(`SELECT ${T(extra[1])} AS v FROM ${T(extra[0])} WHERE deleted_at IS NULL${w} ORDER BY ${T(extra[1])} ASC`, rep)).map((r) => r.v);
          break;
        }
        case 'user': o[i] = (await User.findAll({ where: { is_active: true }, order: [['name', 'ASC']], attributes: ['name'] })).map((u) => u.name); break;
        default: break;   // null => dropped (array_filter); empty lists are kept: an empty dropdown tells the user to create the parent record first
      }
    }
    return o;
  }

  // ───────────── read

  static async table(ds) {
    const s = Entities.specs()[ds];
    const maps = {};
    for (const c of Object.values(s.cols)) {
      const [f, t, x] = [c[0], c[1], c[3] ?? null];
      if (t === 'ref') {
        maps[f] = {};
        for (const r of await select(`SELECT id, ${T(x[1])} AS v FROM ${T(x[0])}`)) maps[f][r.id] = r.v;
      }
      if (t === 'user') {
        maps[f] = {};
        for (const u of await User.findAll({ attributes: ['id', 'name'] })) maps[f][u.id] = u.name;
      }
    }
    const width = Math.max(...Object.keys(s.cols).map(Number), ...Object.keys(s.computed || {}).map(Number), s.code ? s.code[0] : 0) + 1;
    const rows = [];
    const ids = [];
    const list = await Domain.rows({ sql: `SELECT * FROM ${T(s.table)} WHERE deleted_at IS NULL${s.scope ? ' AND ' + Object.keys(s.scope).map((c) => `${T(c)} = '${String(s.scope[c]).replace(/[^A-Za-z0-9_-]/g, '')}'`).join(' AND ') : ''} ORDER BY id DESC` });
    for (const r of list) {
      const row = new Array(width).fill('');
      if (s.code) {
        row[s.code[0]] = r[s.code[1]];
      }
      for (const [i, c] of Object.entries(s.cols)) {
        const [f, t] = [c[0], c[1]];
        const v = r[f];
        switch (t) {
          case 'date': row[i] = v ? k.fmtMdY(v) : '—'; break;
          case 'pct': row[i] = php.number_format(php.floatval(v), 1).replace(/0+$/, '').replace(/\.+$/, '') + '%'; break;
          case 'money':
          case 'rating': row[i] = php.floatval(v); break;
          case 'ref':
          case 'user': row[i] = k.nn(maps[f][v], ''); break;
          default: row[i] = v;
        }
      }
      for (const [i, fn] of Object.entries(s.computed || {})) {
        row[i] = await fn(r);
      }
      for (const [i, fn] of Object.entries(s.display || {})) {
        row[i] = await fn(r);
      }
      rows.push(row);
      ids.push(r.id);
    }
    return { rows, ids };
  }

  // ───────────── write

  static async save(ds, id, f, outer = null) {
    const s = Entities.specs()[ds];
    return k.transaction(async (t) => {
      let old = null;
      if (id) {
        old = (await select(`SELECT * FROM ${T(s.table)} WHERE deleted_at IS NULL AND id = :id LIMIT 1${forUpdate()}`, { id }, t))[0] || fail('Record not found.');
      }
      const user = k.authUser();
      const data = {};
      for (const [i, c] of Object.entries(s.cols)) {
        data[c[0]] = await Entities.parse(c[1], k.nn(f[i], ''), c[2], c[3] ?? null, c[0], t);
      }

      const si = s.status ?? null;
      let sf;
      if (si !== null && s.flow) {
        sf = s.cols[si][0];
        const oldStatus = old ? k.nn(old[sf], null) : null;
        const nw = data[sf];
        !id && nw !== s.initial && fail(`New records start as ${s.initial}.`);
        (s.final || []).includes(oldStatus) && fail(`A ${oldStatus} record is final and cannot be changed.`);
        if (id && nw !== oldStatus) {
          (s.flow[oldStatus] || []).includes(nw) || fail(`Status cannot move from ${oldStatus} to ${nw}.`);
          (s.restricted || []).includes(nw) && !(user && await k.gateAllows(user, 'portal.decide-finance'))
            && fail('Only ' + s.roles.map((r) => php.ucwords(r.split('_').join(' '))).join(' or ') + ' can set this status.');
        }
        if (id && nw === oldStatus && (s.lock || []).includes(oldStatus)) {
          fail(`A ${oldStatus} record cannot be edited. Move it to the next status first.`);
        }
        if (s.work_needs !== undefined && nw !== s.initial && php.empty(data[s.cols[s.work_needs][0]])) {
          fail('Assign an owner before work starts.');
        }
      }

      if (s.unique !== undefined) {
        const u = s.unique;
        (await cnt(`SELECT COUNT(*) AS c FROM ${T(s.table)} WHERE ${T(u)} = :v AND id != :id`, { v: data[u], id: id ?? 0 }, t)) > 0 && fail('A record with this ' + u + ' already exists.');
      }
      if (s.code) {
        const [, col, prefix, base] = s.code;
        const given = s.code[4] !== undefined ? '' : php.trim(k.str(k.nn(f[s.code[0]], '')));
        const max = php.intval((await select(`SELECT MAX(id) AS m FROM ${T(s.table)}`, {}, t))[0].m);
        data[col] = (old && k.nn(old[col], null) !== null) ? old[col] : (k.truthy(given) ? given : prefix + (base + max + 1));
        (await cnt(`SELECT COUNT(*) AS c FROM ${T(s.table)} WHERE ${T(col)} = :v AND id != :id`, { v: data[col], id: id ?? 0 }, t)) > 0 && fail('This ID already exists.');
      }
      if (s.scope) Object.assign(data, s.scope);
      if (!id && s.defaults) Object.assign(data, s.defaults());
      if (s.before) await s.before(data, sf !== undefined ? (old ? k.nn(old[sf], null) : null) : null, sf !== undefined ? data[sf] : '', t, id);
      const colList = Object.keys(await sequelize.getQueryInterface().describeTable(s.table, { transaction: t }));
      if (colList.includes('decided_by') && sf !== undefined && k.nn(data[sf], null) !== (old ? k.nn(old[sf], null) : null)) {
        data.decided_by = user ? user.id : null;
      }

      for (const [col, when] of Object.entries(s.stamp || {})) {   // e.g. first_response_at, left_on: recorded once, on the status change that triggers it
        const stf = s.status !== undefined ? s.cols[s.status][0] : null;
        if ((old ? k.nn(old[col], null) : null) === null && stf && when(k.str(k.nn(data[stf], '')))) {
          data[col] = col === 'left_on' ? k.todayYmd() : nowTs();
        }
      }

      const now = nowTs();
      if (id) {
        const rep = { ...data, updated_at: now, __id: id };
        await sequelize.query(`UPDATE ${T(s.table)} SET ${Object.keys({ ...data, updated_at: now }).map((c) => `${T(c)} = :${c}`).join(', ')} WHERE id = :__id`, { replacements: rep, transaction: t });
      } else {
        const row = { ...data, created_at: now, updated_at: now };
        const keys = Object.keys(row);
        const sql = `INSERT INTO ${T(s.table)} (${keys.map(T).join(', ')}) VALUES (${keys.map((c) => ':' + c).join(', ')})`;
        if (sequelize.getDialect() === 'postgres') {
          id = (await sequelize.query(sql + ' RETURNING "id"', { type: QueryTypes.SELECT, replacements: row, transaction: t }))[0].id;
        } else {
          const res = await sequelize.query(sql, { type: QueryTypes.INSERT, replacements: row, transaction: t });
          id = Array.isArray(res) ? res[0] : res;
        }
      }
      s.after && await s.after(data, sf !== undefined ? (old ? k.nn(old[sf], null) : null) : null, sf !== undefined ? data[sf] : '', t, id);
      // Generic row handle (App\Models\Entity with the table set per instance).
      const E = models.Entity;
      if (E && typeof E.forTable === 'function') {
        const Row = await E.forTable(s.table);
        return Row.build({ id }, { isNewRecord: false });
      }
      return { id, table: s.table };
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    const s = Entities.specs()[ds];
    const t = outer;
    const r = (await select(`SELECT * FROM ${T(s.table)} WHERE deleted_at IS NULL AND id = :id LIMIT 1`, { id }, t))[0] || fail('Record not found.');
    if (s.delete_status && s.status !== undefined) {
      s.delete_status.includes(r[s.cols[s.status][0]]) || fail('Only records that have not been worked on can be deleted.');
    }
    if (s.protect) {
      const msg = await s.protect(r);
      msg && fail(msg);
    }
    await sequelize.query(`UPDATE ${T(s.table)} SET deleted_at = :now WHERE id = :id`, { replacements: { now: nowTs(), id }, transaction: t });
  }

  // ───────────── helpers

  static async parse(type, raw, req, extra, field, t = null) {
    const label = php.ucfirst(field.split('_id').join('').split('_').join(' '));
    const v = typeof raw === 'string' ? php.trim(raw) : raw;
    if (v === '' || v === null || v === undefined || v === '—') {
      req && fail(`${label} is required.`);
      return ['int', 'money', 'rating', 'pct'].includes(type) ? 0 : null;
    }
    switch (type) {
      case 'str':
        mbLen(v) > (extra ?? 120) && fail(`${label} is too long.`);
        return v;
      case 'enum':
        extra.includes(v) || fail(`${label} must be one of: ${extra.join(', ')}.`);
        return v;
      case 'int':
        (php.isNumeric(v) && Math.trunc(num(v)) === num(v) && num(v) >= 0 && num(v) < 1e9) || fail(`${label} must be a whole number.`);
        return Math.trunc(num(v));
      case 'money':
        (php.isNumeric(v) && num(v) >= 0 && num(v) < 1e10) || fail(`${label} must be zero or more.`);
        req && num(v) <= 0 && fail(`${label} must be greater than zero.`);
        return num(v);
      case 'rating':
        (php.isNumeric(v) && num(v) >= 0 && num(v) <= 5) || fail('Rating must be between 0 and 5.');
        return php.round(num(v), 1);
      case 'pct': {
        const n = String(v).replace(/[% ]+$/, '');   // rtrim($v, '% ')
        (php.isNumeric(n) && num(n) >= 0 && num(n) <= 100) || fail(`${label} must be between 0 and 100.`);
        return php.round(num(n), 1);
      }
      case 'date':
        try {
          return k.parseDay(v);
        } catch (e) {
          fail(`${label} is not a valid date.`);
        }
        break;
      case 'ref': {
        const [w, rep] = whereArr(extra[2]);
        const r = (await select(`SELECT id FROM ${T(extra[0])} WHERE deleted_at IS NULL${w} AND ${T(extra[1])} = :v LIMIT 1`, { ...rep, v }, t))[0];
        return r ? r.id : fail(`Please choose an existing / active ${label}.`);
      }
      case 'user': {
        const u = await User.findOne(tx(t, { where: { name: v, is_active: true }, attributes: ['id'] }));
        return u ? u.id : fail('Please choose an existing user.');
      }
    }
    return v;
  }
}

Entities.FINANCE = ['super_admin', 'finance_manager'];
Entities.SLA_HOURS = { Critical: 4, High: 8, Medium: 24, Low: 72 };
Entities._specs = null;

module.exports = Entities;
