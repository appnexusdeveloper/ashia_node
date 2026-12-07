'use strict';

const B = require('../B');

/**
 * Port of the PHP `Presets` trait: base class holding the screen helper statics.
 * PartN classes `extends Presets` (static inheritance replaces `use Presets;`).
 */
class Presets {
  /** A screen: title, blocks, description, header actions ['Label|icon|primary'] */
  static s(title, blocks, desc = '', actions = []) {
    return { title, blocks, desc, actions };
  }

  static mod(title, icon, screens, color = 'blue') {
    return { title, icon, screens, color };
  }

  /** List screen: KPIs + optional charts + table */
  static lst(title, ds, kpis, o = {}) {
    o = { ...{ desc: '', actions: ['Export|download', 'Add New|plus|primary'], charts: [], tabs: [], n: null, tableTitle: null, extra: [] }, ...o };
    let blocks = [];
    if (kpis && kpis.length) blocks.push(B.kpis(...kpis));
    for (const c of o.charts) blocks.push(c);
    blocks = blocks.concat(o.extra);
    blocks.push(B.table(o.tableTitle != null ? o.tableTitle : title, ds, 12, { filters: true, select: true, tabs: o.tabs, n: o.n }));
    return Presets.s(title, blocks, o.desc, o.actions);
  }

  /** Standard donut items */
  static donut(a) {
    return Object.entries(a).map(([k, v]) => [k, v]);
  }

  static approvalActions() {
    return ['Reject|x', 'Approve|check|primary'];
  }
}

module.exports = Presets;
