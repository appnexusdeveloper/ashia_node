# Transporters & Fleet Partners - routes, APIs and workflow

## Pages (all verified 200 by tests/api/fleet_partners.test.js)
- /admin/transporters/transporter-directory
- /admin/transporters/transporter-onboarding
- /admin/transporters/transporter-profile
- /admin/transporters/transporter-kyc
- /admin/transporters/transporter-fleet
- /admin/transporters/vehicle-directory
- /admin/transporters/driver-directory
- /admin/transporters/transporter-contracts
- /admin/transporters/transporter-performance

Deep links: ?id=<transporterId> on onboarding (resume draft), profile, kyc, fleet, performance; ?transporter_id= on vehicles, drivers, contracts. Unknown screens return a real 404.

## API (mounted at /admin/fp-api; session + CSRF + RBAC)

| Method | Path |
|---|---|
| GET | /reference |
| GET | /alerts |
| GET | /fleet |
| GET | /transporters |
| POST | /transporters |
| GET | /transporters/export/:fmt |
| GET | /transporters/:id |
| PUT | /transporters/:id |
| PATCH | /transporters/:id |
| DELETE | /transporters/:id |
| GET | /transporters/:id/profile |
| POST | /transporters/:id/status |
| POST | /transporters/:id/onboarding |
| GET | /transporters/:id/kyc |
| POST | /transporters/:id/kyc |
| GET | /transporters/:id/fleet |
| GET | /transporters/:id/vehicles |
| GET | /transporters/:id/drivers |
| GET | /transporters/:id/contracts |
| GET | /transporters/:id/commissions |
| POST | /transporters/:id/commissions/calculate |
| GET | /transporters/:id/performance |
| GET | /transporters/:id/ratings |
| GET | /transporters/:id/shipments |
| POST | /transporters/:id/ratings |
| GET | /kyc |
| GET | /performance |
| POST | /documents |
| GET | /documents |
| PATCH | /documents/:id |
| DELETE | /documents/:id |
| GET | /documents/:id/file |
| GET | /vehicles |
| POST | /vehicles |
| GET | /vehicles/:id |
| PUT | /vehicles/:id |
| POST | /vehicles/:id/verification |
| DELETE | /vehicles/:id |
| GET | /drivers |
| POST | /drivers |
| GET | /drivers/:id |
| PUT | /drivers/:id |
| POST | /drivers/:id/assign |
| POST | /drivers/:id/release |
| POST | /drivers/:id/status |
| POST | /drivers/:id/verification |
| DELETE | /drivers/:id |
| GET | /contracts |
| POST | /contracts |
| GET | /contracts/:id |
| PUT | /contracts/:id |
| POST | /contracts/:id/activate |
| POST | /contracts/:id/terminate |
| POST | /contracts/:id/renew |
| DELETE | /contracts/:id |
| GET | /commissions |
| POST | /commissions/calculate |
| POST | /commissions/:id/status |

## Tables
transporters, transporter_profiles, partner_documents (transporter/vehicle/driver/contract documents), kyc_events, vehicles, drivers, driver_vehicle_assignments, transporter_contracts, commission_configs, commission_transactions, transporter_ratings, fleet_audit_logs (migration 2026_12_11_000041).

## Workflow
Register (draft -> submit, Pending) -> directory -> onboarding approval (Active, KYC stays Not Submitted) -> KYC (docs verified, approve) -> contract (needs approved KYC + signed agreement) -> vehicles -> drivers/assignment -> fleet overview -> delivered shipments create commissions automatically (CalculateCommissionOnDelivery listener) and feed performance -> ratings.

## Dependencies
Performance/commission figures derive from dispatches + shipments; no records are fabricated.

## Files
**Created:** public/fp/fp.js (client for all nine screens), public/fp/chart.umd.js (Chart.js, copied from node_modules), src/listeners/CalculateCommissionOnDelivery.js, tests/api/fleet_partners.test.js, docs/TRANSPORTERS_MODULE.md.
**Modified:** src/views/screens/fleet-partners.ejs (removed undefined `user`, loads Chart.js + fp.js), src/routes/fleetPartners.js (CSV/PDF export route), src/events/listeners-map.js (commission listener on ShipmentDelivered), package.json / package-lock.json (pdfkit).
**Inspected (pre-existing, unchanged):** src/routes/fleetPartners.js (rest), src/services/FleetPartners.js, src/controllers/ScreenController.js, src/support/screens/Part2.js, src/routes/web.js, migration 2026_12_11_000041_create_fleet_partner_module.js, src/middleware/csrf.js + bodyParsers.js, src/services/Workflow.js + Fleet.js, models Shipment/Dispatch/Customer.

## Test evidence
- `npm test`: 131/131 pass (isolated SQLite), including 9 tests in tests/api/fleet_partners.test.js.
- Chrome run (Playwright, scratch script, not in repo): 24/24 UI steps across all nine screens.
