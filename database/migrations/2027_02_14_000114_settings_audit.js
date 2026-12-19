'use strict';
const schema = require('../schema');
/** Item R13: every Smart Alert / geofence settings save is recorded (who, when, old and new value). Read it at GET /admin/smart-alert-api/settings-audit. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.create('smart_alert_settings_audit', { id: S.id(), name: S.string(60).index(), old_value: S.text().nullable(), new_value: S.text().nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ip: S.string(45).nullable(), ...S.timestamps() }); },
  async down({ context: qi }) { await qi.dropTable('smart_alert_settings_audit'); },
};
