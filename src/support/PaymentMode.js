'use strict';
/** Payment gateway mode. No real gateway is wired in yet: anything except PAYMENT_MODE=live runs in TEST mode (intents settle immediately as test payments). */
const mode = () => ((process.env.PAYMENT_MODE || 'fake').toLowerCase() === 'live' ? 'live' : 'test');
/** Bank-transfer instructions (set BANK_NAME / BANK_ACCOUNT_NAME / BANK_ACCOUNT_NUMBER / BANK_IBAN / BANK_SWIFT in the environment). */
const bank = () => {
  const e = process.env; const d = { bank_name: e.BANK_NAME, account_name: e.BANK_ACCOUNT_NAME, account_number: e.BANK_ACCOUNT_NUMBER, iban: e.BANK_IBAN, swift: e.BANK_SWIFT };
  return d.bank_name || d.account_number || d.iban ? Object.fromEntries(Object.entries(d).filter(([, v]) => v)) : null;
};
/** Operators accepted for mobile money. */
const OPERATORS = ['airtel', 'moov'];
module.exports = { mode, bank, OPERATORS };
