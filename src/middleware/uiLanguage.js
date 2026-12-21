'use strict';
/** Admin UI language from Master Data > Languages: ?lang=xx (stored in a cookie) or the default language. Exposes t(key, fallback), ui_lang, ui_dir to every view. Missing keys fall back to the default language, then to the fallback text/key. */
const T = require('../services/Translations');
let cache = new Map(); let at = 0; let seen = -1;
async function dict(code) { if (Date.now() - at > 30000 || seen !== T.version()) { seen = T.version(); cache = new Map(); at = Date.now(); } if (!cache.has(code)) cache.set(code, (await T.dictionary(code)) || null); return cache.get(code); }
module.exports = async function uiLanguage(req, res, next) {
  try {
    if (req.path.startsWith('/api') || req.path.startsWith('/build') || /\.\w{2,5}$/.test(req.path)) return next();
    const m = /(?:^|;\s*)ui_lang=([a-z-]{2,10})/i.exec(req.headers.cookie || ''); const q = req.query && /^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/.test(String(req.query.lang || '')) ? String(req.query.lang).toLowerCase() : null;
    let d = await dict(q || (m && m[1].toLowerCase()) || (await T.defaultLang())); if (!d) d = await dict(await T.defaultLang());
    if (q && d && d.lang === q) res.append('Set-Cookie', `ui_lang=${q}; Path=/; Max-Age=31536000; SameSite=Lax`);
    res.locals.ui_lang = d ? d.lang : 'en'; res.locals.ui_dir = d ? d.direction : 'ltr'; const s = d ? d.strings : {};
    res.locals.t = (key, fallback) => (s[key] != null ? s[key] : (fallback != null ? fallback : key));
  } catch (e) { /* translations not available: views keep their built-in text */ }
  next();
};
