'use strict';
const schema = require('../schema');

/** Configurable issue subcategories (category -> list), edited in support_settings. Additive: never overwrites an existing value. */
const MAP = {
  'Booking Issues': ['Booking not confirmed', 'Wrong booking details', 'Cancellation', 'Rescheduling'],
  'Payment Issues': ['Payment not received', 'Double payment', 'Refund delay', 'Payout delay'],
  'Invoice Issues': ['Wrong amount', 'Missing invoice', 'Tax details'],
  'Documentation Issues': ['Missing document', 'Wrong document', 'Customs paperwork'],
  'Pickup Delays': ['Driver late', 'Driver not arrived', 'Pickup rescheduled'],
  'Delivery Delays': ['Transit delay', 'Customs hold', 'Address problem'],
  'Pickup Problems': ['Cargo not ready', 'Access problem', 'Wrong location'],
  'Delivery Problems': ['Recipient unavailable', 'Wrong address', 'Rejected delivery'],
  'Damaged Shipment': ['Packaging damage', 'Cargo damage', 'Water damage'],
  'Missing Shipment': ['Partly missing', 'Fully missing', 'Wrong item'],
  'Shipment Tracking': ['No tracking update', 'Wrong status', 'Wrong location'],
  'App/Login Issues': ['Cannot log in', 'OTP not received', 'App crash'],
  'GPS and Location Issues': ['GPS not updating', 'Wrong location', 'Permission problem'],
  'Vehicle Problems': ['Breakdown', 'Puncture', 'Maintenance needed'],
  'Route Problems': ['Road closed', 'Wrong route', 'Checkpoint delay'],
  'Accident/Incident Reporting': ['Road accident', 'Theft attempt', 'Injury'],
};
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const [r] = await S.sequelize.query("SELECT key FROM support_settings WHERE key = 'subcategories'");
    if (r.length) return; const now = new Date();
    await S.sequelize.query('INSERT INTO support_settings (key, value, created_at, updated_at) VALUES (:k,:v,:t,:t)', { replacements: { k: 'subcategories', v: JSON.stringify(MAP), t: now } });
  },
  async down({ context: qi }) { const S = schema(qi); await S.sequelize.query("DELETE FROM support_settings WHERE key = 'subcategories'"); },
};
