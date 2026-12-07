'use strict';
/** Small HTTP helpers shared by controllers (Laravel back() / Request::expectsJson() equivalents). */

/** back(): redirect to the Referer, fallback '/'. */
function back(req, res) {
  const ref = req.get ? (req.get('Referer') || req.get('Referrer')) : null;
  return res.redirect(ref || '/');
}

/** Laravel Request::expectsJson(): (ajax && !pjax && acceptsAnyContentType) || wantsJson. */
function expectsJson(req) {
  const accept = String((req.headers && req.headers.accept) || '');
  const first = accept.split(',')[0].split(';')[0].trim().toLowerCase();
  const wantsJson = first.includes('/json') || first.includes('+json');
  const ajax = String((req.headers && req.headers['x-requested-with']) || '').toLowerCase() === 'xmlhttprequest';
  const pjax = String((req.headers && req.headers['x-pjax']) || '').toLowerCase() === 'true';
  const acceptsAny = accept === '' || first === '*/*' || first === '*';
  return (ajax && !pjax && acceptsAny) || wantsJson;
}

module.exports = { back, expectsJson };
