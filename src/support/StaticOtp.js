'use strict';
/**
 * Development/testing only: with OTP_STATIC=true every OTP the backend generates is the fixed code below.
 * Ignored (with a loud warning) and refused at startup when NODE_ENV=production. This is the ONLY place the code lives.
 */
const CODE = '123456';
const requested = () => /^(1|true|yes|on)$/i.test(String(process.env.OTP_STATIC || ''));
const production = () => process.env.NODE_ENV === 'production' || !['development', 'local', 'test'].includes(String(require('../config').app.env).toLowerCase());   // anything but dev/local/test (staging, production) refuses a fixed OTP
const enabled = () => requested() && !production();
/** Called once at startup: throws when the flag is on in production, warns when it is on elsewhere. */
const assertSafe = () => {
  if (requested() && production()) throw new Error('OTP_STATIC=true is not allowed when NODE_ENV=production. Remove it and restart.');
  if (enabled()) console.warn(`WARNING: static OTP ${CODE} enabled`);
};
module.exports = { CODE, enabled, assertSafe };
