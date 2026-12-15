'use strict';
/** Sanity check of a saved map pin against the entered city / PIN (bounding boxes of the main operating cities; unknown cities are not checked). */
const BOX = { // [minLat, maxLat, minLng, maxLng]
  delhi: [28.40, 28.89, 76.84, 77.35], gurugram: [28.38, 28.55, 76.90, 77.12], mumbai: [18.89, 19.30, 72.77, 73.05], jaipur: [26.75, 27.05, 75.65, 75.95],
  ahmedabad: [22.90, 23.15, 72.45, 72.75], bengaluru: [12.80, 13.15, 77.40, 77.80], chennai: [12.90, 13.25, 80.10, 80.35], kolkata: [22.40, 22.70, 88.20, 88.50],
  hyderabad: [17.20, 17.60, 78.20, 78.70], douala: [3.95, 4.15, 9.60, 9.85], yaounde: [3.75, 3.98, 11.40, 11.62], ndjamena: [12.05, 12.25, 14.95, 15.20],
};
const ALIAS = { 'new delhi': 'delhi', delhi: 'delhi', 'delhi ncr': 'delhi', gurgaon: 'gurugram', gurugram: 'gurugram', mumbai: 'mumbai', bombay: 'mumbai', jaipur: 'jaipur', ahmedabad: 'ahmedabad', bangalore: 'bengaluru', bengaluru: 'bengaluru', chennai: 'chennai', kolkata: 'kolkata', hyderabad: 'hyderabad', douala: 'douala', yaounde: 'yaounde', 'yaoundé': 'yaounde', ndjamena: 'ndjamena', "n'djamena": 'ndjamena' };
const PIN3 = { 110: 'delhi', 122: 'gurugram', 400: 'mumbai', 302: 'jaipur', 380: 'ahmedabad', 560: 'bengaluru', 600: 'chennai', 700: 'kolkata', 500: 'hyderabad' };
const inBox = (k, lat, lng) => { const b = BOX[k]; return lat >= b[0] && lat <= b[1] && lng >= b[2] && lng <= b[3]; };
function warning({ lat, lng, city, postal_code, country }) {
  if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) return null; lat = Number(lat); lng = Number(lng);
  const byPin = /^(india|in)$/i.test(String(country || '')) ? PIN3[String(postal_code || '').slice(0, 3)] : null;
  const byCity = ALIAS[String(city || '').trim().toLowerCase()];
  for (const [k, what] of [[byPin, 'PIN ' + postal_code], [byCity, 'city ' + city]]) if (k && !inBox(k, lat, lng)) return `The map pin (${lat.toFixed(5)}, ${lng.toFixed(5)}) is outside the area of ${what}. Check the pin or the address.`;
  return null;
}
module.exports = { warning };
