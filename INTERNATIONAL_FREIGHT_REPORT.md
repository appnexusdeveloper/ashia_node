# International Freight Module: Status Report

**Status: partially complete. Code is written, but the test suite has NOT yet run successfully.**
I was interrupted before the first green run. Nothing below is marked PASS unless it was actually executed.

## 1. What was verified by execution
| Check | Result |
|---|---|
| Migration `2026_12_17_000047_create_international_freight` on a fresh SQLite DB | Ran OK (55 migrations applied) |
| `IntlFreight` service and `intlFreight` router load (`node -e require(...)`) | OK |
| `tests/api/international.test.js` | **First run failed in `before()`.** The test helper `mkUser` passed a Promise as the password. I changed it to `await User.hashPassword(...)`, but the re-run was interrupted, so the result is unknown. |
| Browser/UI check of `international.ejs` | **Not done** |
| Postgres run | **Not done** (SQLite only) |

## 2. Audit findings
- Stack: Express 5 + Sequelize + EJS. Each module has its own `routes/*Ops.js`, service and screen view, mounted before the generic `/admin/{module}/{screen}` route.
- The 9 International menu items already existed in `src/support/screens/Part3.js`, but they were static mock blocks. They are the menu source of truth and I did not rename or remove them.
- Existing reusable pieces: `shipments`, `bookings` (`scope='international'`), `customers`, `transporters`, `vehicles`, `drivers`, `notifications` (via `Notifier`), `shipment_tracking_events`, and `ShipmentOps.changeStatus`. No duplicate customer, booking or shipment tables were created.
- RBAC lives in `Access.js` (module `international`); `viewer` and `auditor` are read-only.

## 3. Files created
- `src/support/IntlConfig.js`: single source of truth for resources, fields, statuses and status flows.
- `database/migrations/2026_12_17_000047_create_international_freight.js`: generates the tables from the config.
- `src/services/IntlFreight.js`: CRUD, validation, workflow hooks, dashboard, documents and audit.
- `src/routes/intlFreight.js`: JSON API.
- `src/views/screens/international.ejs`: dynamic UI for all 9 screens.
- `tests/api/international.test.js`: end-to-end suite of 14 tests (not yet passing).
- `INTERNATIONAL_FREIGHT_REPORT.md`: this report.

## 4. Files modified
- `src/routes/web.js`: mounts the API at `/admin/api/international-freight` and adds the page routes.
- `src/controllers/ScreenController.js`: adds `intlPage` and the `international` branch in `show`.
- `src/services/IntlFreight.js` also holds the `SLUG_RESOURCE` map used by `intlPage`.

## 5. Database
New tables: `countries`, `country_customs_requirements`, `sea_ports`, `airports`, `international_shipping_partners`, `air_cargo_carriers`, `shipping_lines`, `vessels`, `international_routes`, `international_multi_leg_routes`, `international_route_legs`, `international_border_crossings`, `international_customs_declarations`, `air_freight_bookings`, `sea_freight_bookings`, `international_route_transit_points`, `international_route_permits`, `international_route_history`, `international_documents`, `international_customs_events`, `international_partner_contracts`, `air_freight_tracking_events`, `sea_containers`, `sea_freight_tracking_events`, `international_shipment_events`, `international_freight_audit_logs`.

- Deviation: one shared `international_documents` table (owner type and id) replaces the separate customs and partner document tables from the brief.
- Deviation: `international_route_permits` and `international_route_transit_points` hold what the brief called route permits and transit points.
- Foreign keys link to `shipments`, `bookings`, `transporters`, `vehicles`, `drivers`, `users` and `customers`. Unique constraints cover ISO codes, port and airport codes, airline code, route, partner and config refs.
- The new `international_customs_declarations` table coexists with the older 1:1 `customs_declarations` table.
- Not covered: there are no `warehouses` or `payments` foreign keys.

