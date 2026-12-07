'use strict';

// Audits the configured country records and decodes every referenced PNG.
// Run with: node scripts/audit-country-flags.js
const zlib = require('node:zlib');
const { countries, phoneCountryCodes, getFlagPngUrl } = require('@sil/data');
const records = require('../src/support/MobileReference').COUNTRIES;
const dialCodes = new Map(phoneCountryCodes.map((country) => [country.code, country.phoneCode]));
const concurrency = 8;
const failures = [];
let cursor = 0;
let checked = 0;

function validatePng(buffer) {
  if (buffer.length < 45 || buffer.toString('hex', 0, 8) !== '89504e470d0a1a0a') throw new Error('Invalid PNG signature');
  let offset = 8; let width = 0; let height = 0; let bitDepth = 0; let colorType = -1; let interlace = -1; const idat = [];
  while (offset + 12 <= buffer.length) {
    const size = buffer.readUInt32BE(offset); const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + size > buffer.length) throw new Error('Truncated PNG chunk');
    if (type === 'IHDR') { width = buffer.readUInt32BE(offset + 8); height = buffer.readUInt32BE(offset + 12); bitDepth = buffer[offset + 16]; colorType = buffer[offset + 17]; interlace = buffer[offset + 20]; }
    if (type === 'IDAT') idat.push(buffer.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
    if (type === 'IEND') break;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType];
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(bitDepth) || interlace !== 0) throw new Error('Unsupported or invalid PNG header');
  const decoded = zlib.inflateSync(Buffer.concat(idat));
  const minimumBytes = height * (1 + Math.ceil(width * channels * bitDepth / 8));
  if (decoded.length < minimumBytes) throw new Error('PNG pixel data is incomplete');
  return { width, height };
}

async function checkRecord(country) {
  if (!country.name || !/^[A-Z]{2}$/.test(country.code)) throw new Error('Missing name or invalid ISO alpha-2 code');
  if (!country.dial_code && dialCodes.has(country.code)) throw new Error('Missing dialing code');
  const expectedUrl = getFlagPngUrl(country.code, 160);
  if (country.flag_url !== expectedUrl) throw new Error('Flag URL does not match the ISO code');
  const response = await fetch(country.flag_url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  if (!(response.headers.get('content-type') || '').toLowerCase().includes('image/png')) throw new Error('Response is not image/png');
  const image = validatePng(Buffer.from(await response.arrayBuffer()));
  if (image.width < 20 || image.height < 10) throw new Error('Flag image dimensions are too small');
}

async function worker() {
  while (true) {
    const index = cursor++;
    if (index >= records.length) return;
    const country = records[index];
    try { await checkRecord(country); checked++; }
    catch (error) { failures.push({ code: country.code, name: country.name, url: country.flag_url, error: error.message }); }
  }
}

async function main() {
  const uniqueCodes = new Set(records.map((country) => country.code));
  const missingDatasetCountries = countries.filter((country) => country.alpha2 !== 'XN' && !uniqueCodes.has(country.alpha2)).map((country) => country.alpha2);
  if (uniqueCodes.size !== records.length) failures.push({ error: 'Duplicate ISO codes in country records' });
  if (missingDatasetCountries.length) failures.push({ error: 'Countries missing from app records: ' + missingDatasetCountries.join(', ') });
  await Promise.all(Array.from({ length: concurrency }, worker));
  console.log(JSON.stringify({ total: records.length, decodedFlagImages: checked, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
