// One-off: mirror smart-booking vehicle/driver assignments onto their dispatch jobs, shipments and assignment history. Safe to re-run.
require('dotenv').config();
const D = require('../src/services/Dispatch');
D.backfillSmartAssignments({}).then((r) => { console.log(JSON.stringify(r, null, 1)); process.exit(0); }).catch((e) => { console.error(e); process.exit(1); });
