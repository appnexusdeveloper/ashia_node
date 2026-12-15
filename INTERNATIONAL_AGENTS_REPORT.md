# International Agents module - delivery report

## Frontend routes
| Page | URL |
|---|---|
| Directory / agent detail (14 tabs) | /admin/agents/agent-directory , /admin/agents/agent-directory/{id} |
| Onboarding list / new / application detail | /admin/agents/agent-onboarding , /new , /{id} |
| Company profile picker / profile | /admin/agents/agent-profile , /{agentId} |
| Coverage picker / coverage | /admin/agents/agent-coverage , /{agentId} |
| Commission & settlement (agreements, commissions, settlements, reports, FX rates) | /admin/agents/agent-commissions |
| Integration | GET /admin/api/international-freight/eligible-agents , GET /admin/ie-api/eligible-agents |

## API endpoints (JSON, session + CSRF + RBAC)
| Method | Path |
|---|---|
| GET | /admin/api/international-agents/reference |
| GET | /admin/api/international-agents/notifications |
| POST | /admin/api/international-agents/notifications/read |
| GET | /admin/api/international-agents/eligible |
| GET | /admin/api/international-agents/export |
| GET | /admin/api/international-agents/shipment-options |
| GET | /admin/api/international-agents/fx-rates |
| POST | /admin/api/international-agents/fx-rates |
| GET | /admin/api/international-agents/verification-rules |
| PUT | /admin/api/international-agents/verification-rules |
| GET | /admin/api/international-agents/coverage-map |
| GET | /admin/api/international-agents/applications |
| POST | /admin/api/international-agents/applications |
| GET | /admin/api/international-agents/applications/:id |
| PUT | /admin/api/international-agents/applications/:id |
| POST | /admin/api/international-agents/applications/:id/submit |
| POST | /admin/api/international-agents/applications/:id/assign-reviewer |
| POST | /admin/api/international-agents/applications/:id/documents |
| POST | /admin/api/international-agents/applications/:id/approve |
| POST | /admin/api/international-agents/applications/:id/reject |
| POST | /admin/api/international-agents/applications/:id/request-information |
| PUT | /admin/api/international-agents/documents/:did/verify |
| GET | /admin/api/international-agents/documents/:did/file |
| GET | /admin/api/international-agents/assignments |
| POST | /admin/api/international-agents/assignments |
| PUT | /admin/api/international-agents/assignments/:aid |
| GET | /admin/api/international-agents/commission-agreements |
| PUT | /admin/api/international-agents/commission-agreements/:gid |
| POST | /admin/api/international-agents/commission-agreements/:gid/approve |
| GET | /admin/api/international-agents/commissions |
| POST | /admin/api/international-agents/commissions/calculate |
| GET | /admin/api/international-agents/commissions/:comid |
| POST | /admin/api/international-agents/commissions/:comid/adjust |
| GET | /admin/api/international-agents/settlements |
| POST | /admin/api/international-agents/settlements |
| GET | /admin/api/international-agents/settlements/:sid |
| POST | /admin/api/international-agents/settlements/:sid/adjust |
| POST | /admin/api/international-agents/settlements/:sid/approve |
| POST | /admin/api/international-agents/settlements/:sid/reject |
| POST | /admin/api/international-agents/settlements/:sid/payment |
| POST | /admin/api/international-agents/settlements/:sid/reconcile |
| POST | /admin/api/international-agents/settlements/:sid/dispute |
| POST | /admin/api/international-agents/settlements/:sid/hold |
| POST | /admin/api/international-agents/settlements/:sid/resume |
| GET | /admin/api/international-agents/reports/commissions |
| GET | /admin/api/international-agents/reports/settlements |
| GET | /admin/api/international-agents/reports/outstanding |
| GET | /admin/api/international-agents/reports/country-coverage |
| GET | /admin/api/international-agents/reports/route-coverage |
| GET | /admin/api/international-agents/reports/performance |
| GET | /admin/api/international-agents |
| POST | /admin/api/international-agents |
| GET | /admin/api/international-agents/:id |
| GET | /admin/api/international-agents/:id/overview |
| PUT | /admin/api/international-agents/:id |
| POST | /admin/api/international-agents/:id/status |
| GET | /admin/api/international-agents/:id/history |
| GET | /admin/api/international-agents/:id/company-profile |
| PUT | /admin/api/international-agents/:id/company-profile |
| POST | /admin/api/international-agents/:id/logo |
| GET | /admin/api/international-agents/:id/logo |
| GET | /admin/api/international-agents/:id/documents |
| POST | /admin/api/international-agents/:id/documents |
| GET | /admin/api/international-agents/:id/contacts |
| POST | /admin/api/international-agents/:id/contacts |
| PUT | /admin/api/international-agents/:id/contacts/:cid |
| DELETE | /admin/api/international-agents/:id/contacts/:cid |
| GET | /admin/api/international-agents/:id/bank-details |
| PUT | /admin/api/international-agents/:id/bank-details |
| POST | /admin/api/international-agents/:id/bank-details/authorize |
| GET | /admin/api/international-agents/:id/agreements |
| POST | /admin/api/international-agents/:id/agreements |
| GET | /admin/api/international-agents/:id/commission-agreements |
| POST | /admin/api/international-agents/:id/commission-agreements |
| GET | /admin/api/international-agents/:id/countries |
| POST | /admin/api/international-agents/:id/countries |
| PUT | /admin/api/international-agents/:id/countries/:cid |
| DELETE | /admin/api/international-agents/:id/countries/:cid |
| GET | /admin/api/international-agents/:id/routes |
| POST | /admin/api/international-agents/:id/routes |
| PUT | /admin/api/international-agents/:id/routes/:rid |
| POST | /admin/api/international-agents/:id/routes/:rid/activate |
| POST | /admin/api/international-agents/:id/routes/:rid/deactivate |
| DELETE | /admin/api/international-agents/:id/routes/:rid |
| GET | /admin/api/international-agents/:id/coverage-map |
| GET | /admin/api/international-agents/:id/coverage-history |
| GET | /admin/api/international-agents/:id/services |
| PUT | /admin/api/international-agents/:id/services |
| GET | /admin/api/international-agents/:id/commissions |
| GET | /admin/api/international-agents/:id/commission-statement |
| GET | /admin/api/international-agents/:id/settlements |
| GET | /admin/api/international-agents/:id/payment-history |
| GET | /admin/api/international-agents/:id/shipments |
| GET | /admin/api/international-agents/:id/performance |