## 6. Frontend routes
- `/admin/international/{slug}`, `/new`, `/{id}`, `/{id}/edit`.
- Slugs: `intl-overview`, `country-management`, `routes-corridors`, `multi-leg`, `border-crossings`, `customs-clearance`, `shipping-partners`, `air-carriers`, `sea-ports`.
- Unknown slugs or missing ids render the 404 page (no fallback redirects).
- Sub-resources (airports, requirements, vessels, shipping lines, air and sea bookings) are tabs inside their parent screen.

## 7. API
Base path: `/admin/api/international-freight` (session + CSRF). This differs from the suggested `/api/international-freight`, because `/api` is token-only mobile auth in this app.

| Area | Endpoints |
|---|---|
| General | `GET /meta`, `GET /options/:src`, `GET /dashboard/statistics`, `GET /dashboard/activities`, `GET /audit-logs`, `GET /reports/border-crossings`, `GET /reports/customs` |
| Shipment integration | `GET /shipments/:id`, `GET /shipments/:id/timeline` |
| Documents | `GET /documents/:id/file`, `POST /documents/:id/verify`, `GET\|POST /:slug/:id/documents` |
| Generic CRUD (countries, customs-requirements, routes, multi-routes, border-crossings, customs, partners, air-carriers, airports, air-bookings, ports, shipping-lines, vessels, sea-bookings) | `GET /:slug`, `POST /:slug`, `GET /:slug/:id`, `PUT /:slug/:id`, `PATCH /:slug/:id/status` |
| Legs | `GET\|POST /multi-routes/:id/legs`, `POST /multi-routes/:id/legs/reorder`, `GET /multi-routes/:id/timeline`, `GET\|PUT\|DELETE /legs/:legId`, `POST /legs/:legId/events` |
| Border and customs actions | `POST /border-crossings/:id/inspection`, `POST /customs/:id/inspection`, `PATCH /customs/:id/duty-tax`, `GET /customs/:id/requirements` |
| Air and sea actions | `POST /sea-bookings/:id/containers`, `POST /sea-bookings/:id/events`, `POST /air-bookings/:id/events` |

- Countries have no DELETE endpoint (deactivate only). Other CRUD resources have no delete either.
- Unknown API paths return a JSON 404.

## 8. Implemented business rules (by code, not yet proven by tests)
- **Countries:** unique ISO2 and ISO3, deactivation instead of delete, and a block on deactivating a country used by active routes. Reference data is seeded from `@sil/data` (ISO countries) and from the airports and ports already in `MobileReference`.
- **Routes:**
  - Origin and destination must differ, and ports and airports must belong to the selected country.
  - Sea routes need ports and air routes need airports.
  - Overland routes with transit countries need a permit.
  - Distance and transit time are labelled "Manual estimate" unless a verified source is chosen. Nothing is fabricated and no map coordinates are generated.
- **Multi-leg:**
  - Connectivity is enforced (previous destination must equal next origin).
  - Executed legs are immutable, and only planned legs can be removed, with the connectivity re-checked.
  - Reorder is validated. Departure, arrival and handover must follow the sequence.
  - Total hours are computed from the legs.
  - Legs are linked to the shipment.
  - Partner eligibility is checked: Approved status, contract validity, supported modes and service area.
- **Border:**
  - A status flow is enforced.
  - Clearance needs evidence (a verified "Border Evidence" document, or a permit number plus an evidence reference).
  - Delay hours are required for Delayed.
  - Events are written to the shipment timeline and the leg is annotated.
- **Customs:**
  - One declaration per shipment and type.
  - HS code format check, and the broker must be an Approved Customs Broker.
  - Per-country requirements are configurable.
  - Clearance needs verified mandatory documents, a customs reference, and a verified certificate or evidence reference.
  - Duty and tax are editable only by finance-capable roles.
  - The full event history is recorded, with a manual-entry disclaimer.
