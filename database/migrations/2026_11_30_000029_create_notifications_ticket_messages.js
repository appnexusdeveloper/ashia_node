'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Customer-app in-app notifications (written by event listeners).
    await S.create('notifications', {
      id: S.id(), customer_id: S.fk('customers').index(), type: S.string(24), title: S.string(120), body: S.string(255).nullable(),
      data: S.json().nullable(), read_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    // Conversation on a support ticket (customer <-> agent).
    await S.create('ticket_messages', {
      id: S.id(), ticket_id: S.fk('tickets').index(), sender: S.string(10), body: S.string(1000), ...S.timestamps(),
    });
    // Free-text detail on a claim submitted from the app.
    await S.addColumns('claims', { description: S.string(500).nullable() });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('claims', ['description']); await qi.dropTable('ticket_messages'); await qi.dropTable('notifications'); },
};
