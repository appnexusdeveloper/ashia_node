'use strict';
const schema = require('../schema');
/** Master Data: notification events/templates/email log, languages/translations, system settings (+audit). Credentials are NOT stored here (they stay in .env). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('notification_events', { id: S.id(), event_key: S.string(60).unique(), label: S.string(120), enabled: S.boolean().def(true), channels: S.string(60).def('email'), subject: S.string(200), body: S.text(), recipients: S.string(300).nullable(), ...T() });
    await S.create('email_log', { id: S.id(), event_key: S.string(60).nullable().index(), to_email: S.string(200), subject: S.string(300), status: S.string(12).index(), error: S.text().nullable(), dedupe_key: S.string(120).nullable().index(), ...T() });
    await S.create('languages', { id: S.id(), code: S.string(10).unique(), name: S.string(80), locale: S.string(20), direction: S.string(3).def('ltr'), is_default: S.boolean().def(false), status: S.string(10).def('Active'), ...T() });
    await S.create('translations', { id: S.id(), lang: S.string(10).index(), key: S.string(160), value: S.text(), module: S.string(60).def('general'), description: S.string(200).nullable(), status: S.string(10).def('Active'), ...T() });
    await qi.addIndex('translations', ['lang', 'key'], { unique: true, name: 'translations_lang_key_uq' });
    await S.create('system_settings', { id: S.id(), key: S.string(80).unique(), value: S.text().nullable(), ...T() });
    await S.create('system_settings_audit', { id: S.id(), key: S.string(80).index(), old_value: S.text().nullable(), new_value: S.text().nullable(), user_id: S.bigint().nullable(), ...T() });
    const now = new Date(); const ev = [
      ['booking_created', 'Booking Created', 'Booking {{booking_number}} received', 'Hello {{name}},\n\nWe received your booking {{booking_number}}.'], ['booking_confirmed', 'Booking Confirmed', 'Booking {{booking_number}} confirmed', 'Hello {{name}},\n\nYour booking {{booking_number}} is confirmed.'],
      ['shipment_dispatched', 'Shipment Dispatched', 'Shipment {{shipment_number}} dispatched', 'Hello {{name}},\n\nShipment {{shipment_number}} is on its way.'], ['shipment_delivered', 'Shipment Delivered', 'Shipment {{shipment_number}} delivered', 'Hello {{name}},\n\nShipment {{shipment_number}} was delivered.'],
      ['payment_received', 'Payment Received', 'Payment of {{amount}} received', 'Hello {{name}},\n\nWe received your payment of {{amount}}.'], ['invoice_generated', 'Invoice Generated', 'Invoice {{invoice_number}}', 'Hello {{name}},\n\nInvoice {{invoice_number}} for {{amount}} is ready.'],
      ['ticket_created', 'Support Ticket Created', 'Ticket {{ticket_number}} opened', 'Hello {{name}},\n\nYour support ticket {{ticket_number}} was created.'], ['claim_approved', 'Claim Approved', 'Claim {{claim_number}} approved', 'Hello {{name}},\n\nYour claim {{claim_number}} was approved.'],
      ['refund_processed', 'Refund Processed', 'Refund of {{amount}} processed', 'Hello {{name}},\n\nYour refund of {{amount}} was processed.'],
    ].map(([event_key, label, subject, body]) => ({ event_key, label, enabled: false, channels: 'email', subject, body, recipients: null, created_at: now, updated_at: now }));
    await qi.bulkInsert('notification_events', ev);
    await qi.bulkInsert('languages', [{ code: 'en', name: 'English', locale: 'en-US', direction: 'ltr', is_default: true, status: 'Active', created_at: now, updated_at: now }, { code: 'fr', name: 'French', locale: 'fr-FR', direction: 'ltr', is_default: false, status: 'Active', created_at: now, updated_at: now }]);
  },
  async down({ context: qi }) { for (const t of ['system_settings_audit', 'system_settings', 'translations', 'languages', 'email_log', 'notification_events']) await qi.dropTable(t); },
};
