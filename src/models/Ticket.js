'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Ticket extends Base {
}

module.exports = (sequelize) => {
  Ticket.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    subject: { type: D.STRING(255) },
    requester: { type: D.STRING(120) },
    priority: { type: D.STRING(20) },
    assignee_id: { type: D.BIGINT },
    status: { type: D.STRING(20) },
    first_response_at: { type: D.DATE },
    customer_id: { type: D.BIGINT },
    shipment_id: { type: D.BIGINT },
    channel: { type: D.STRING(20) },
    csat: { type: D.DECIMAL(2, 1) },
  }, { sequelize, modelName: 'Ticket', tableName: 'tickets', paranoid: true });
  return Ticket;
};
