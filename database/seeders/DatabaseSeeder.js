'use strict';
/** Port of database/seeders/DatabaseSeeder.php. Demo login: admin@ashialogistics.com / Admin@12345 (viewer@ashialogistics.com / Viewer@12345). */
const { User } = require('../../src/models');

/** Active tariffs for the customer booking flow (route calc / quotes / availability). Idempotent. Road km between main Cameroon cities. */
const CITY_KM = {
  'Douala|Yaoundé': 240, 'Douala|Bafoussam': 270, 'Douala|Kribi': 170, 'Douala|Limbe': 70, 'Douala|Bamenda': 370, 'Douala|Bertoua': 650, 'Douala|Garoua': 1210,
  'Yaoundé|Bafoussam': 300, 'Yaoundé|Kribi': 290, 'Yaoundé|Bertoua': 340, 'Yaoundé|Garoua': 970, 'Yaoundé|Bamenda': 370, 'Yaoundé|Limbe': 310,
  'Bafoussam|Bamenda': 100, 'Bafoussam|Garoua': 900, 'Bertoua|Garoua': 640, 'Kribi|Limbe': 230, 'Bamenda|Limbe': 300,
  // Chad
  "N'Djamena|Moundou": 480, "N'Djamena|Sarh": 560, "N'Djamena|Abéché": 760, 'Moundou|Sarh': 220, 'Moundou|Abéché': 1000, 'Sarh|Abéché': 700,
};
const CLASS_RATE = { Light: [60000, 280], Medium: [120000, 450], Heavy: [220000, 700], 'Extra Heavy': [380000, 1100] };

class DatabaseSeeder {
  static async seedTariffs() {
    const { sequelize } = require('../../src/models');
    const now = new Date(); const from = new Date(now.getFullYear(), 0, 1);
    for (const [pair, km] of Object.entries(CITY_KM)) {
      const [a, b] = pair.split('|'); const route = `${a} → ${b}`;
      for (const [cls, [base, perKm]] of Object.entries(CLASS_RATE)) {
        const [ex] = await sequelize.query("SELECT id FROM tariffs WHERE route=:r AND vehicle_class=:c AND deleted_at IS NULL LIMIT 1", { replacements: { r: route, c: cls }, type: 'SELECT' });
        if (ex) continue;
        await sequelize.query("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES (:r,:k,:c,:b,:p,:f,'Active',:n,:n)",
          { replacements: { r: route, k: km, c: cls, b: base, p: perKm, f: from, n: now } });
      }
    }
  }

  static async run() {
    // Credentials: ADMIN_PASSWORD / VIEWER_PASSWORD rotate them. Without them the well-known demo passwords are used ONLY outside production; in production a random one is generated and printed once.
    // An existing account keeps its current password unless the env var is set, so re-seeding never undoes a rotation.
    const prod = process.env.NODE_ENV === 'production' || String(process.env.APP_ENV || '').toLowerCase() === 'production';
    const seedUser = async (email, name, role, envKey, demo) => {
      const exists = await User.findOne({ where: { email } });
      const pw = process.env[envKey] || (prod ? require('node:crypto').randomBytes(12).toString('base64url') + 'aA1!' : demo);
      if (exists) { await exists.update(process.env[envKey] ? { name, role, password: pw } : { name, role }); return; }
      await User.create({ email, name, role, password: pw });   // 'hashed' cast hashes on save (bcryptjs, 12 rounds)
      if (prod && !process.env[envKey]) console.log(`[seed] ${email} created with a generated password: ${pw} (change it now)`);
    };
    await seedUser('admin@ashialogistics.com', 'Gyan Jaiswal', 'super_admin', 'ADMIN_PASSWORD', 'Admin@12345');
    await seedUser('viewer@ashialogistics.com', 'Read-only Viewer', 'viewer', 'VIEWER_PASSWORD', 'Viewer@12345');
    // QA second approver (driver reinstatement is two-person: a different user from the one who suspended / requested). Outside production always; in production only when QA_APPROVER_PASSWORD is set.
    if (!prod || process.env.QA_APPROVER_PASSWORD) await seedUser('qa.approver@ashialogistics.com', 'QA Approver (Operations Manager)', 'operations_manager', 'QA_APPROVER_PASSWORD', 'QaApprove@12345');
    if (process.env.SKIP_TARIFF_SEED !== '1') await DatabaseSeeder.seedTariffs();
    // Store::seedAll() (support/Store.js) fills dataset_records / dataset_meta from the Mock generators.
    let Store;
    try { Store = require('../../src/support/Store'); } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).split('\n')[0].includes('Store')) throw e;
    }
    if (Store && typeof Store.seedAll === 'function') await Store.seedAll();
  }
}

module.exports = DatabaseSeeder;
