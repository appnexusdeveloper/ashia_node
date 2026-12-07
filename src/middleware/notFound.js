'use strict';
/** Route::fallback(fn () => response()->view('auth.denied', ['code' => 404], 404)) */
module.exports = function notFound(req, res) {
  return res.status(404).render('auth/denied', { code: 404 });
};
