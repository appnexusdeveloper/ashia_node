'use strict';
const schema = require('../schema');
/** Pricing-first quotation workflow: every priced version of a customer quote request is kept as a revision (DRAFT -> SENT -> ACCEPTED / REJECTED / EXPIRED / SUPERSEDED).
 *  A draft is invisible to the customer; a SENT revision is never edited (a change creates revision N+1). Reuses `quotations` (+ `quote_events`, `booking_status_history`). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('quotation_revisions', {
      id: S.id(), quotation_id: S.fk('quotations').index(), revision: S.uint().def(1), status: S.string(16).def('DRAFT').index(),
      quote_number: S.string(32).nullable(), currency: S.string(3).nullable(), components: S.json().nullable(), taxes: S.json().nullable(), rounding_mode: S.string(8).def('none'),
      subtotal: S.decimal(16, 2).nullable(), tax_total: S.decimal(16, 2).nullable(), rounding: S.decimal(16, 2).nullable(), total: S.decimal(16, 2).nullable(),
      validity_days: S.integer().nullable(), valid_until: S.date().nullable(), terms: S.text().nullable(), note: S.string(255).nullable(), conversion: S.json().nullable(), snapshot: S.json().nullable(),
      pricing_key: S.string(64).nullable(), created_by: S.bigint().nullable(), created_by_name: S.string(120).nullable(), sent_by: S.bigint().nullable(), sent_by_name: S.string(120).nullable(), sent_at: S.timestamp().nullable(),
      responded_at: S.timestamp().nullable(), response_reason: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.index('quotation_revisions', ['quotation_id', 'revision'], { unique: true });
    await S.addColumns('quotations', { official_number: S.string(32).nullable().index(), current_revision: S.uint().def(0), response_reason: S.string(255).nullable(), pricing_started_at: S.timestamp().nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('quotation_revisions').catch(() => {});
    await S.dropColumns('quotations', ['official_number', 'current_revision', 'response_reason', 'pricing_started_at']).catch(() => {});
  },
};
