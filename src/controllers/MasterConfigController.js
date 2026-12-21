'use strict';
/** Master Data -> Notification & Email, Languages & Translations, System Settings. Credentials are never returned. */
const N = require('../services/NotificationEvents'); const T = require('../services/Translations'); const SS = require('../services/SystemSettings');
const Gate = require('../policies/gate'); require('../policies/MasterAbilities');
const err = (res, e) => res.status(e.status || 500).json({ message: e.message });
const sys = (req) => Gate.forUser(req.user).allows('portal.master_system');
const need = (req) => { if (!sys(req)) { const e = new Error('Only a super admin can change this configuration.'); e.status = 403; throw e; } };
const wrap = (fn) => async (req, res) => { try { res.json({ ok: true, ...(await fn(req)) }); } catch (e) { err(res, e); } };
module.exports = {
  async notificationPage() { return { events: await N.list(), vars: N.VARS, provider: N.provider(), logs: await N.logs() }; },
  async languagePage(query) { return { langs: await T.langs(), tr: await T.list(query), q: query }; },
  async settingsPage(req) { return { cats: await SS.view(sys(req)), history: await SS.history(), canEdit: sys(req) }; },
  saveEvent: wrap(async (req) => { need(req); return N.save(req.params.key, req.body || {}); }),
  previewEvent: wrap(async (req) => N.preview(req.params.key, req.body || {})),
  testEvent: wrap(async (req) => { need(req); return N.test(req.params.key, (req.body || {}).to); }),
  saveLanguage: wrap(async (req) => { need(req); return T.saveLanguage(req.body || {}); }),
  saveTranslation: wrap(async (req) => { need(req); return T.saveTranslation(req.body || {}); }),
  deleteTranslation: wrap(async (req) => { need(req); return T.deleteTranslation(req.params.lang, req.params.key); }),
  importTranslations: wrap(async (req) => { need(req); let o = req.body.json; if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { const x = new Error('Invalid JSON.'); x.status = 422; throw x; } } return T.importLang(req.body.lang, o, req.body.module); }),
  async exportTranslations(req, res) { try { res.set('Content-Disposition', `attachment; filename="${String(req.params.lang).replace(/[^a-z-]/gi, '')}.json"`); res.json(await T.exportLang(req.params.lang)); } catch (e) { err(res, e); } },
  async publicDictionary(req, res) { const d = await T.dictionary(req.params.lang); if (!d) return res.status(404).json({ success: false, message: 'Language not found.' }); res.set('Cache-Control', 'public, max-age=60'); res.json({ success: true, data: d }); },
  saveSettings: wrap(async (req) => SS.save(req.body || {}, req.user && req.user.id, sys(req))),
  resetSetting: wrap(async (req) => { need(req); return SS.reset(req.params.key, req.user && req.user.id); }),
};
