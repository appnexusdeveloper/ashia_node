'use strict';
/** Static reference data for the driver app (lookups, policy text, checklists). Operational data lives in the database. */
const o = (...codes) => codes.map(([code, name]) => ({ code, name }));
const legalText = (title, body) => ({ title, body: `${body}\n\n(DRAFT policy text - replace with the approved ASHIA Logistics wording.)` });

const fs = require('node:fs'); const path = require('node:path');
// Approved wording can be dropped in as resources/legal/driver_<type>.md (terms, privacy, location, safety); it replaces the draft text with no code change.
const approved = (type, fallback) => { try { const f = path.join(__dirname, '..', '..', 'resources', 'legal', `driver_${type}.md`); return fs.existsSync(f) ? { title: fallback.title, body: fs.readFileSync(f, 'utf8') } : fallback; } catch (e) { return fallback; } };

const M = {
  __draft: null,
  legalVersion: '1.0',
  legal: {
    terms: legalText('Terms of Use', 'Drivers must use the ASHIA Driver App only for assigned trips and keep their credentials private.'),
    privacy: legalText('Privacy Policy', 'ASHIA Logistics processes your identity, trip and location data to run deliveries and keep you safe.'),
    location: legalText('Location Tracking Policy', 'Your location is shared with operations only while you are on an active trip or share live location.'),
    safety: legalText('Safety Policy', 'Make the situation safe first. Never use the app while the vehicle is moving. Report incidents immediately.'),
  },
  config: (config) => ({ version: '1.0.0', build: 100, environment: config.app.env, force_update: false, min_supported_version: '1.0.0', features: { sos: true, offline_sync: true, biometric: true, live_tracking: true }, support_phone: process.env.SUPPORT_PHONE || null }),
  onboardingSlides: [
    { id: 1, title: 'Your trips, one place', body: 'Accept trips, inspect your vehicle and navigate with confidence.' },
    { id: 2, title: 'Stay safe on the road', body: 'SOS, incident reporting and roadside support are one tap away.' },
    { id: 3, title: 'Get paid clearly', body: 'Track earnings, allowances and reimbursements for every trip.' },
  ],
  languages: o(['en', 'English'], ['fr', 'Français']),   // Arabic is not offered (see support/Locales.js)
  bloodGroups: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'],
  nationalities: o(['CM', 'Cameroonian'], ['GA', 'Gabonese'], ['CF', 'Central African'], ['TD', 'Chadian'], ['CG', 'Congolese'], ['GQ', 'Equatorial Guinean'], ['NG', 'Nigerian']),
  relationships: o(['spouse', 'Spouse'], ['parent', 'Parent'], ['sibling', 'Sibling'], ['child', 'Child'], ['friend', 'Friend'], ['other', 'Other']),
  licenceCategories: o(['B', 'Light vehicles'], ['C', 'Rigid trucks'], ['CE', 'Articulated trucks'], ['D', 'Passenger transport'], ['BE', 'Light vehicle with trailer']),
  vehicleTypes: o(['pickup', 'Pickup'], ['van', 'Van'], ['rigid_truck', 'Rigid truck'], ['semi_trailer', 'Semi-trailer'], ['tanker', 'Tanker'], ['container_carrier', 'Container carrier']),
  rejectionReasons: o(['unavailable', 'Not available at that time'], ['rest_required', 'Rest period required'], ['vehicle_issue', 'Vehicle not roadworthy'], ['licence_mismatch', 'Licence category does not match'], ['route_unsafe', 'Route unsafe'], ['personal', 'Personal emergency'], ['other', 'Other']),
  expenseTypes: o(['fuel', 'Fuel'], ['toll', 'Toll'], ['parking', 'Parking'], ['meals', 'Meals'], ['repair', 'Repair'], ['other', 'Other']),
  fuelTypes: o(['diesel', 'Diesel'], ['petrol', 'Petrol']),
  incidentCategories: o(['breakdown', 'Breakdown'], ['accident', 'Accident'], ['emergency', 'Emergency'], ['cargo', 'Cargo issue'], ['security', 'Security'], ['illness', 'Illness'], ['refused_entry', 'Refused entry'], ['fine', 'Fine'], ['seal_broken', 'Seal broken'], ['border_closed', 'Border closed']),
  incidentSeverities: ['low', 'medium', 'high', 'critical'],
  ticketCategories: o(['trip', 'Trip issue'], ['payment', 'Payment'], ['vehicle', 'Vehicle'], ['app', 'App problem'], ['account', 'Account'], ['other', 'Other']),
  sensitiveFields: ['name', 'phone', 'national_id', 'date_of_birth', 'nationality'],
  documentTypes: ['national_id', 'passport', 'medical', 'training', 'adr', 'permit', 'licence', 'other'],
  certTypes: ['medical', 'training', 'adr', 'defensive_driving'],
  requiredDocs: ['national_id', 'medical'],
  vehicleDocTypes: ['registration', 'fitness', 'pollution', 'hazgoods', 'insurance', 'other'],
  vehicleFeatures: ['GPS tracker', 'ABS', 'Reverse camera'],
  supportTypes: ['mechanic', 'towing', 'replacement_vehicle', 'medical', 'security'],
  quickActions: ['accept_trip', 'start_inspection', 'report_incident', 'sos', 'messages'],
  briefing: [{ title: 'Seat belts at all times' }, { title: 'No phone use while driving' }, { title: 'Observe rest breaks every 4 hours' }],
  defaultInstructions: [{ title: 'Verify cargo count and seals before departure' }, { title: 'Keep the cargo dry and secured' }, { title: 'Do not deviate from the planned route without approval' }],
  borderRequirements: ['Driver ID and licence', 'Vehicle registration', 'Cargo manifest / waybill', 'Customs declaration', 'Permits for the destination country'],
  emergencyContacts: [{ name: 'Police', number: '117' }, { name: 'Fire / Rescue', number: '118' }, { name: 'Ambulance (SAMU)', number: '119' }, { name: 'ASHIA Operations Control', number: process.env.SUPPORT_PHONE || null }],
  announcements: [{ id: 'safety-1', title: 'Rainy season driving', body: 'Reduce speed on wet roads and increase following distance.', type: 'safety' }],
  inspectionTemplate: {
    groups: [
      { group: 'Exterior', items: ['Tyres and wheel nuts', 'Lights and indicators', 'Mirrors', 'Windscreen and wipers', 'Body damage'] },
      { group: 'Engine & fluids', items: ['Engine oil', 'Coolant', 'Brake fluid', 'Fuel leaks'] },
      { group: 'Safety equipment', items: ['Fire extinguisher', 'Warning triangle', 'First-aid kit', 'Spare wheel and jack'] },
      { group: 'Cab', items: ['Brakes', 'Horn', 'Seat belt', 'Dashboard warnings'] },
    ],
    results: ['pass', 'fail', 'na'],
  },
  loadingChecklist: ['Vehicle clean and dry', 'Cargo matches waybill', 'Package count verified', 'Cargo secured and strapped', 'Seals applied and recorded', 'Documents received'],
  safetyCentre: { guidance: ['Stop in a safe place and switch on hazard lights', 'Check for injuries and call emergency services', 'Do not move the vehicle after an accident unless required', 'Report to operations'], contacts: null },
  supportContacts: [{ name: 'Ops Control Room', channel: 'phone' }, { name: 'Technical Support', channel: 'phone' }, { name: 'Fleet Manager', channel: 'phone' }, { name: 'Medical Assistance', channel: 'phone' }, { name: 'WhatsApp Support', channel: 'whatsapp' }],
  help: [
    { id: 1, title: 'How do I accept a trip?', body: 'Open Trips, choose the new assignment and tap Accept.' },
    { id: 2, title: 'How do I report an incident?', body: 'Use the Safety Centre or the SOS button, then add photos.' },
    { id: 3, title: 'How is my pay calculated?', body: 'Earnings combine trip allowances, bonuses and approved reimbursements.' },
  ],
  faqs: [{ q: 'What if I lose network?', a: 'Events and locations are queued offline and synced when you reconnect.' }, { q: 'Can I change my phone number?', a: 'Submit a profile change request from Profile.' }],
  videos: [{ id: 1, title: 'Getting started', url: null }, { id: 2, title: 'Completing a delivery', url: null }],
  about: { name: 'ASHIA Logistics', description: 'Road, air and sea freight across Central Africa.', version: '1.0.0', build: 100 },
  defaultSettings: { language: 'en', theme: 'system', map_app: 'google', date_format: 'DD/MM/YYYY', distance_unit: 'km', font_scale: 1, high_contrast: false },
  defaultNotifPrefs: { trips: true, payments: true, system: true, push: true, email: false, sms: false },
  privacy: { title: 'Privacy & Location Tracking', body: 'Location is collected during active trips and when you share live location. Operations use it for ETAs, safety and customer tracking.' },
};
// Editable content: resources/driver/{help,faqs,videos,about}.json override the built-in placeholders (no code change).
for (const k of ['help', 'faqs', 'videos', 'about']) { try { const f = path.join(__dirname, '..', '..', 'resources', 'driver', k + '.json'); if (fs.existsSync(f)) M[k] = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { /* keep placeholder */ } }
M.__draft = { ...M.legal };
for (const t of Object.keys(M.legal)) Object.defineProperty(M.legal, t, { enumerable: true, get: () => approved(t, M.__draft[t]) });
M.licenceCategoriesFor = (country) => String(country || '').toUpperCase() === 'IN'
  ? o(['LMV', 'Light Motor Vehicle'], ['MGV', 'Medium Goods Vehicle'], ['HMV', 'Heavy Motor Vehicle'], ['HPMV', 'Heavy Passenger Motor Vehicle'])
  : M.licenceCategories;
module.exports = M;
