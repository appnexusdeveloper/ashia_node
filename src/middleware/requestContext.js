'use strict';
/** Wraps every request in the AsyncLocalStorage context (support/requestContext.js) so services can read the current req/user. */
const requestContext = require('../support/requestContext');

module.exports = function requestContextMiddleware(req, res, next) {
  requestContext.run(() => next(), { req });
};
