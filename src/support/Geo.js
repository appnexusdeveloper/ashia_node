'use strict';
const php = require('../utils/compat');

/** City coordinates (Cameroon / Central Africa) and great-circle distance, for dispatch distance estimates. */
class Geo {
  static key(city) {
    let c = php.mb_strtolower(php.trim(city === null || city === undefined ? '' : String(city)));
    c = php.strtr(c, { 'é': 'e', 'è': 'e', 'ê': 'e', 'ï': 'i', "'": '', '’': '', ' ': '' });
    return c === 'pointenoire' ? 'pointe-noire' : c;
  }

  /** Estimated road distance in km between two cities (straight line x 1.3), or null if either is unknown. */
  static roadKm(a, b) {
    const p = Object.prototype.hasOwnProperty.call(Geo.CITIES, Geo.key(a)) ? Geo.CITIES[Geo.key(a)] : null;
    const q = Object.prototype.hasOwnProperty.call(Geo.CITIES, Geo.key(b)) ? Geo.CITIES[Geo.key(b)] : null;
    if (!p || !q) {
      return null;
    }
    const [la1, lo1, la2, lo2] = [p[0], p[1], q[0], q[1]].map(php.deg2rad);
    const h = Math.pow(Math.sin((la2 - la1) / 2), 2) + Math.cos(la1) * Math.cos(la2) * Math.pow(Math.sin((lo2 - lo1) / 2), 2);
    return php.intval(php.round(2 * 6371 * Math.asin(Math.sqrt(h)) * 1.3));
  }
}

Geo.CITIES = {
  'douala': [4.0511, 9.7679], 'yaounde': [3.8480, 11.5021], 'bafoussam': [5.4737, 10.4179], 'garoua': [9.3014, 13.3977],
  'ngaoundere': [7.3167, 13.5833], 'kribi': [2.9400, 9.9100], 'bamenda': [5.9597, 10.1460], 'maroua': [10.5910, 14.3159],
  'bertoua': [4.5770, 13.6847], 'ebolowa': [2.9000, 11.1500], 'limbe': [4.0240, 9.2140], 'kousseri': [12.0770, 15.0310],
  'libreville': [0.4162, 9.4673], 'bangui': [4.3947, 18.5582], 'brazzaville': [-4.2634, 15.2429], 'pointe-noire': [-4.7692, 11.8664],
  'ndjamena': [12.1348, 15.0557], 'kinshasa': [-4.4419, 15.2663], 'luanda': [-8.8390, 13.2894], 'lagos': [6.5244, 3.3792],
  'malabo': [3.7523, 8.7741], 'abuja': [9.0765, 7.3986],
};

module.exports = Geo;
