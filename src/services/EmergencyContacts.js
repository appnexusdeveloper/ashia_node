'use strict';
/**
 * Emergency and support contacts for the Driver and Transporter apps: ALWAYS with a number (phone / number / tel), by the user's country.
 * Public emergency lines come from the country; ASHIA's own lines come from Admin > Master > System settings (Contact Information),
 * each falling back to the main support phone. A line nobody has configured is returned with phone null and configured false
 * (so the app can say "not configured") instead of an empty cell.
 */
const NATIONAL = {
  india: [['Police', '100'], ['Fire / Rescue', '101'], ['Ambulance', '102'], ['National Emergency', '112']],
  cameroon: [['Police', '117'], ['Fire / Rescue', '118'], ['Ambulance (SAMU)', '119']],
};
const DEFAULT = NATIONAL.cameroon;
const line = (name, phone, extra) => ({ name, label: name, phone: phone || null, number: phone || null, tel: phone ? `tel:${String(phone).replace(/[^0-9+]/g, '')}` : null, configured: !!phone, ...(extra || {}) });

async function settings() { try { return await require('./SystemSettings').all(); } catch (e) { return {}; } }
const val = (a, k, env) => String(a[k] || (env && process.env[env]) || '').trim() || null;

async function emergency(country) {
  const a = await settings(); const base = val(a, 'contact.support_phone', 'SUPPORT_PHONE');
  const list = (NATIONAL[String(country || '').trim().toLowerCase()] || DEFAULT).map(([n, p]) => line(n, p, { kind: 'public' }));
  list.push(line('ASHIA Operations Control', val(a, 'contact.ops_phone', 'OPS_PHONE') || base, { kind: 'ashia' }));
  return list;
}
async function support() {
  const a = await settings(); const base = val(a, 'contact.support_phone', 'SUPPORT_PHONE'); const wa = val(a, 'contact.support_whatsapp', 'SUPPORT_WHATSAPP');
  return [
    line('Ops Control Room', val(a, 'contact.ops_phone', 'OPS_PHONE') || base, { channel: 'phone' }),
    line('Technical Support', val(a, 'contact.tech_phone', 'TECH_PHONE') || base, { channel: 'phone' }),
    line('Fleet Manager', val(a, 'contact.fleet_phone', 'FLEET_PHONE') || base, { channel: 'phone' }),
    line('Medical Assistance', val(a, 'contact.medical_phone', 'MEDICAL_PHONE') || base, { channel: 'phone' }),
    line('WhatsApp Support', wa || base, { channel: 'whatsapp' }),
  ];
}
module.exports = { emergency, support, line };
