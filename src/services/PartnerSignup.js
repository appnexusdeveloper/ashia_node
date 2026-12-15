'use strict';
/** Creates the transporter + partner record for a self-registered partner (A16/A18/A20). */
const { models } = require('../models');
const CC = { 235: 'Chad', 237: 'Cameroon', 236: 'Central African Republic', 241: 'Gabon', 242: 'Congo', 227: 'Niger', 234: 'Nigeria' };
const countryOf = (phone) => { const d = String(phone || '').replace(/\D/g, ''); for (const c of Object.keys(CC)) if (d.startsWith(c)) return CC[c]; return null; };
async function create(user, b = {}) {
  const { Transporter, PartnerRecord } = models;
  let t = await Transporter.findOne({ where: { user_id: user.id } });
  if (!t) {
    const n = (await Transporter.max('id')) || 0; let name = String(b.company_name || user.name);
    if (await Transporter.findOne({ where: { name } })) name = `${name} (${user.id})`;
    t = await Transporter.create({ code: `TRN-${String(20000 + n + 1)}`, name, status: 'Pending', onboarding_status: 'Pending', kyc_status: 'Not Submitted', registered_on: new Date().toISOString().slice(0, 10), user_id: user.id, rating: 0, country: b.country || countryOf(user.phone) });
  }
  await require('../models').sequelize.query("UPDATE transporters SET onboarding_status=CASE WHEN onboarding_status='Approved' AND status='Pending' THEN 'Pending' ELSE onboarding_status END, kyc_status=COALESCE(kyc_status,'Not Submitted'), registered_on=COALESCE(registered_on,:d), country=COALESCE(country,:c), email=COALESCE(email,:em), phone=COALESCE(phone,:ph), company_name=COALESCE(company_name,:cn), contact_person=COALESCE(contact_person,:cp) WHERE id=:id", { replacements: { em: /@phone\.ashia\.local$/.test(user.email || '') ? null : user.email, ph: user.phone, cn: t.name, cp: user.name, id: t.id, d: new Date().toISOString().slice(0, 10), c: b.country || countryOf(user.phone) } });
  await t.reload();
  const has = await PartnerRecord.findOne({ where: { transporter_id: t.id, kind: 'profile_company' } });
  if (!has) {
    await PartnerRecord.create({ transporter_id: t.id, kind: 'profile_company', data: { name: t.name, email: user.email && !/@phone\.ashia\.local$/.test(user.email) ? user.email : null, phone: user.phone, country: t.country, registered_on: new Date().toISOString() } });
    await PartnerRecord.create({ transporter_id: t.id, kind: 'registration', status: 'draft', data: { source: 'self_signup' } });
  }
  return t;
}
module.exports = { create, countryOf };
