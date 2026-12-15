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
// Mobile-money providers per operating country (one list for the partner master data and customer payments).
const PROVIDERS = { TD: ['airtel_money', 'moov_money'], CM: ['mtn_momo', 'orange_money'], CF: ['moov_money', 'orange_money'], GA: ['airtel_money', 'moov_money'], CG: ['mtn_momo', 'airtel_money'], NE: ['airtel_money', 'moov_money'], NG: ['mtn_momo', 'airtel_money'], IN: ['paytm', 'phonepe', 'airtel_payments_bank'] };
const NAMES = { TD: 'TD', CHAD: 'TD', CM: 'CM', CAMEROON: 'CM', CF: 'CF', 'CENTRAL AFRICAN REPUBLIC': 'CF', GA: 'GA', GABON: 'GA', CG: 'CG', CONGO: 'CG', NE: 'NE', NIGER: 'NE', NG: 'NG', NIGERIA: 'NG', IN: 'IN', INDIA: 'IN' };
const providersFor = (country) => PROVIDERS[NAMES[String(country || '').trim().toUpperCase()]] || null;
module.exports = { mode, bank, OPERATORS, PROVIDERS, providersFor };
