'use strict';
/**
 * Express application (bootstrap/app.php equivalent). Exports `app`; server.js listens.
 * Stack: compression -> static(public) -> /up -> cookies -> body parsers (qs, PHP-style nested keys) -> trim/empty->null ->
 *        _method override -> requestContext (AsyncLocalStorage) -> res.render(EJS async + layouts) -> session -> flash/request helpers ->
 *        auth user -> CSRF (419) -> routes -> 404 fallback -> error handler.
 */
const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const config = require('./config');

const bodyParsers = require('./middleware/bodyParsers');
const requestContextMw = require('./middleware/requestContext');
const viewEngine = require('./helpers/viewEngine');
const sessionMw = require('./middleware/session');
const flash = require('./middleware/flash');
const { loadUser } = require('./middleware/auth');
const csrf = require('./middleware/csrf');
const errorHandler = require('./middleware/errorHandler');
const notFound = require('./middleware/notFound');

require('./providers/AppServiceProvider').boot();     // Gate::define('portal.*')
require('./events').register();                       // event -> listener wiring

const app = express();
require('./services/FleetGeo').init();   // geofence enter/exit detection on every driver location ping
app.disable('x-powered-by');
if (config.app.trust_proxy !== false) app.set('trust proxy', config.app.trust_proxy);
app.set('query parser', (str) => bodyParsers.parseQs(str)); // PHP-style `a[0]=x` in query strings
app.set('views', config.paths.views);

app.use((req, res, next) => {   // baseline hardening headers (no CSP: pages rely on inline handlers)
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
  res.removeHeader('X-Powered-By');
  next();
});
app.use(require('./utils/runtimeStats').middleware);
app.use(compression());

app.use(viewEngine.middleware);
app.use(require('./middleware/uiLanguage'));   // admin UI language + RTL direction from Master Data > Languages
app.use(express.static(config.paths.public, { index: false, dotfiles: 'ignore', maxAge: config.app.env === 'production' ? '7d' : 0, setHeaders: (res, file) => { if (/wms-app[\\/]sw\.js$/.test(file)) res.set('Service-Worker-Allowed', '/'); } }));

// Health check: withRouting(health: '/up')
app.get('/up', (req, res) => {
  res.status(200).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + config.app.name + '</title></head><body><div>Application up</div></body></html>');
});

// Mobile/API routes (routes/api.php equivalent): no cookies, session or CSRF.
app.use('/api', require('./middleware/apiTiming'));
app.use('/api', require('./middleware/moneyMode'));
app.use('/api/locations', require('./routes/locations'));   // public Country > State > City reference data
app.get('/api/translations/:lang', require('./controllers/MasterConfigController').publicDictionary);   // public language dictionary (fallback applied)
app.use('/api/gps', require('./routes/gpsIngest'));   // GPS tracker feed (shared-key auth, no session/CSRF)
app.use('/api/maps', require('./routes/maps'));   // Google Maps proxy (geocode, places, directions)
app.use('/api', require('./routes/api'));

app.use(cookieParser());
app.use(bodyParsers.urlencoded());
app.use(bodyParsers.json());
app.use(bodyParsers.multipart());
app.use(bodyParsers.convertStrings);
app.use(bodyParsers.methodOverride);
app.use(requestContextMw);
app.use(sessionMw);
app.use(flash);
app.use(loadUser);
app.use(require('./middleware/apiLog'));
app.use(csrf);

app.use(require('./routes/finance'));   // Finance & Accounting pages + API (before the generic /admin/{module}/{screen})
app.use(require('./routes/pricing'));   // Pricing, Tariffs & Quotations screens + API before the generic /admin/{module}/{screen}
app.use(require('./routes/supportDesk').web);   // Support & Claims screens + API before the generic /admin/{module}/{screen}
app.use((req, res, next) => require('./services/Iam').actionGuard(req, res, next));   // per-action RBAC from the permission matrix
const iamRoutes = require('./routes/iam'); app.use(iamRoutes.pub); app.use(iamRoutes.web); app.use('/admin/iam-api', iamRoutes.api); app.use('/api/v1/access', iamRoutes.api);   // Users, Roles & Permissions (IAM)
require('./services/Iam').refresh().catch(() => {}); { const t = setInterval(() => require('./services/Iam').refresh().catch(() => {}), 30000); t.unref && t.unref(); }
const hrRoutes = require('./routes/hr'); app.use(hrRoutes.web); app.use('/admin/hr-api', hrRoutes.api); app.use('/api/v1/hr', hrRoutes.api);   // HR & Employees screens + API
app.use(require('./routes/crm'));       // CRM & Marketing screens + API before the generic /admin/{module}/{screen}
app.use(require('./routes/wallets'));   // Finance -> Wallets (admin) before the generic /admin/{module}/{screen}
app.use(require('./routes/web'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
