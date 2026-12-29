# ASHIA Logistics — Super Admin Portal

Node.js + Express.js + PostgreSQL (Sequelize) application, server-rendered with EJS. Browser assets (Tailwind + Chart.js + Lucide) are built with Vite into `public/build`.
Design system and screen conventions: [CLAUDE.md](CLAUDE.md). Architecture, workflows and open items: [docs/AUDIT_REPORT.md](docs/AUDIT_REPORT.md).

## Setup
```bash
npm install
cp .env.example .env        # set DB_HOST / DB_PORT / DB_DATABASE / DB_USERNAME / DB_PASSWORD, APP_KEY
npm run build               # Vite -> public/build
npm run migrate             # additive, idempotent; never drops tables
npm run seed                # demo users (idempotent)
npm start                   # http://127.0.0.1:8000   (npm run dev = auto-restart)
npm test                    # end-to-end: login + 2FA + every portal screen, against the configured database
```
Demo login: `admin@ashialogistics.com` / `<set with ADMIN_PASSWORD>`, then the 6-digit 2FA code (shown on the 2FA page when `APP_ENV=local` and `MAIL_MAILER=log`).
Health check: `GET /up`.

## Layout
```
server.js            entry: DB connect -> session store -> Express -> listen
src/app.js           middleware stack
src/config/          env-driven configuration (database.js = Sequelize)
src/routes/          route table (web.js) + named-route registry
src/controllers/ models/ services/ middleware/ validators/ policies/ events/ listeners/ jobs/ helpers/ support/ utils/
src/support/screens/ declarative screen definitions (modules -> screens -> blocks)
src/views/           EJS templates
database/migrations/ database/seeders/ database/scripts/   (umzug; `migrations` table)
resources/           frontend source (css, js)      public/   static files + build output
storage/             logs, uploads, private files (proof-of-delivery)      tests/api/   tests      docs/   documentation
```

## Database
PostgreSQL, configured only through `DB_*` env vars. Existing tables and rows are untouched by migrations. One-off copy from a legacy MySQL database: fill `MYSQL_*`, then `npm run db:copy-from-mysql`.
Existing bcrypt (`$2y$`) password hashes keep working.
