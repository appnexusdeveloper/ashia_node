# Users, Roles & Permissions — implementation & test report

Run: `npm test` (isolated SQLite). IAM suite `tests/api/iam.test.js`: **14 tests, 14 pass** (+ `hr.test.js`, `finance_module.test.js` pass alongside).
Full suite also has ~23 pre-existing failures in mobile/partner/booking areas (driver_app sample re-run with IAM hooks disabled failed identically; others not individually baselined).

## Submenus (all 8 routes return 200 for Super Admin; non-IAM roles get 403; unknown screen 404)
| Screen | URL | Verified by tests |
|---|---|---|
| System Users Directory | /admin/users/system-users | list/filter/search incl. app accounts, scope isolation, status actions, CSV export |
| Create & Edit Admin Users | /admin/users/create-user | validation, duplicate email/username (also vs app_accounts), invitation (no password), single-use setup, login, audit |
| Role Management | /admin/users/role-management | create/duplicate/edit, cycle block, protected Super Admin, escalation block, members, compare |
| Permission Matrix | /admin/users/permission-matrix | save/copy, immediate effect on API + URL, history, unknown-permission 422 |
| Department & Branch Access | /admin/users/access-control | scope isolation, add/remove branch, no self-widening, bad input 422 |
| Login History & Sessions | /admin/users/login-sessions | revoke really blocks session, force logout, suspend/deactivate kill sessions, history filters, CSV |
| Security Events & Audit | /admin/users/security-audit | failed login, lockout/unlock, append-only (no edit/delete routes), no secrets in logs |
| Security Policies & 2FA | /admin/users/security-policies | policy validation, TOTP enrol/login/invalid/recovery/reset, no self-lockout |

## API: ~75 endpoints under /admin/iam-api and /api/v1/access (see src/routes/iam.js).
## Enforcement summary
- Permission matrix → Access.can / canWrite; per-action guard (view/create/edit/delete/export/approve/reject/assign/import for all roles; migration 000121 grants built-in roles the workflow actions wherever they could already create, so existing flows are unchanged) on /admin/<module>/… routes.
- Branch scope: IAM queries + Finance list queries (multi-branch IN-list).
- Mobile app logins/logouts recorded in login history/audit.

## Not verified / not done (honest)
- No browser click-through of the UI (no browser tool used); API + page-render level only.
- Migration run only on SQLite; **not run on PostgreSQL, no backup taken** (no psql/pg_dump on this machine). Take a backup, then `npm run migrate`.
- Finance report screens (P&L, balances, aging) still scope by primary branch only.
- Mobile `/api/` routes are not covered by the guard (app users hold no portal roles; they use token checks).
- Soft 2FA enforcement only redirects users who can open the Users module.
