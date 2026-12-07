'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    await S.create('agents', {
      id: S.id(), code: S.string(20).unique(), name: S.string().unique(), country: S.string(60).nullable(), routes: S.uint().def(0),
      commission_pct: S.decimal(4, 1).def(0), rating: S.decimal(2, 1).def(0), contract_ends: S.date().nullable(),
      status: S.string(20).def('Pending').index(), ...tail(),
    });
    await S.create('vendors', {
      id: S.id(), code: S.string(20).unique(), name: S.string().unique(), category: S.string(30), contact: S.string(120).nullable(),
      rating: S.decimal(2, 1).def(0), status: S.string(20).def('Pending').index(), ...tail(),
    });
    await S.create('departments', {
      id: S.id(), name: S.string().unique(), head: S.string(120).nullable(), budget: S.decimal(12, 2).def(0), status: S.string(20).def('Active'), ...tail(),
    });
    await S.create('employees', {
      id: S.id(), code: S.string(20).unique(), name: S.string(), department_id: S.fk('departments'), designation: S.string(80).nullable(),
      branch: S.string(80).nullable(), joined_on: S.date(), status: S.string(20).def('Active').index(), ...tail(),
    });
    await S.create('leads', {
      id: S.id(), name: S.string(), contact: S.string(120).nullable(), source: S.string(30), est_value: S.decimal(12, 2).def(0),
      owner_id: S.fk('users').nullable(), last_contact: S.date().nullable(), stage: S.string(20).def('New').index(), ...tail(),
    });
    await S.create('campaigns', {
      id: S.id(), name: S.string().unique(), channel: S.string(30), audience: S.uint().def(0), starts_on: S.date(),
      status: S.string(20).def('Draft').index(), ...tail(),
    });
    await S.create('offers', {
      id: S.id(), code: S.string(30).unique(), description: S.string(), usage_limit: S.uint().def(0), valid_until: S.date(),
      status: S.string(20).def('Draft').index(), ...tail(),
    });
    await S.create('tickets', {
      id: S.id(), number: S.string(20).unique(), subject: S.string(), requester: S.string(120), priority: S.string(20),
      assignee_id: S.fk('users').nullable(), status: S.string(20).def('Open').index(), ...tail(),
    });
    await S.create('commissions', {
      id: S.id(), number: S.string(20).unique(), agent_id: S.fk('agents'), period: S.string(20), shipments: S.uint().def(0),
      amount: S.decimal(12, 2), due_on: S.date(), status: S.string(20).def('Pending').index(), decided_by: S.fk('users').nullable(), ...tail(),
    });
    await S.create('driver_payouts', {
      id: S.id(), number: S.string(20).unique(), driver_id: S.fk('drivers'), allowance: S.decimal(12, 2), bonus: S.decimal(12, 2).def(0),
      method: S.string(30), status: S.string(20).def('Pending').index(), decided_by: S.fk('users').nullable(), ...tail(),
    });
    await S.addColumns('dispatches', { driver_payout_id: S.fk('driver_payouts', { nullOnDelete: true }) });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('dispatches', ['driver_payout_id']);
    await S.drop('driver_payouts', 'commissions', 'tickets', 'offers', 'campaigns', 'leads', 'employees', 'departments', 'vendors', 'agents');
  },
};