## Files
Created: database/migrations/2026_12_31_000065_create_international_agents.js, ..._000066_agent_fx_and_booking_links.js, src/services/IntlAgents.js, src/routes/intlAgents.js, src/views/screens/agents.ejs, public/ia/ia.js, public/ia/ia.css, tests/api/intl_agents.test.js.
Modified: src/routes/web.js, src/controllers/ScreenController.js, src/support/Access.js, src/routes/intlFreight.js, src/routes/ieOps.js, src/views/partials/topbar.ejs.

## Tables
agents (master, extended), agent_applications, agent_verification_rules, agent_documents, agent_contacts, agent_bank_accounts (AES-256-GCM), agent_country_coverage, agent_route_coverage, agent_agreements, agent_assignments, agent_commissions (unique agent+shipment), agent_settlements, agent_payments (unique reference), agent_fx_rates, agent_audit_logs, agent_notifications; shipments.agent_id, bookings.agent_id / agent_agreement_id.

## Test report
tests/api/intl_agents.test.js: 21 tests on an isolated SQLite DB, 21 pass. Covers onboarding, verification, approval idempotency, profile/contacts/bank dual authorisation, coverage and route validation, eligibility, assignment, route deactivation, suspension, agreements, commission calculation and duplicates, FX, settlement, partial/over/duplicate payments, reconcile, dispute/hold/reject, reports, notifications, RBAC, freight and import/export eligibility.

## Remaining
- Coverage "map" is a country/route list (no geographic map; countries table has no coordinates).
- Concurrency guarantees on PostgreSQL rely on row locks and unique indexes; only exercised on SQLite.
- No browser click-through of the UI was performed.
- Rail/multimodal routes require the agent to offer International Transportation or Freight Forwarding (interpretation).
- FX rates are entered by finance; there is no external rate feed.
