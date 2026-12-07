'use strict';
/**
 * ->middleware('throttle:MAX,MINUTES') via express-rate-limit. Key = signed-in user id, else client IP (Laravel parity).
 * Too many requests => 429 (JSON {message:'Too Many Requests'} or the plain Laravel page) with Retry-After.
 */
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

module.exports = function throttle(max, minutes = 1, name = '') {
  return rateLimit({
    windowMs: minutes * 60 * 1000,
    limit: max,
    legacyHeaders: true,      // X-RateLimit-Limit / X-RateLimit-Remaining (+ Retry-After)
    standardHeaders: false,
    validate: false,
    keyGenerator: (req) => `${name}|${req.user ? 'u:' + req.user.id : ipKeyGenerator(req.ip || '')}`,
    handler: (req, res) => {
      res.status(429);
      if (req.expectsJson && req.expectsJson()) return res.json({ message: 'Too Many Requests' });
      return res.type('html').send(require('./errorHandler').plainPage(429, 'Too Many Requests'));
    },
  });
};
