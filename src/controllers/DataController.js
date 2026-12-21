'use strict';
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { abort, abort_if, abort_unless, ValidationError } = require('../utils/HttpError');
const { back } = require('../helpers/http');
const requestContext = require('../support/requestContext');
const models = require('../models');
const { DatasetRecord, FormEntry, User } = models;
const db = models.db;
const Mock = require('../support/Mock');
const Portal = require('../support/Portal');
const Store = require('../support/Store');
const Access = require('../support/Access');
const Metrics = require('../support/Metrics');
const Domain = require('../services/Domain');
const ExecutiveDashboard = require('../services/ExecutiveDashboard');
const DatasetRecordRequest = require('../validators/DatasetRecordRequest');
const ScreenFormRequest = require('../validators/ScreenFormRequest');
const BlockRequest = require('../validators/BlockRequest');
const ActionRequest = require('../validators/ActionRequest');
const ToggleRequest = require('../validators/ToggleRequest');

// ---------------------------------------------------------------- PHP-ish helpers
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** $r->input($key, $default): body wins over query string. */
function input(req, key, def = null) {
  const b = req.body && req.body[key];
  if (b !== undefined) return b;
  const q = req.query && req.query[key];
  return q !== undefined ? q : def;
}
/** (array) cast */
function toArray(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (isObj(v)) return v;
  return [v];
}
const entries = (a) => (Array.isArray(a) ? a.map((v, i) => [String(i), v]) : Object.entries(a));
const isEmptyArr = (a) => (Array.isArray(a) ? a.length === 0 : Object.keys(a).length === 0);
const str = (v) => (v === null || v === undefined ? '' : String(v));
const ucfirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const asciiLower = (s) => String(s).replace(/[A-Z]/g, (c) => c.toLowerCase());
const phpTrim = (s) => String(s).replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
const intval = (v) => { const n = parseInt(v, 10); return Number.isNaN(n) ? 0 : n; };
const pad = (n) => String(n).padStart(2, '0');
function nowFmt(f) {
  const d = new Date();
  const Y = d.getFullYear(), m = pad(d.getMonth() + 1), dd = pad(d.getDate()), H = pad(d.getHours()), i = pad(d.getMinutes()), s = pad(d.getSeconds());
  return f === 'Ymd-His' ? `${Y}${m}${dd}-${H}${i}${s}` : `${Y}-${m}-${dd} ${H}:${i}`;
}
const PHP_NUMERIC = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/;
const isNumeric = (v) => (typeof v === 'number' ? Number.isFinite(v) : PHP_NUMERIC.test(v));
const FORMULA_CHARS = '=+-@\t\r';

