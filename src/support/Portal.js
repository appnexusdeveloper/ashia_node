'use strict';
const Access = require('./Access');

let _mods = null;
let _dsMap = null;

class Portal {
  static modules() {
    if (_mods === null) {
      // required lazily so that circular requires between support files cannot bite
      const Part1 = require('./screens/Part1');
      const Part2 = require('./screens/Part2');
      const Part3 = require('./screens/Part3');
      const Part4 = require('./screens/Part4');
      const Part5 = require('./screens/Part5');
      const PartTrade = require('./screens/PartTrade');
      // array_merge of string-keyed arrays: later wins, first position kept
      _mods = Object.assign({}, Part1.modules(), Part2.modules(), Part3.modules(), Part4.modules(), Part5.modules(), PartTrade.modules());
    }
    return _mods;
  }

  static module(key) {
    const m = Portal.modules();
    return Object.prototype.hasOwnProperty.call(m, key) ? m[key] : null;
  }

  static screen(mod, slug) {
    const m = Portal.module(mod);
    if (!m || !m.screens || !Object.prototype.hasOwnProperty.call(m.screens, slug)) return null;
    return m.screens[slug];
  }

  static firstScreen(mod) {
    return Object.keys(Portal.module(mod).screens)[0];
  }

  /** Modules whose screens contain a table for this dataset. */
  static datasetModules(ds) {
    if (_dsMap === null) {
      _dsMap = new Map();
      for (const [mk, m] of Object.entries(Portal.modules())) {
        for (const s of Object.values(m.screens)) {
          for (const b of s.blocks) {
            if ((b.t !== undefined && b.t !== null ? b.t : '') === 'table') {
              if (!_dsMap.has(b.ds)) _dsMap.set(b.ds, new Map());
              _dsMap.get(b.ds).set(mk, true);
            }
          }
        }
      }
    }
    return _dsMap.has(ds) ? Array.from(_dsMap.get(ds).keys()) : [];
  }

  /** A dataset is reachable by roles that can open a module showing it; Super Admin reaches every dataset. */
  static canAccessDataset(u, ds) {
    if (u && u.is_active && u.role === 'super_admin') {
      return true;
    }
    for (const m of Portal.datasetModules(ds)) {
      // the dashboard module is open to every signed-in user, so it must not widen access to the underlying data
      if (m !== 'dashboard' && Access.can(u, m)) {
        return true;
      }
    }
    return false;
  }

  static totalScreens() {
    return Object.values(Portal.modules()).reduce((a, m) => a + Object.keys(m.screens).length, 0) + 6;
  }
}

/** Sidebar grouping (matches the reference screenshot). */
Portal.GROUPS = {
  'OPERATIONS': ['global-ops', 'shipments', 'bookings', 'dispatch', 'marketplace', 'international', 'trade', 'smart-wms'],
  'BUSINESS MANAGEMENT': ['customers', 'transporters', 'drivers', 'fleet', 'branches', 'agents', 'vendors', 'business'],
  'FINANCE & GROWTH': ['finance', 'payments', 'pricing', 'crm'],
  'SUPPORT & PEOPLE': ['support', 'hr'],
  'ADMINISTRATION': ['users', 'master', 'integrations', 'reports', 'monitoring'],
};

module.exports = Portal;
