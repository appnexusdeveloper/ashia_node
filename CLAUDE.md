# ASHIA LOGISTICS — Super Admin Portal (Web Portal 1) — UI/UX Prototype

## Scope
- **Database-backed (PostgreSQL, configured via `DB_*` in `.env`).** Stack: Node.js + Express + Sequelize + EJS (no PHP). Generic datasets start EMPTY (sample rows only if `SEED_DEMO_DATA=true`); KPIs/charts come from real tables or user-entered rows (`src/support/MetricSpecs*.js`, `DatasetMetrics.js`); `npm test` runs on a throwaway SQLite DB; rows can be added/edited/deleted via `DataController`; forms save to `form_entries`; toggles to `portal_settings`; login uses the `users` table. Run `npm run migrate && npm run seed`. Demo login: admin@ashialogistics.com / <set with ADMIN_PASSWORD>.
- Source docs: `ashia-pdf/ASHIA_Super_Admin_Portal_Plan.pdf` (24 steps, ~195 screens).
- Visual references: `ashia-screenshort/*.jpeg` (login set + Executive Dashboard). Match them closely.

## Design system
- Colors: navy `#123B78`, blue `#1765C0`, light blue `#2874C8`, tint `#EAF1FA`, white, ink `#202B3C`, ASHIA yellow `#F5B800` for accents.
- Sidebar ~250px, dark navy gradient, grouped sections (OPERATIONS / BUSINESS MANAGEMENT / FINANCE & GROWTH / SUPPORT & PEOPLE / ADMINISTRATION) with yellow section labels. Active item = solid blue pill.
- Header ~72px: hamburger, portal title, global search, language, notifications, help, fullscreen, user menu.
- Pastel KPI cards (blue/green/yellow/purple/sky/pink), rounded-xl cards, soft shadows, blue primary buttons.
- Status pills: In Transit (blue), Delivered (green), Delayed (red), Pending (amber).
- Desktop-first (1440 reference), responsive to 1366/1920/tablet.

## Architecture (keep it data-driven — 195 screens in one day)
- `src/support/screens/Part1..5.js`, `Presets.js` — navigation modules → screens → blocks (slug, title, blocks, options). **Single source of truth for all screens.**
- `src/support/Mock.js` — realistic mock data generators (shipments, customers, vehicles, drivers, money, etc.).
- `src/controllers/ScreenController.js` — resolves `/admin/{module}/{screen}` and renders its blocks.
- Block types (EJS in `src/views/blocks/`): kpis, table, dtable, chart, board, map, matrix, calendar, timeline, form, toggles, etc.; page shell `src/views/screens/page.ejs`.
- Layout `src/views/layouts/admin.ejs`; auth layout `layouts/auth.ejs`; partials in `src/views/partials/`. Routes in `src/routes/web.js`.
- Charts via Chart.js (`data-chart` attributes, initialised in `resources/js/app.js`).
- Routes: `/` → login, `/login`, `/2fa`, `/forgot-password`, `/reset-password`, `/session-expired`, `/access-denied`, `/admin/dashboard`, `/admin/{module}/{screen}`.

## Rules
- Add a screen by adding a config entry; only create a new view when no existing type fits.
- Realistic mock data (Cameroon / Central Africa context: Douala, Yaoundé, Libreville, Bangui, XAF/USD/EUR).
- Do not refactor unrelated code. Tests live in `tests/api` (`npm test`).
- Every screen should show proper content, not placeholders; include empty/error/permission states where documented.

## Run
`npm install && npm run build && npm run migrate && npm start` → http://127.0.0.1:8000