/** json_encode: lists -> arrays, empty -> [], "/" escaped; unescapedUnicode mimics JSON_UNESCAPED_UNICODE. */
function phpJsonEncode(v, unescapedUnicode = false) {
  const norm = (x) => {
    if (Array.isArray(x)) return x.map(norm);
    if (isObj(x) && !(x instanceof Date)) {
      const ks = Object.keys(x);
      if (ks.length === 0) return [];
      if (ks.every((k, i) => k === String(i))) return ks.map((k) => norm(x[k]));
      const o = {};
      for (const k of ks) o[k] = norm(x[k]);
      return o;
    }
    return x;
  };
  let s = JSON.stringify(norm(v));
  s = s.replace(/\//g, '\\/');
  if (unescapedUnicode) return s.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return s.replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** fputcsv-compatible (delimiter ",", enclosure double-quote, escape backslash, EOL LF). */
function fputcsv(cells) {
  const parts = cells.map((f) => {
    if (!/[,"\\\n\r\t ]/.test(f)) return f;
    let out = '"', escaped = false;
    for (const ch of f) {
      if (ch === '\\') escaped = true;
      else if (!escaped && ch === '"') out += '"';
      else escaped = false;
      out += ch;
    }
    return out + '"';
  });
  return parts.join(',') + '\n';
}

class DataController {
  /** Submitted f[i] values as a dense list indexed by column (missing columns become ''). */
  static cells(req) {
    const f = toArray(input(req, 'f', []));
    const out = [];
    const keys = Array.isArray(f) ? f.map((_, i) => i) : Object.keys(f).map(intval);
    const max = !isEmptyArr(f) ? Math.max(...keys) : -1;
    for (let i = 0; i <= max; i++) {
      const v = Array.isArray(f) ? f[i] : f[String(i)];
      out.push(v === undefined || v === null ? '' : v);
    }
    return out;
  }

  static async audit(req, event, ds, id) {
    const now = new Date();
    await db.table('action_log').insert({
      user_id: req.user ? req.user.id : null, event, label: ucfirst(event) + ' #' + id,
      page: ds, context: req.ip, created_at: now, updated_at: now,
    });
  }

  /** The dataset must exist and the user's role must be able to open a module that shows it. */
  static async check(req, ds) {
    abort_unless(await Store.exists(ds), 404);
    abort_unless(await Portal.canAccessDataset(req.user, ds), 403, 'You do not have access to this dataset.');
  }

  /** users / roles are real tables: only a Super Admin may change them. */
  static guardAccessDs(req, ds) {
    abort_if(ds === 'roles', 403, 'Roles are defined in code (App\\Support\\Access).');
    abort_if(ds === 'users' && req.user.role !== 'super_admin', 403);
  }

  static userFromInput(f) {
    const label = str(f[2]);
    const found = Object.keys(Access.ROLES).find((k) => asciiLower(Access.ROLES[k].label) === asciiLower(label));
    const role = found || 'viewer';
    return {
      name: Array.from(phpTrim(str(f[0]))).slice(0, 120).join(''), email: phpTrim(str(f[1])),
      role, is_active: asciiLower(f[6] === undefined || f[6] === null ? 'Active' : str(f[6])) === 'active',
    };
  }

  /** Optional password typed in the modal (f[7]); '' = unchanged. */
  static passwordFromInput(f) {
    const p = f[7] === undefined || f[7] === null ? '' : String(f[7]);
    if (p === '') return null;
    if (p.length < 8) throw new ValidationError({ f: ['The password must be at least 8 characters.'] });
    if (Buffer.byteLength(p) > 72) throw new ValidationError({ f: ['The password may not be longer than 72 bytes.'] });
    return p;
  }

  static async guardLastAdmin(u, nw) {
    const role = nw.role === undefined || nw.role === null ? 'super_admin' : nw.role;
    const act = nw.is_active === undefined || nw.is_active === null ? true : nw.is_active;
    const losing = u.role === 'super_admin' && u.is_active && (role !== 'super_admin' || !act);
    abort_if(losing && (await User.count({ where: { role: 'super_admin', is_active: true } })) <= 1, 422, 'At least one active Super Admin is required.');
  }

  /** validator($d, ['name'=>'required','email'=>'required|email|unique:users,email[,ignoreId]'])->validate() */
  static async validateUser(d, ignoreId = null) {
    const errors = {};
    if (!d.name) errors.name = ['The name field is required.'];
    if (!d.email) errors.email = ['The email field is required.'];
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) errors.email = ['The email field must be a valid email address.'];
    else {
      const where = { email: d.email };
      if (ignoreId !== null) where.id = { [models.Op.ne]: ignoreId };
      if ((await User.count({ where, paranoid: false })) > 0) errors.email = ['The email has already been taken.'];
    }
    if (Object.keys(errors).length) throw new ValidationError(errors);
  }

  static randomString(n) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < n; i++) s += chars[crypto.randomInt(chars.length)];
    return s;
  }

  static async store(req, res, next) {
    try {
      await DatasetRecordRequest.validate(req);
      const ds = req.params.ds;
      await DataController.check(req, ds);
      DataController.guardAccessDs(req, ds);
      if (ds === 'users') {
        const fin = toArray(input(req, 'f', []));
        const d = DataController.userFromInput(fin);
        await DataController.validateUser(d);
        const given = DataController.passwordFromInput(fin);
        const rounds = parseInt(process.env.BCRYPT_ROUNDS, 10) || 12;
        const password = await bcrypt.hash(given || DataController.randomString(32), rounds);
        const u = await User.create({ ...d, password });
        await DataController.audit(req, 'create', ds, u.id);
        req.flash('ok', given ? 'User created.' : 'User created. They must use "Forgot password" to set a password.');
        return back(req, res);
      }
      if (await Domain.handles(ds)) {
        const m = await Domain.save(ds, null, DataController.cells(req));
        await DataController.audit(req, 'create', ds, m.id);
        req.flash('ok', 'Record added successfully.');
        return back(req, res);
      }
      const row = await Store.clean(ds, toArray(input(req, 'f', [])));
      const vals = Array.isArray(row) ? row : Object.values(row);
      if (vals.filter((v) => v !== '' && v !== null && v !== undefined).length === 0) {
        // Same behaviour as every other validation failure: redirect back with a flashed message
        // instead of leaving the user on a bare "422 Unprocessable Content" page.
        throw new ValidationError({ f: ['Please fill in at least one field before saving.'] });
      }
      const problems = await Store.validate(ds, row);
      if (problems.length) throw new ValidationError({ f: problems });
      const rec = await db.transaction(async () => Store.add(ds, row, req.user.id));
      await DataController.audit(req, 'create', ds, rec.id);
      req.flash('ok', 'Record added successfully.');
      return back(req, res);
    } catch (e) { return next(e); }
  }

  static async update(req, res, next) {
    try {
      await DatasetRecordRequest.validate(req);
      const ds = req.params.ds;
      const id = intval(req.params.id);
      await DataController.check(req, ds);
      DataController.guardAccessDs(req, ds);
      if (ds === 'users') {
        const u = await User.findByPk(id);
        abort_unless(u, 404);
        const fin = toArray(input(req, 'f', []));
        const d = DataController.userFromInput(fin);
        const newPassword = DataController.passwordFromInput(fin);
        if (newPassword) d.password = newPassword; // User model's beforeSave hook bcrypt-hashes it
        await DataController.validateUser(d, u.id);
        abort_if(String(u.id) === String(req.user.id) && !d.is_active, 422, 'You cannot disable your own account.');
        await DataController.guardLastAdmin(u, d);
        await u.update(d);
        await DataController.audit(req, 'update', ds, id);
        req.flash('ok', 'User updated.');
        return back(req, res);
      }
      if (await Domain.handles(ds)) {
        await Domain.save(ds, id, DataController.cells(req));
        await DataController.audit(req, 'update', ds, id);
        req.flash('ok', 'Record updated successfully.');
        return back(req, res);
      }
      const rec = await DatasetRecord.findOne({ where: { dataset: ds, id } });
      abort_unless(rec, 404);
      const cleaned = await Store.clean(ds, toArray(input(req, 'f', [])));
      const problems = await Store.validate(ds, cleaned, rec.id);
      if (problems.length) throw new ValidationError({ f: problems });
      if (ds === 'recon' && rec.data && rec.data[5] === 'Reconciled' && cleaned[5] === 'Reconciled' && (rec.data[3] !== cleaned[3] || rec.data[2] !== cleaned[2])) {
        throw new ValidationError({ f: ['A reconciled item cannot change its amount or reference. Set it back to Pending first.'] });
      }
      if (ds === 'exceptions' && rec.data && rec.data[5] === 'Resolved' && cleaned[5] !== 'Resolved') throw new ValidationError({ f: ['A resolved exception cannot be reopened. Log a new exception instead.'] });
      await rec.update({ data: cleaned, updated_by: req.user.id });
      await DataController.audit(req, 'update', ds, id);
      req.flash('ok', 'Record updated successfully.');
      return back(req, res);
    } catch (e) { return next(e); }
  }

  static async destroy(req, res, next) {
    try {
      const ds = req.params.ds;
      const id = intval(req.params.id);
      await DataController.check(req, ds);
      DataController.guardAccessDs(req, ds);
      if (ds === 'users') {
        const u = await User.findByPk(id);
        abort_unless(u, 404);
        abort_if(String(u.id) === String(req.user.id), 422, 'You cannot delete your own account.');
        await DataController.guardLastAdmin(u, { is_active: false });
        await u.destroy();
        await DataController.audit(req, 'delete', ds, id);
        req.flash('ok', 'User deleted.');
        return back(req, res);
      }
      if (await Domain.handles(ds)) {
        await Domain.delete(ds, id);
        await DataController.audit(req, 'delete', ds, id);
        req.flash('ok', 'Record deleted.');
        return back(req, res);
      }
      const rec = await DatasetRecord.findOne({ where: { dataset: ds, id } });
      abort_unless(rec, 404);
      if (ds === 'recon' && rec.data && rec.data[5] === 'Reconciled') throw new ValidationError({ f: ['A reconciled item cannot be deleted. Set it back to Pending first.'] });
      await rec.destroy(); // soft delete keeps history
      await DataController.audit(req, 'delete', ds, id);
      req.flash('ok', 'Record deleted.');
      return back(req, res);
    } catch (e) { return next(e); }
  }

  /** Generic form submit: persist the entry and, when the screen has a table, add a matching row to it. */
  static async form(req, res, next) {
    try {
      await ScreenFormRequest.validate(req);
      const { module, screen } = req.params;
      const s = await Portal.screen(module, screen);
      abort_unless(s, 404);
      const data = {};
      for (const [k, v] of entries(toArray(input(req, 'f', [])))) if (v !== null && v !== undefined) data[k] = v;

      if (module === 'marketplace' && screen === 'create-load') {
        const Marketplace = require('../services/Marketplace');
        const cust = await require('../models').Customer.findOne({ where: { name: String(data['Customer *'] || '') } });
        if (!cust) throw new ValidationError({ f: ['Please choose an existing customer.'] });
        const l = await Marketplace.postLoad(cust, {
          cargo: data['Cargo Description *'], origin: data['Pickup *'], destination: data['Delivery *'],
          weight_t: data['Weight (t) *'], budget: data['Budget *'], closes_at: data['Bidding Closes'] || null,
          cargo_type: String(data['Cargo Type'] || '').toLowerCase() || null, volume_m3: data['Volume (m³)'], packaging: data['Packaging'], pickup_date: data['Pickup Date'] || null, delivery_date: data['Delivery Date'] || null,
          rate_min: data['Expected Rate From'], rate_max: data['Expected Rate To'], vehicle_type: data['Required Vehicle Type'], special_instructions: data['Special Instructions'],
        }, req.user);
        await DataController.audit(req, 'create', 'marketplace_loads', l.id);
        req.flash('ok', `Load ${l.number} published.`);
        return back(req, res);
      }
      await FormEntry.create({ module, screen, title: s.title, data });

      let added = false;
      for (const b of s.blocks) {
        if ((b.t || '') !== 'table' || !(await Store.exists(b.ds))) continue;
        const cols = (await Mock.table(b.ds, 1)).cols;
        const lower = {};
        for (const [k, v] of Object.entries(data)) lower[asciiLower(k)] = v;
        let row = [];
        let hit = 0;
        for (const c of cols) {
          const label = asciiLower(c.label);
          let val = lower[label] !== undefined ? lower[label] : null;
          if (val === null) {
            for (const [k, v] of Object.entries(lower)) { // loose match: "Customer Name" ~ "Customer"
              if (k !== '' && (k.includes(label) || label.includes(k))) { val = v; break; }
            }
          }
          hit += val !== null ? 1 : 0;
          row.push(val === null ? '—' : val);
        }
        if (hit > 0 && (await Domain.handles(b.ds))) {
          // Real workflow tables: blank the placeholders / computed columns and validate through the service.
          row = row.map((v) => (v === '—' ? '' : v));
          for (const i of await Domain.readonly(b.ds)) row[i] = '';
          const m = await Domain.save(b.ds, null, row);
          await DataController.audit(req, 'create', b.ds, m.id);
          added = true;
        } else if (hit > 0) {
          await Store.add(b.ds, await Store.clean(b.ds, row));
          added = true;
        }
        break;
      }

      req.flash('ok', added ? 'Saved — the new record now appears in the list.' : 'Saved successfully.');
      return back(req, res);
    } catch (e) { return next(e); }
  }

  /** Append one CSV line to `out` (array of strings). Neutralises spreadsheet formula injection. */
  static csvRow(out, cells) {
    const list = Array.isArray(cells) ? cells : Object.values(cells);
    out.push(fputcsv(list.map((c) => {
      let v;
      if (c === null || c === undefined) v = '';
      else if (typeof c === 'boolean') v = c ? '1' : '';
      else if (typeof c === 'number') v = Number.isInteger(c) ? String(c) : String(Number(c.toPrecision(14)));
      else if (typeof c === 'string') v = c;
      else v = phpJsonEncode(c);
      return v !== '' && FORMULA_CHARS.includes(v[0]) && !isNumeric(v) ? "'" + v : v;
    })));
  }

  static async tableToCsv(out, title, ds) {
    const t = await Store.table(ds);
    DataController.csvRow(out, [title]);
    DataController.csvRow(out, t.cols.map((c) => c.label));
    for (const r of t.rows) DataController.csvRow(out, r);
  }

  /** Send the collected CSV (UTF-8 BOM first) as a download. */
  static sendCsv(res, out, filename) {
    const plain = /^[A-Za-z0-9._-]+$/.test(filename);
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
    res.setHeader('Cache-Control', 'no-cache, private');
    res.setHeader('Content-Disposition', 'attachment; filename=' + (plain ? filename : '"' + filename.replace(/"/g, '\\"') + '"'));
    res.write('﻿');
    for (const chunk of out) res.write(chunk);
    res.end();
  }

  /** CSV export of one dataset (all rows straight from the database). */
  static async exportDataset(req, res, next) {
    try {
      const ds = req.params.ds;
      await DataController.check(req, ds);
      const out = [];
      await DataController.tableToCsv(out, ds, ds);
      return DataController.sendCsv(res, out, ds + '-' + nowFmt('Ymd-His') + '.csv');
    } catch (e) { return next(e); }
  }

  /** CSV export of everything on a screen: KPIs plus every table, read from the database. */
  static async exportScreen(req, res, next) {
    try {
      const { module, screen } = req.params;
      let s = await Portal.screen(module, screen);
      abort_unless(s, 404);
      if (module === 'dashboard' && screen !== 'enterprise-overview') { // export the same filtered figures the screen shows
        requestContext.set('metrics.ctx', await ExecutiveDashboard.make(req, req.user));
        try { s = await Metrics.apply(module, screen, s); } finally { requestContext.set('metrics.ctx', null); }
      }
      const out = [];
      const csv = DataController.csvRow;
      csv(out, [s.title, 'Exported ' + nowFmt('Y-m-d H:i')]);
      let wrote = false;
      for (const b of s.blocks) {
        const t = b.t || '';
        if (t === 'executive') {
          // same filters + permissions as the on-screen dashboard
          const D = await ExecutiveDashboard.make(req, req.user);
          const d = await D.data();
          csv(out, []);
          const br = (await D.branches()).find((x) => x.id == D.branchId); // loose == like Collection::firstWhere
          csv(out, ['Filters', (await D.label()) + ' (' + (await D.span()) + ')', D.country === undefined || D.country === null ? 'All Countries' : D.country, br && br.name !== undefined && br.name !== null ? br.name : 'All Branches']);
          csv(out, ['Metric', 'Value', 'Change vs previous period']);
          for (const [label, [val, delta]] of (d.kpis instanceof Map ? [...d.kpis.entries()] : Object.entries(d.kpis))) csv(out, [label, val, delta]);
          csv(out, []);
          csv(out, ['Recent Shipments']);
          csv(out, ['Shipment No.', 'Customer', 'Route', 'Service', 'Status', 'ETA']);
          for (const r of d.recent) csv(out, r.slice(0, 6));
          csv(out, []);
          csv(out, ['Branch Performance']);
          csv(out, ['Branch', 'Country', 'Shipments', 'Bookings', 'Revenue (USD)', 'Growth']);
          for (const r of d.branches) csv(out, [r.name, r.country, r.shipments, r.bookings, r.revenue ?? '—', r.growth[0]]);
          csv(out, []);
          csv(out, ['Country Performance']);
          csv(out, ['Country', 'Branches', 'Bookings', 'Shipments', 'Revenue (USD)']);
          for (const r of d.countries) csv(out, [r.country, r.branches, r.bookings, r.shipments, r.revenue ?? '—']);
          wrote = true;
        } else if (t === 'kpis') {
          csv(out, []);
          csv(out, ['Key figures']);
          csv(out, ['Metric', 'Value', 'Change']);
          for (const k of b.items) csv(out, [k.label, k.value, k.delta]);
          wrote = true;
        } else if (t === 'table' && (await Store.exists(b.ds))) {
          csv(out, []);
          await DataController.tableToCsv(out, b.title, b.ds);
          wrote = true;
        } else if (t === 'info') {
          csv(out, []);
          csv(out, [b.title]);
          for (const p of b.pairs) csv(out, [p[0], p[1]]);
          wrote = true;
        }
      }
      if (!wrote) csv(out, ['No tabular data on this screen.']);
      return DataController.sendCsv(res, out, module + '-' + screen + '-' + nowFmt('Ymd-His') + '.csv');
    } catch (e) { return next(e); }
  }

  /** Save an edited info/profile card. */
  static async block(req, res, next) {
    try {
      await BlockRequest.validate(req);
      const key = str(input(req, 'key')).slice(0, 250);
      abort_if(key === '', 422);
      const data = toArray(input(req, 'd', []));
      const now = new Date();
      await db.table('block_overrides').upsert(
        [{ block_key: key, data: phpJsonEncode(data, true), created_at: now, updated_at: now }],
        ['block_key'], ['data', 'updated_at']
      );
      req.flash('ok', 'Changes saved.');
      return back(req, res);
    } catch (e) { return next(e); }
  }

  /** Log a generic action-button click. */
  static async action(req, res, next) {
    try {
      await ActionRequest.validate(req);
      const now = new Date();
      await db.table('action_log').insert({
        user_id: req.user ? req.user.id : null,
        label: str(input(req, 'label')).slice(0, 190),
        page: str(input(req, 'page')).slice(0, 190),
        context: str(input(req, 'context')).slice(0, 190),
        created_at: now, updated_at: now,
      });
      return res.json({ ok: true });
    } catch (e) { return next(e); }
  }

  static async toggle(req, res, next) {
    try {
      await ToggleRequest.validate(req);
      const key = str(input(req, 'key')).slice(0, 190);
      abort_if(key === '', 422);
      const v = input(req, 'value');
      const value = v === true || (v !== null && v !== undefined && ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase()));
      const now = new Date();
      await db.table('portal_settings').upsert(
        [{ key, value, created_at: now, updated_at: now }],
        ['key'], ['value', 'updated_at']
      );
      return res.json({ ok: true });
    } catch (e) { return next(e); }
  }
}

module.exports = DataController;
