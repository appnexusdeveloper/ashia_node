'use strict';
/**
 * Driver safety. Events (harsh braking, speeding, accident, near miss, violation) are recorded in `safety_events`;
 * the per-driver table is computed from them - nothing is typed in twice.
 * Score = 100 - sum of event weights in the last 90 days (clamped to 0-100). Weights: harsh braking 2, speeding 2,
 * violation 5, near miss 5, accident 15; High severity counts x2, Medium x1.5.
 * Column order: [Driver, Safety Score, Harsh Braking, Speeding Events, Incidents (12m), Last Event, Rating]
 */
const dayjs = require('dayjs');
const k = require('../utils/serviceKit');
const { sequelize, QueryTypes } = require('../models');

const WEIGHT = { 'Harsh braking': 2, Speeding: 2, Violation: 5, 'Near miss': 5, Accident: 15 };
const SEV = { Low: 1, Medium: 1.5, High: 2 };
const q = (sql, replacements = {}) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements });

class Safety {
  static handles(ds) { return ds === 'safety'; }
  static readonly() { return [0, 1, 2, 3, 4, 5, 6]; }
  static async options() { return {}; }
  static async save() { return k.fail('Safety figures are calculated from recorded events. Add an event under "Safety Events" instead.'); }
  static async delete() { return k.fail('Safety figures are calculated from recorded events and cannot be deleted.'); }

  /** [{ driver, rating, score, harsh, speeding, incidents, last }] for every driver. */
  static async scores() {
    const drivers = await q('SELECT id, name, rating FROM drivers WHERE deleted_at IS NULL ORDER BY name');
    const ev = await q('SELECT driver_id, event_type, severity, occurred_on FROM safety_events WHERE deleted_at IS NULL AND occurred_on >= :d', { d: dayjs().subtract(12, 'month').format('YYYY-MM-DD') });
    const cut90 = dayjs().subtract(90, 'day').format('YYYY-MM-DD');
    return drivers.map((d) => {
      const mine = ev.filter((e) => String(e.driver_id) === String(d.id));
      const penalty = mine.filter((e) => k.ymd(e.occurred_on) >= cut90).reduce((a, e) => a + (WEIGHT[e.event_type] || 0) * (SEV[e.severity] || 1), 0);
      return {
        driver: d.name, rating: Number(d.rating) || 0, score: Math.max(0, Math.round(100 - penalty)),
        harsh: mine.filter((e) => e.event_type === 'Harsh braking').length, speeding: mine.filter((e) => e.event_type === 'Speeding').length,
        incidents: mine.filter((e) => ['Accident', 'Near miss'].includes(e.event_type)).length,
        last: mine.length ? mine.map((e) => k.ymd(e.occurred_on)).sort().pop() : null,
      };
    });
  }

  static async table() {
    const s = await Safety.scores();
    return { rows: s.map((x) => [x.driver, x.score, x.harsh, x.speeding, x.incidents, x.last ? k.fmtMdY(x.last) : '—', x.rating]), ids: s.map((x, i) => i + 1) };
  }
}
module.exports = Safety;