- **Partners:** duplicate detection (registration number, and name per country), approval needs a verified Business Registration document and a valid contract, and bank details are masked for non-finance roles.
- **Air:**
  - Validates airports, carrier status and contract, weight, and AWB format (3+8 digits).
  - Flow is Booked → Accepted → Departed → Arrived → Handed Over, with a flight number required before departure.
  - Events are manual, with a "no live flight tracking" note.
- **Sea:**
  - Validates ports, line status, vessel-to-line match, ISO 6346 container number, and ETA ≥ ETD.
  - Flow runs from Booked through Container Allocated, Loaded, Departed, Arrived and Unloaded to Released, with a B/L number required before departure.
  - Container allocation is capped at the booking quantity.
  - Events are manual, with a "no live vessel tracking" note.
- **Integration:**
  - Events are written to `international_shipment_events` and `shipment_tracking_events`.
  - The `shipments.milestone` field is updated.
  - Departures call `ShipmentOps.changeStatus` to move the shipment to "In Transit" (best effort, so a rejected transition does not fail the event).
  - Customers get in-app, email or SMS notifications through the existing `Notifier`.
  - Every write is audited.
- **Dashboard:** all figures are computed from the tables, with 8 filters. Origin country and mode are inferred from the route configuration, customs, air and sea records, and are blank for shipments with none.
- **Uploads:** the file extension is whitelisted (pdf, png, jpg, doc, docx, xls, xlsx) and files are limited to 10 MB. Content is not scanned or MIME-sniffed.
- **Permissions:** write access follows `Access.canWrite`. Verifying documents, approving partners, clearing customs and changing country status need `super_admin` or `operations_manager`. Financial fields are restricted to `super_admin`, `finance_manager` and `operations_manager`.

## 9. Remaining work and known gaps
1. **Run and fix the test suite.** Use `npm test` for the isolated run, or the direct command in section 10. Expect failures to fix, because the code has never been exercised. Likely areas:
   - SQLite versus raw SQL differences.
   - Boolean and datetime handling.
   - The `international_route_legs` shipment link.
   - The `LOWER()` uniqueness checks.
2. **Check the UI in a browser**, covering the modals, dependent dropdowns, upload form and leg manager.
3. **Run the migration on PostgreSQL.**
4. **Check the whole suite** with `npm test` to confirm no other module broke (only `web.js` and `ScreenController` were touched in existing code).
5. **Not implemented:**
   - Payments & Billing links (duties, port and air charges are stored as fields only).
   - Dispatch & Allocation and Load Marketplace links (legs reference transporter, vehicle and driver ids, with no dispatch sync).
   - Transporter KYC and international-capability checks.
   - A map view (there is a lane table and text route line only).
   - Customer-address country linking.
   - Document expiry alerts.
   - Real customs, airline and vessel API integrations. Everything is manual, user-attributed and time-stamped, as required.
   - A change-approval workflow beyond role gating.
   - Country, state and city dependent dropdowns (only country → port/airport is done).
6. The `/admin/api/international-freight` path differs from the suggested `/api/international-freight` (see section 7).
7. Test cleanup: remove the temp SQLite file `C:\Users\User\AppData\Local\Temp\it1.sqlite`.

## 10. How to run the tests
```
cd c:\ashiaadmin.appnexustech.in
npm test                      # isolated throwaway SQLite DB, whole suite
# or only this file:
set DB_DIALECT=sqlite && set DB_STORAGE=%TEMP%\it1.sqlite && node database/scripts/migrate.js up && node database/scripts/seed.js && node --test tests/api/international.test.js
```

## 11. Test report
| Category | Status |
|---|---|
| Functional (23 scenarios) | Written in the suite, **not yet executed to green** |
| Integration (14 checks) | Written in the suite, **not yet executed to green** |
| API (valid, invalid, duplicate, 403, 404, bad transitions, bad uploads) | Written in the suite, **not yet executed to green** |
| Route (9 pages, `/new`, bad ids, 404 page) | Written in the suite, **not yet executed to green** |

No PASS is claimed for any category.
