'use strict';
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const { Op, literal } = require('sequelize');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Customs declarations: [Declaration, Shipment, Border / Port, Broker, Duties (USD), Submitted, Status]
 * One declaration per shipment, only for services that cross a border.
 * Pending -> In Clearance -> Cleared (final) | On Hold -> In Clearance.
 * A shipment of a cross-border service cannot be marked Delivered until its declaration is Cleared.
 */
class Customs {
  static SERVICES = ['International', 'Air Freight', 'Sea Freight'];
  static STATUS = ['Pending', 'In Clearance', 'On Hold', 'Cleared'];
  static CLEARERS = ['super_admin', 'operations_manager'];

  static handles(ds) { return ds === 'customs'; }

  static readonly(ds) { return [0]; }

  static async options(ds) {
    const alias = models.sequelize.getQueryInterface().queryGenerator.quoteIdentifier('Shipment');
    // whereDoesntHave('customs'): no non-deleted declaration for the shipment
    const rows = await models.Shipment.findAll({
      attributes: ['number'],
      where: {
        service: { [Op.in]: Customs.SERVICES }, status: { [Op.notIn]: ['Delivered'] },
        [Op.and]: literal(`NOT EXISTS (SELECT 1 FROM customs_declarations WHERE customs_declarations.shipment_id = ${alias}.id AND customs_declarations.deleted_at IS NULL)`),
      },
      order: [['id', 'DESC']],
    });
    return { 1: rows.map((r) => r.number), 6: Customs.STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    for (const c of await Domain.rows(models.CustomsDeclaration, { include: [{ association: 'shipment', paranoid: false }], order: [['id', 'DESC']] })) {
      rows.push([c.number, (c.shipment ? c.shipment.number : '-'), c.border, c.broker, c.duties, k.fmtMdY(c.submitted_on), c.status]);
      ids.push(c.id);
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      const m = id ? await k.findOrFail(models.CustomsDeclaration, id, k.lock(t)) : models.CustomsDeclaration.build({});
      const user = k.authUser();
      const old = id ? k.nn(m.status, 'Pending') : 'Pending';
      old === 'Cleared' && Customs.fail('A cleared declaration is final and cannot be changed.');
      const status = Customs.pick(k.nn(f[6], ''), 'Status', Customs.STATUS, old);
      !id && status !== 'Pending' && Customs.fail('New declarations start as Pending.');
      if (status !== old) {
        const ok = { 'Pending': ['In Clearance'], 'In Clearance': ['Cleared', 'On Hold'], 'On Hold': ['In Clearance'] }[old] || [];
        ok.includes(status) || Customs.fail(`A declaration cannot move from ${old} to ${status}.`);
        status === 'Cleared' && !(user && await k.gateAllows(user, 'portal.clear-customs')) && Customs.fail('Only a Super Admin or Operations Manager can clear a declaration.');
      }
      const ship = (await models.Shipment.findOne({ where: { number: php.trim(k.str(k.nn(f[1], ''))) }, transaction: t })) || Customs.fail('Please choose an existing shipment.');
      Customs.SERVICES.includes(ship.service) || Customs.fail(`${ship.service} shipments do not need a customs declaration.`);
      id && !k.sameId(m.shipment_id, ship.id) && Customs.fail('The shipment of a declaration cannot be changed.');
      !id && ship.status === 'Delivered' && Customs.fail('This shipment is already delivered.');
      !id && await models.CustomsDeclaration.count({ where: { shipment_id: ship.id }, paranoid: false, transaction: t }) > 0 && Customs.fail('This shipment already has a customs declaration.');

      const broker = php.trim(k.str(k.nn(f[3], ''))) || null;
      status === 'Cleared' && !k.truthy(broker) && Customs.fail('Enter the customs broker before clearing.');
      const duties = k.nn(f[4], '') === '' ? 0 : f[4];
      (php.isNumeric(duties) && Number(duties) >= 0 && Number(duties) < 1e10) || Customs.fail('Duties must be zero or more.');
      const border = php.trim(k.str(k.nn(f[2], '')));
      (border !== '' && [...border].length <= 80) || Customs.fail('Border / Port is required.');
      let date;
      try {
        date = php.trim(k.str(k.nn(f[5], ''))) === '' ? k.todayYmd() : k.parseDay(f[5]);
      } catch (e) {
        Customs.fail('Date is not valid.');
      }
      k.isFutureDay(date) && Customs.fail('The submission date cannot be in the future.');

      m.set({
        number: m.number || 'CUS-' + (88900 + await k.maxId(models.CustomsDeclaration, t) + 1),
        shipment_id: ship.id, border, broker, duties, submitted_on: date, status,
        decided_by: status === 'Cleared' ? user.id : m.decided_by,
      });
      await m.save({ transaction: t });
      return m;
    }, outer);
  }

  static async delete(ds, id) {
    const m = await k.findOrFail(models.CustomsDeclaration, id);
    m.status === 'Pending' || Customs.fail('Only a declaration that has not started clearance can be deleted.');
    await m.destroy();
  }

  /** Called before a shipment is saved as Delivered. */
  static async assertDeliverable(s, service, newStatus, t = null) {
    if (newStatus !== 'Delivered' || !Customs.SERVICES.includes(service)) {
      return;
    }
    const cleared = !!(s && !s.isNewRecord && await models.CustomsDeclaration.count({ where: { shipment_id: s.id, status: 'Cleared' }, transaction: t }) > 0);
    cleared || Customs.fail(`${service} shipments cannot be delivered until their customs declaration is Cleared.`);
  }

  static fail(msg) { return k.fail(msg); }

  static pick(v, label, allowed, def = null) { return k.pick(v, label, allowed, def); }
}

module.exports = Customs;
