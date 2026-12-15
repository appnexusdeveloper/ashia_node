'use strict';
/** Country calling codes and national-number lengths for the operating countries (E.164). */
const CC = { 235: ['TD', 8], 237: ['CM', 9], 236: ['CF', 8], 241: ['GA', 8], 242: ['CG', 9], 227: ['NE', 8], 234: ['NG', 10], 91: ['IN', 10] };
const valid = (v) => {
  const s = String(v || '');
  if (!/^\+?\d{8,15}$/.test(s)) return false;
  if (!s.startsWith('+')) return false;
  const d = s.slice(1);
  for (const code of Object.keys(CC)) if (d.startsWith(code)) return d.length - code.length === CC[code][1];
  return true;
};
const message = () => 'Enter a valid phone number in international format (Chad +235 8 digits, Cameroon +237 9 digits, CAR +236 8, Gabon +241 8, Congo +242 9, Niger +227 8, Nigeria +234 10, India +91 10).';
module.exports = { CC, valid, message };
