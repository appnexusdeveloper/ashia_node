'use strict';
/** Representative KYC ID types per country (ISO2). '*' is the default list. */
const T = (code, name) => ({ code, name });
const BASE = [T('national_id', 'National ID'), T('passport', 'Passport'), T('residence_permit', 'Residence permit')];
const BY = { IN: [...BASE, T('aadhaar', 'Aadhaar'), T('pan', 'PAN card'), T('voter_id', 'Voter ID'), T('driving_licence', 'Driving licence')] };
const CC = require('./CountryCurrency');
const forCountry = (country) => BY[CC.iso2(country)] || BASE;
module.exports = { forCountry, codes: (country) => forCountry(country).map((x) => x.code) };
