# Master Data & Configuration — Phase 1 Audit (partial)

Scope of what was actually inspected: `src/support/screens/Part5.js` (master module config), `src/controllers/ScreenController.js`, `src/routes/web.js` (master routes). Not yet inspected: DB tables/data, consumer modules (booking, quotation, fleet, invoices), tests, frontend JS.

Routes are `/admin/master/{screen}` (existing convention) — not the suggested `/master-data/...` paths; keep the existing ones.

| # | Screen slug | Current implementation (verified from code) | Gap |
|---|---|---|---|
| 1 | service-categories | Generic `P.lst` dataset `services`; KPIs hardcoded (8/7/6/3) | No dedicated table/API, no validation, not wired to booking forms |
| 2 | cargo-types | Generic dataset `cargo`; hardcoded KPIs | Same; no classification rules |
| 3 | vehicle-types | Generic dataset `vehicle_types`; hardcoded KPIs | No capacity validation; fleet link unverified |
| 4 | geography | Generic dataset `geo`; hardcoded KPIs. Separate `src/routes/locations.js` and migrations for countries exist | Needs country→state→city model and dependent dropdowns; unverified |
| 5 | currencies | **Real**: `CurrencyAdminController`, `services/Currencies.js`, migration `000087_currency_master`, routes list/history/save/base | Needs verification of effective dates and consumer usage |
| 6 | partner-options | **Real**: `PartnerOptionsAdminController`, migration `000089`, save/disable routes | Booking-side filtering unverified |
| 7 | tax-vat | Generic dataset `taxes`; hardcoded KPIs (default VAT 19.25%) | No effective-date/overlap logic, not wired to invoicing |
| 8 | document-rules | Generic dataset `doctypes`; hardcoded KPIs. A separate `trade/document-rules` screen also exists | Possible duplicate; no compliance rules engine |
| 9 | notification-config | Static toggles and form with hardcoded values | Not persisted to a provider/template/log model |
| 10 | push-notifications | **Real**: `PushAdminController`, `push_settings` migration, devices/test routes | Needs verification of secret handling and invalid-token handling |
| 11 | language-translation | Table `languages` (preset) plus a static form and toggles | No translation key store, no runtime lookup |
| 12 | system-settings | Static form and toggles with hardcoded values | Not persisted or consumed; `settings_audit` migration exists and could be reused |

## Summary
- 3 of 12 are database-backed with dedicated code (5, 6, 10).
- 5 are generic editable datasets with hardcoded KPIs (1, 2, 3, 4, 7), and slug 8 is the same plus a possible duplicate.
- 3 are static UI (9, 11, 12).
- Write routes use `ensureAbility('write')`. No granular master-data permissions exist yet.

## Proposed order (each is a separate, testable unit)
1. Geography (shared dependency): countries/states/cities tables, cascade API, replace hardcoded dropdowns.
2. Service categories, cargo types, vehicle types: dedicated tables plus a shared lookup API used by booking/fleet.
3. General settings plus business rules (reuse `settings_audit`), then tax, then document rules.
4. Notification/email and languages.
5. Verify and harden the existing currencies, partner-options and push implementations.
