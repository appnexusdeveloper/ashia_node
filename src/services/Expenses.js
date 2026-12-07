'use strict';
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Expense management with an approval workflow.
 * Columns: [Expense, Category, Submitted By, Branch, Amount (USD), Date, Status]
 * Pending -> Approved | Rejected;  Approved -> Paid.  Decided expenses are locked.
 * Only Super Admin / Finance Manager may approve, reject or mark paid.
 */
class Expenses {
  static CATEGORIES = ['Fuel', 'Maintenance', 'Tolls', 'Port fees', 'Permits', 'Office', 'Travel', 'Insurance', 'Warehouse', 'Payroll', 'Other'];
  static STATUS = ['Pending', 'Approved', 'Rejected', 'Paid'];
  static DECIDERS = ['super_admin', 'finance_manager'];

  static handles(ds) { return ds === 'expenses'; }

  static readonly(ds) { return [0]; }

  static async options(ds) {
    const u = await models.User.findAll({ attributes: ['name'], where: { is_active: true }, order: [['name', 'ASC']] });
    return { 1: Expenses.CATEGORIES, 2: u.map((x) => x.name), 6: Expenses.STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    for (const e of await Domain.rows(models.Expense, { include: [{ association: 'submitter' }], order: [['id', 'DESC']] })) {
      rows.push([e.number, e.category, e.submitter.name, e.branch, e.amount, k.fmtMdY(e.spent_on), e.status]);
      ids.push(e.id);
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      const e = id ? await k.findOrFail(models.Expense, id, k.lock(t)) : models.Expense.build({});
      const user = k.authUser();
      const canDecide = !!(user && await k.gateAllows(user, 'portal.decide-finance'));
      const old = id ? e.status : null;
      const status = Expenses.pick(k.nn(f[6], ''), 'Status', Expenses.STATUS, id ? old : 'Pending');

      if (id && ['Rejected', 'Paid'].includes(old)) {
        Expenses.fail(`A ${old} expense is final and cannot be changed.`);
      }
      if (status !== k.nn(old, 'Pending')) {
        canDecide || Expenses.fail('Only a Super Admin or Finance Manager can approve, reject or pay expenses.');
        const allowed = { 'Pending': ['Approved', 'Rejected'], 'Approved': ['Paid'] }[k.nn(old, 'Pending')] || [];
        allowed.includes(status) || Expenses.fail('An expense cannot move from ' + k.nn(old, 'Pending') + ` to ${status}.`);
      } else if (old === 'Approved') {
        Expenses.fail('An approved expense cannot be edited. Mark it Paid or contact finance.');
      }
      if (!id && status !== 'Pending') {
        Expenses.fail('New expenses start as Pending.');
      }

      const amount = k.nn(f[4], '');
      (php.isNumeric(amount) && Number(amount) > 0 && Number(amount) < 1e10) || Expenses.fail('Amount must be greater than zero.');
      const by = php.trim(k.str(k.nn(f[2], '')));
      const submitter = by === '' ? user : await models.User.findOne({ where: { name: by }, transaction: t });
      submitter || Expenses.fail('Please choose an existing user as submitter.');
      let date;
      try {
        date = php.trim(k.str(k.nn(f[5], ''))) === '' ? k.todayYmd() : k.parseDay(f[5]);
      } catch (err) {
        Expenses.fail('Date is not valid.');
      }
      k.isFutureDay(date) && Expenses.fail('The expense date cannot be in the future.');

      e.set({
        number: e.number || 'EXP-' + (60300 + await k.maxId(models.Expense, t) + 1),
        category: Expenses.pick(k.nn(f[1], ''), 'Category', Expenses.CATEGORIES),
        user_id: submitter.id, branch: Expenses.text(k.nn(f[3], null)), amount, spent_on: date, status,
        decided_by: status !== k.nn(old, 'Pending') ? user.id : e.decided_by,
      });
      await e.save({ transaction: t });
      return e;
    }, outer);
  }

  static async delete(ds, id) {
    const e = await k.findOrFail(models.Expense, id);
    ['Pending', 'Rejected'].includes(e.status) || Expenses.fail('Approved and paid expenses are part of the books and cannot be deleted.');
    await e.destroy();
  }

  static fail(msg) { return k.fail(msg); }

  static text(v) {
    v = php.trim(k.str(v));
    [...v].length > 80 && Expenses.fail('Branch is too long.');
    return v === '' ? null : v;
  }

  static pick(v, label, allowed, def = null) { return k.pick(v, label, allowed, def); }
}

module.exports = Expenses;
