'use strict';
/** Port of app/Http/Controllers/AuthController.php (login, 2FA, password reset, logout). Messages are identical. */
const crypto = require('node:crypto');
const config = require('../config');
const Cache = require('../utils/cache');
const RateLimiter = require('../utils/RateLimiter');
const Hash = require('../utils/hash');
const Mail = require('../utils/mailer');
const Password = require('../utils/passwordBroker');
const registry = require('../routes/registry');
const { models } = require('../middleware/auth');

const route = (req, name, params) => registry.route(name, params || {}, true, req);
const str = (n = 60) => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; const b = crypto.randomBytes(n); let s = ''; for (let i = 0; i < n; i++) s += a[b[i] % a.length]; return s; };

function db() {
  const m = models();       
  if (!m || !m.User) { const e = new Error('Database models are not available yet (backend/src/models). Run the migrations and make sure the models module loads.'); e.status = 503; throw e; }
  return m;
}

class AuthController {
  static async login(req, res) {
    const cred = req.validate({ email: 'required|string', password: 'required|string' });
    const key = 'login:' + String(cred.email).toLowerCase() + '|' + req.ip;
    if (RateLimiter.tooManyAttempts(key, 5)) {
      return res.backWith({ input: req.only('email'), errors: { email: 'Too many attempts. Try again in ' + RateLimiter.availableIn(key) + ' seconds.' } });
    }
    const { User, Sequelize } = db();
    const user = await User.findOne({ where: { [Sequelize.Op.and]: [Sequelize.where(Sequelize.fn('lower', Sequelize.col('email')), String(cred.email).toLowerCase()), { is_active: true }] } });
    if (user && await Hash.check(cred.password, user.password)) {
      RateLimiter.clear(key);
      try { await require('../services/OpsLog').action(user.id, 'Sign-in', '/login', 'login', 'ip ' + req.ip); } catch (_) { /* logging must never block sign-in */ }
      await req.regenerateSession();
      req.login(user, req.boolean('remember'));
      await req.regenerateSession();
      // 2FA is off: go straight to the dashboard after login. Set ADMIN_2FA_ENABLED=true to bring the email-code step back.
      if (String(process.env.ADMIN_2FA_ENABLED || '').toLowerCase() !== 'true') { req.session['2fa_ok'] = true; return res.redirect(route(req, 'dashboard')); }
      // DEV ONLY: ADMIN_2FA_BYPASS=true skips the email code, and only when APP_ENV is local / dev / development / testing (ignored in production)
      if (String(process.env.ADMIN_2FA_BYPASS || '').toLowerCase() === 'true' && ['local', 'dev', 'development', 'testing'].includes(String(config.app.env))) { req.session['2fa_ok'] = true; return res.redirect(route(req, 'dashboard')); }
      await AuthController.issueCode(req, user);
      return res.redirect(route(req, '2fa'));
    }
    RateLimiter.hit(key, 60);
    try { await require('../services/OpsLog').action(user ? user.id : null, 'Sign-in', '/login', 'login_failed', 'ip ' + req.ip); } catch (_) { /* logging must never block sign-in */ }
    return res.backWith({ input: req.only('email'), errors: { email: 'Invalid username or password.' } });
  }

  static async sendResetLink(req, res) {
    req.validate({ email: 'required|email' });
    await Password.sendResetLink(req.only('email'));
    // Same answer whether or not the account exists (no user enumeration).
    return res.backWith({ flash: { status: 'If that email is registered, a reset link has been sent.' } });
  }

  static async resetPassword(req, res) {
    req.validate({ token: 'required', email: 'required|email', password: 'required|min:10|confirmed' });
    const { sequelize } = db();
    const input = req.only('email', 'password', 'password_confirmation', 'token');
    const status = await Password.reset(input, async (user, pw) => {
      // $user->forceFill(['password' => Hash::make($pw), 'remember_token' => Str::random(60)])->save()
      await sequelize.query('UPDATE users SET password = :password, remember_token = :remember, updated_at = :now WHERE id = :id', {
        replacements: { password: await Hash.make(pw), remember: str(60), now: new Date(), id: user.id },
      });
    });
    if (status === Password.PASSWORD_RESET) { req.flash('status', 'Password updated. Please sign in.'); return res.redirect(route(req, 'login')); }
    return res.backWith({ errors: { email: 'This reset link is invalid or has expired.' } });
  }

  static async issueCode(req, user) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    Cache.put('2fa:' + user.id, { hash: await Hash.make(code), tries: 0 }, 10 * 60);
    req.session['2fa_ok'] = false;
    // Local dev with the "log" mailer: no real email is sent, so show the code on the 2FA page.
    if (config.app.env === 'local' && config.mail.default === 'log' && process.env.NODE_ENV !== 'production') req.flash('dev_code', code);
    await Mail.raw(`Your ASHIA Logistics verification code is ${code}. It expires in 10 minutes.`, { to: user.email, subject: 'Your verification code' });
  }

  static async twoFactor(req, res) {
    if (req.session['2fa_ok'] === true) return res.redirect(route(req, 'dashboard'));
    return res.render('auth/two-factor', { email: req.user.email });
  }

  static async verifyTwoFactor(req, res) {
    const raw = req.input('code', []);
    const code = (Array.isArray(raw) ? raw : (raw !== null && typeof raw === 'object' ? Object.values(raw) : [raw])).join('').replace(/\D/g, '');
    const key = '2fa:' + req.user.id;
    const rec = Cache.get(key);
    if (config.app.env === 'local') console.log(`[auth] 2FA verify user=${req.user.id} session=${String(req.sessionID).slice(0, 8)} digits=${code.length} pending_code=${rec ? 'yes' : 'NO (expired or server restarted)'}`);
    if (!rec || rec.tries >= 5) {
      Cache.forget(key);
      return res.backWith({ errors: { code: 'Code expired or too many attempts. Request a new code.' } });
    }
    if (code.length !== 6 || !(await Hash.check(code, rec.hash))) {
      rec.tries += 1;
      Cache.put(key, rec, 10 * 60);
      return res.backWith({ errors: { code: 'Invalid verification code.' } });
    }
    Cache.forget(key);
    req.session['2fa_ok'] = true;
    return res.redirect(route(req, 'dashboard'));
  }

  static async resendTwoFactor(req, res) {
    await AuthController.issueCode(req, req.user);
    return res.backWith({ flash: { status: 'A new code has been sent.' } });
  }

  static async logout(req, res) {
    req.logout();
    await req.invalidateSession();
    req.regenerateToken();
    return res.redirect(route(req, 'login'));
  }
}

module.exports = AuthController;
