# Master Data & Configuration — Delivery report

Routes keep the existing convention `/admin/master/{screen}` (not `/master-data/...`).
Deploy: `npm run migrate` (adds migrations 000123 geo, 000124 master_items, 000125 master_config; tables only, nothing deleted).
Run tests with `SESSION_STORE=memory npm test` (otherwise the session store uses the Postgres in `.env`).

## Status per submenu
| Screen | Backend | Tested (own tests) | Integrations done | Not done |
|---|---|---|---|---|
| service-categories | `master_items` (+audit) | yes | feeds `BookingConfig.BOOKING_TYPES` | hierarchy not modelled |
| cargo-types | `master_items` | yes | feeds booking cargo lists; restricted cargo hidden | compliance rules by cargo class only via document types |
| vehicle-types | `master_items` | yes | feeds vehicle list; capacity fallback in dispatch | fleet registration form not wired to the master list |
| geography | `geo_states`, `geo_cities` + built-in dataset | yes | cascade API; state check on booking review; country selects in generic forms | other modules' own hardcoded dropdowns (BookingConfig.GEO etc.) remain; country edit/import-export not built |
| currencies | existing `currencies`, history | existing | accounting `fxRate` now uses master rates (dated) | no external rate provider |
| partner-options (business/KYC types) | existing | existing | — | — |
| country-partners (new) | `master_items` | yes | dispatch + staff booking fleet list filter | customer-app booking does not offer partner choice |
| tax-vat | `master_items` | yes | invoices + quote pricing (fallback to tariff/finance default) | fixed-amount taxes not supported (percentage only) |
| document-rules | `master_items` | yes | booking missing-documents check | verification history reuses existing document tables |
| notification-config | `notification_events`, `email_log` | yes (log mailer) | customer notifier maps events to templates | real SMTP delivery untested |
| push-notifications | existing | existing | FCM key save now super-admin/finance only | not re-tested |
| language-translation | `languages`, `translations` | yes | admin UI `?lang=` + RTL + fallback; `/api/translations/:lang` | mobile apps' language list unchanged; most admin text not yet keyed |
| system-settings | `system_settings`, audit | yes | booking min weight, max advance days, customer password length | other settings stored only |

## Permissions
`portal.master_finance` (finance_manager, super_admin): tax, currencies. `portal.master_compliance` (operations_manager, super_admin): document rules.
`portal.master_system` (super_admin): notifications, languages/translations, settings, FCM key. Reads need only portal access.

## Known regression-test state (see conversation)
Failures that also occur on the last commit without these changes were fixed in tests or product where the cause was clear
(quote accept FK bug in `Workflow`, additional-services search). Still open: `driver_app` (vehicle assignment),
`capture` (KPI labels), `customer_complete` (duplicate `/customer/refunds` route), `freight_round2`, `growth`.
