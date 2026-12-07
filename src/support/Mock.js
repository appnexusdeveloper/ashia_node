'use strict';
const php = require('../utils/compat');

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** date('M d, Y', strtotime('2026-11-09 N days')) (UTC) */
function dateFrom(baseUtcMs, days, withYear) {
  const d = new Date(baseUtcMs + days * 86400000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return MON[d.getUTCMonth()] + ' ' + dd + (withYear ? ', ' + d.getUTCFullYear() : '');
}
const BASE = Date.UTC(2026, 10, 9);

/**
 * Deterministic mock-data generator for the ASHIA prototype.
 * Column spec: "Label|type|generator"
 */
class Mock {
  static table(key, n = 8) {
    const Datasets = require('./Datasets');
    const def = Datasets.get(key);
    const cols = def.cols;
    n = (def.n !== undefined && def.n !== null) ? def.n : n;
    const seed = php.crc32(key);
    php.mt_srand(seed);
    const out = { cols: [], rows: [] };
    for (const c of cols) {
      const [label, type] = php.array_pad(php.explode('|', c), 2, 'text');
      out.cols.push({ label, type });
    }
    for (let i = 0; i < n; i++) {
      const row = [];
      for (const c of cols) {
        const p = php.explode('|', c);
        row.push(Mock.gen(p[2] !== undefined ? p[2] : 'text', i));
      }
      out.rows.push(row);
    }
    return out;
  }

  static gen(g, i) {
    const parts = php.explode(':', g);
    const k = parts[0];
    const mt = php.mt_rand;
    switch (k) {
      case 'pool': {
        const pool = php.explode(';', g.substring(5));
        return mt(0, 3) === 0 ? pool[mt(0, pool.length - 1)] : pool[(i + mt(0, 1)) % pool.length];
      }
      case 'fixed': {
        const f = php.explode(';', g.substring(6));
        return f[i % f.length];
      }
      case 'seq': {
        const base = parts[2] !== undefined ? parts[2] : 1000;
        return parts[1] + (php.floatval(base) - i * mt(3, 17));
      }
      case 'money':
        return mt(php.intval(parts[1]), php.intval(parts[2]));
      case 'int':
        return mt(php.intval(parts[1]), php.intval(parts[2]));
      case 'pct':
        return mt(php.intval(parts[1]), php.intval(parts[2]));
      case 'date':
        return dateFrom(BASE, php.intval(parts[1]) + mt(0, php.intval(parts[2]) - php.intval(parts[1])), true);
      case 'name': {
        const a = Mock.FIRST[mt(0, Mock.FIRST.length - 1)];
        const b = Mock.LAST[mt(0, Mock.LAST.length - 1)];
        return a + ' ' + b;
      }
      case 'company':
        return Mock.COMPANIES[(i * 3 + mt(0, 2)) % Mock.COMPANIES.length];
      case 'city':
        return Mock.CITIES[mt(0, Mock.CITIES.length - 1)];
      case 'country':
        return Mock.COUNTRIES[mt(0, Mock.COUNTRIES.length - 1)];
      case 'route': {
        const a = mt(0, 9);
        const b = (a + mt(1, 4)) % 10;
        return Mock.CITIES[a] + ' → ' + Mock.CITIES[b];
      }
      case 'plate': {
        const n = mt(100, 999);
        const c1 = String.fromCharCode(65 + mt(0, 25));
        const c2 = String.fromCharCode(65 + mt(0, 25));
        return 'LT-' + n + '-' + c1 + c2;
      }
      case 'phone': {
        const a = mt(50, 99);
        const b = mt(100, 999);
        const c = mt(100, 999);
        return '+237 6' + a + ' ' + b + ' ' + c;
      }
      case 'email': {
        const a = php.strtolower(Mock.FIRST[mt(0, 9)]);
        const b = php.strtolower(Mock.LAST[mt(0, 9)]);
        return a + '.' + b + '@ashialogistics.com';
      }
      case 'rating':
        return php.round(mt(36, 50) / 10, 1);
      default:
        return g;
    }
  }

  /** time-series for charts */
  static series(n, base, vr, seed = 1, trend = 0) {
    php.mt_srand(seed);
    const o = [];
    for (let i = 0; i < n; i++) {
      o.push(Math.max(0, php.intval(php.round(base + base * trend * i / Math.max(1, n) + php.mt_rand(-vr, vr)))));
    }
    return o;
  }

  static days(n = 8) {
    const o = [];
    for (let i = n - 1; i >= 0; i--) {
      o.push(dateFrom(BASE, -(i * Math.floor(30 / Math.max(1, n - 1))), false));
    }
    return o;
  }

  static months(n = 12) {
    return MON.slice(0, n);
  }

  static statusColor(s) {
    s = php.strtolower(s);
    const green = ['delivered', 'active', 'approved', 'paid', 'completed', 'verified', 'resolved', 'online', 'healthy', 'connected', 'success', 'valid', 'settled', 'cleared', 'available', 'confirmed', 'published', 'awarded', 'won', 'accepted', 'operational', 'compliant', 'on time', 'enabled', 'good', 'running', 'reconciled', 'passed', 'present', 'sent'];
    const blue = ['in transit', 'open', 'processing', 'scheduled', 'in progress', 'new', 'assigned', 'loading', 'on trip', 'submitted', 'booked', 'qualified', 'in clearance', 'in storage', 'on route', 'planned', 'live', 'queued', 'contacted', 'proposal'];
    const red = ['delayed', 'failed', 'rejected', 'cancelled', 'expired', 'overdue', 'suspended', 'critical', 'blocked', 'disputed', 'lost', 'down', 'denied', 'damaged', 'high', 'revoked', 'absent', 'disabled', 'error', 'terminated'];
    const amber = ['pending', 'under review', 'at risk', 'warning', 'in review', 'maintenance', 'on hold', 'draft', 'partial', 'due soon', 'expiring', 'negotiating', 'escalated', 'medium', 'on leave', 'unverified', 'review', 'held', 'degraded', 'paused'];
    if (green.includes(s)) return 'green';
    if (blue.includes(s)) return 'blue';
    if (red.includes(s)) return 'red';
    if (amber.includes(s)) return 'amber';
    return 'gray';
  }

  static initials(name) {
    // preg_split('/\s+/', trim($name)) : trim strips " \t\n\r\0\x0B"; \s in PCRE (non-UTF) is ASCII whitespace
    const w = php.trim(name).split(/[ \t\n\r\f\v]+/);
    return php.strtoupper(php.mb_substr(w[0], 0, 1) + (w[1] !== undefined ? php.mb_substr(w[1], 0, 1) : ''));
  }
}

Mock.FIRST = ['Gyan', 'Amina', 'Jean', 'Marie', 'Paul', 'Fatou', 'Ibrahim', 'Grace', 'Samuel', 'Esther', 'David', 'Aïcha', 'Pierre', 'Linda', 'Moussa', 'Chantal', 'Eric', 'Brigitte', 'Hassan', 'Nadine', 'Victor', 'Salomé', 'Joseph', 'Clarisse'];
Mock.LAST = ['Jaiswal', 'Nkomo', 'Mbarga', 'Tchamba', 'Diallo', 'Fouda', 'Ngono', 'Kamga', 'Essomba', 'Bello', 'Ondoa', 'Njoya', 'Mvondo', 'Abena', 'Ateba', 'Zogo', 'Kouam', 'Biyong', 'Nana', 'Tagne'];
Mock.COMPANIES = ['Douala Trading Ltd.', 'Global Commodities SA', 'ABC Industries', 'Afrimart SA', 'Sonara Logistics', 'Equatorial Cargo SA', 'Cameroon Breweries', 'Congo Mining Corp', 'Gabon Timber Co.', 'Bangui Agro Export', 'Atlantic Freight SARL', 'Sahel Transport Group', 'Luanda Petro Services', 'Kribi Port Services', 'Yaoundé Pharma Distribution', 'Savana Cement Ltd.', 'Nord Cotton Union', 'Pan-African Retail', 'Bamenda Coffee Coop', 'Congo Basin Foods'];
Mock.CITIES = ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Ngaoundéré', 'Libreville', 'Bangui', 'Brazzaville', "N'Djamena", 'Kribi', 'Bamenda', 'Luanda', 'Kinshasa', 'Lagos'];
Mock.COUNTRIES = ['Cameroon', 'Gabon', 'Chad', 'Central African Rep.', 'Congo', 'DR Congo', 'Nigeria', 'Angola', 'Equatorial Guinea'];

module.exports = Mock;
