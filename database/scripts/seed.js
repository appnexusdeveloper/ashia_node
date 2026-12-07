'use strict';
/** `npm run seed`: runs DatabaseSeeder. Idempotent. Also exports seed(). */
const { sequelize } = require('../../src/config/database');
const DatabaseSeeder = require('../seeders/DatabaseSeeder');

async function seed() { await DatabaseSeeder.run(); }
module.exports = { seed };

if (require.main === module) {
  seed().then(() => console.log('Database seeding completed successfully.'))
    .catch((e) => { console.error(e); process.exitCode = 1; })
    .finally(() => sequelize.close());
}
