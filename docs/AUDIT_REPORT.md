# ASHIA Logistics: Audit Report and Implementation Status

Last updated 2026-11-23. Covers the original audit findings and what has been built since.

## 1. Summary

The portal began as a 195-screen UI prototype. Every list, KPI and chart was backed by a generic JSON table (`dataset_records`) seeded from a mock generator, with no relationships, no workflows and no authorization beyond "logged in".

It is now a partly relational system. The order-to-cash chain, fleet and dispatch, warehouse, customs, claims, finance approvals and several directories run on real, linked tables with enforced business rules. The rest is still prototype data (section 6).

## 2. How the code is organised

- Screens are defined in `app/Support/Screens/Part1-5.php`; column layouts in `app/Support/Datasets.php`. The original UI and layout are unchanged.
- `app/Support/Store.php` reads a screen's table. If a screen is real, it asks `app/Services/Domain.php`, which routes to the service that owns it. Otherwise it falls back to the old JSON store.
- Services hold the business rules and keep the exact column order each screen already uses:

| Service | Screens it backs |
|---|---|
| `Relational` | customers, bookings, shipments, invoices |
| `Billing` | payment transactions |
| `Fleet` | transporters, vehicles, drivers, vehicle and driver allocation |
| `Stock` | warehouses, inventory, inbound, outbound |
| `Expenses` | expenses |
| `Payouts`, `DriverPayouts` | transporter payments, driver payments |
| `Support` | complaints, claims |
| `Customs` | customs declarations |
| `Entities` | agents, vendors, departments, employees, leads, campaigns, offers, tickets, commissions |

- `app/Support/Metrics.php` computes the KPI cards and charts on 9 dashboards from the real tables.
- `app/Support/Access.php` and `app/Http/Middleware/PortalAccess.php` implement roles and permissions.

## 3. Database (real tables added)

`customers, bookings, shipments, invoices, payments, transporters, vehicles, drivers, dispatches, warehouses, inventory_items, stock_movements, expenses, transporter_payouts, driver_payouts, complaints, claims, customs_declarations, agents, vendors, departments, employees, leads, campaigns, offers, tickets, commissions`, plus `role` and `is_active` on `users` and soft deletes on the main tables.

Key relationships: customer → booking → shipment → invoice → payment; shipment → dispatch → (vehicle, driver); vehicle → transporter; completed dispatch → transporter payout and driver payout; shipment → complaint, claim, customs declaration; inventory item → customer and warehouse; stock movement → inventory item.

## 4. Workflows now enforced

- **Booking → shipment → invoice.** An approved booking creates one shipment. A delivered shipment creates one invoice.
- **Payments.** An invoice's paid amount is the sum of successful payments. Overpayment is refused. Successful payments can't be deleted.
- **Dispatch.** Assigning needs a vehicle and a driver that are both Available; it sets them On Trip and the shipment In Transit. Delivery frees them.
- **Customs.** International, Air and Sea shipments cannot be Delivered until their customs declaration is Cleared.
- **Warehouse.** On-hand = completed receipts minus completed dispatches. Reserved = open outbound orders. Completed movements are final.
- **Approvals.** Expenses, payouts, commissions and claim decisions need a Super Admin or Finance Manager (customs clearing: Super Admin or Operations Manager). Decided records are locked.
- **Payouts.** A payout claims a transporter's or driver's completed trips so none is paid twice.
- **Leads.** A Won lead becomes a customer.
- **Tickets.** SLA is computed from priority; an assignee is required before work starts.

## 5. Security changes

Email 2FA enforced on every `/admin` request; login throttling; password reset (single-use tokens); roles with per-module access and read-only roles; users and roles screens backed by the real tables with last-admin and self-lockout protection; CSV formula-injection protection; field length caps; soft deletes and an action log for dataset changes.

## 6. Still open

**Not yet real (still sample data):** Executive and other dashboards' non-KPI widgets outside the 9 converted screens; countries, corridors, borders, ports, carriers and partners; escalations; storage billing; warehouse reports; insurance, maintenance, fuel, licences and driver documents; vehicle ownership details; pricing, tariffs and quotations; marketplace (loads, bids, awards); branches and regions; most reports; integrations, webhooks, system health, backups, language and notification settings.

**Known data gaps:** vendor spend, campaign open rate and conversions, offer redemptions, vehicle utilisation and transporter on-time % show 0 because nothing records them. Gross Profit excludes costs that are not recorded (claims payouts, duties). Cash Balance shows "—" (no opening balance or bank data).

**Security follow-ups:**
- Change the demo login (`admin@ashialogistics.com / <set with ADMIN_PASSWORD>`) before any real use.
- Set real mail credentials in `.env`. With `MAIL_MAILER=log`, 2FA codes and reset links are only written to `storage/logs/laravel.log`.
- Access is per module plus a read-only flag. There are no per-action permissions beyond the approval roles above.
- Branch-level data scoping is not implemented.
- There is no automated test suite. Rules were checked with rolled-back database scripts and an HTTP pass over all 190 screens.

## 7. Demo data

Auto-seeding of fake customers, bookings, shipments and invoices is off. Set `ASHIA_DEMO_SEED=true` in `.env` to enable it. The old mock rows in `dataset_records` were not deleted.

## 8. Suggested next steps

1. Pricing, tariffs and quotations feeding booking amounts (removes typed-in amounts).
2. Branches as a table, then branch-scoped permissions and reports.
3. Marketplace (loads, bids, awards) linked to bookings and transporters.
4. Insurance, maintenance and fuel linked to vehicles; their costs into expenses.
5. Remaining reports computed from the real tables.
6. Add feature tests around the workflows in section 4.
7. Real integrations (payment gateways, SMS, maps/GPS) with credentials supplied by you.
