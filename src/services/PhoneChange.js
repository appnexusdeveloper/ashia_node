'use strict';
/** Phone number change for a signed-in app user, proven by a Firebase phone_proof_token for the NEW number (no server SMS). */
const { Op } = require('sequelize');
const models = require('../models');
const FP = require('./FirebasePhone');
const PN = require('./PhoneNumbers');
const { ApiError } = require('../utils/apiResponse');

const fail = (f, m, status = 422, code) => new ApiError(status, m, { [f]: [m] }, code);

async function change(user, body) {
  const proof = body.phone_proof_token; const phone = FP.checkProof(proof);   // the number comes from the signed proof
  if (body.new_phone && PN.toE164(body.new_phone, user.country) !== phone) throw fail('new_phone', 'The phone verification does not match this phone number.');
  const taken = () => fail('phone_proof_token', 'This phone number is already used by another account.', 409, 'PHONE_IN_USE');
  // app_accounts and users are separate tables, so the own row is skipped only in the table it lives in
  const own = (table) => user.constructor.getTableName() === table;
  for (const table of ['app_accounts', 'users']) {
    const m = await PN.match(table, phone);
    if ([...m.sure, ...m.unsure].some((r) => !(own(table) && String(r.id) === String(user.id)))) throw taken();
  }
  const d = await PN.match('drivers', phone);
  if ([...d.sure, ...d.unsure].some((r) => String(r.user_id) !== String(user.id))) throw taken();
  await FP.useProof(proof);
  const patch = { phone, phone_verified_at: new Date(), firebase_verified_at: new Date() };
  // the internal placeholder address carries the number: move it too, so the old number can be registered again
  if (/@phone\.ashia\.local$/.test(user.email || '')) {
    const email = `${phone.slice(1)}@phone.ashia.local`;
    if (!(await user.constructor.findOne({ where: { email, id: { [Op.ne]: user.id } } }))) patch.email = email;
  }
  await user.update(patch);
  await models.Driver.update({ phone }, { where: { user_id: user.id } });
  return { phone, phone_verified: true };
}

module.exports = { change };
