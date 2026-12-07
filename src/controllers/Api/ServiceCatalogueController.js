'use strict';
/** Public service catalogue for the customer app: GET /services[?view=intro|booking][&group=international], /services/:id, /services/:id/sub-services. */
const { ApiError, ok } = require('../../utils/apiResponse');

const S = (id, code, name, group, description, tax, subs) => ({
  id, code, name, group, description, base_tax: tax, mobile_enabled: true, status: 'active',
  sub_services: subs.map((n, i) => ({ id: `${id}_${i + 1}`, service_id: id, name: n })),
});
const CATALOGUE = [
  S('domestic_road_freight_ftl', 'RF-FTL', 'Road Freight FTL', 'domestic', 'Full truckload road transport across Cameroon and Central Africa.', '19.25%', ['Dry van', 'Flatbed', 'Tanker', 'Refrigerated']),
  S('domestic_road_freight_ltl', 'RF-LTL', 'Road Freight LTL', 'domestic', 'Shared-load transport for smaller consignments.', '19.25%', ['Palletised', 'Loose cargo']),
  S('international_freight', 'INTL', 'International Freight', 'international', 'Cross-border freight between Cameroon, Gabon, Chad, CAR and Congo.', '0%', ['Cross-border road', 'Customs clearance', 'Transit documentation']),
  S('air_freight', 'AIR', 'Air Freight', 'international', 'Air cargo from Douala and Yaoundé airports.', '0%', ['Standard air cargo', 'Priority air cargo']),
  S('sea_freight', 'SEA', 'Sea Freight', 'international', 'Port-to-port and door-to-door container shipping via Douala and Kribi.', '0%', ['FCL', 'LCL', 'Port handling']),
  S('warehousing', 'WH', 'Warehousing', 'domestic', 'Storage, inventory management and distribution.', '19.25%', ['Short-term storage', 'Long-term storage', 'Pick & pack']),
  S('express_courier', 'EXP', 'Express Courier', 'domestic', 'Same-day and next-day parcel delivery.', '19.25%', ['Same-day', 'Next-day']),
  S('parcel_express', 'PARCEL', 'Parcel Express', 'domestic', 'Door-to-door parcels up to 50 kg with economy, standard, express and same-day service levels.', '19.25%', ['Economy', 'Standard', 'Express', 'Same-day']),
  S('project_heavy', 'PROJ', 'Project & Heavy Lift', 'domestic', 'Heavy, oversized and project cargo with specialised equipment and route planning.', '19.25%', ['Heavy haul', 'Oversized', 'Project logistics']),
  S('specialized_hazardous', 'HAZ', 'Specialised & Hazardous', 'domestic', 'Dangerous goods, fuel, chemicals and other regulated cargo with certified carriers.', '19.25%', ['Hazardous (ADR)', 'Fuel & chemicals', 'Regulated cargo']),
  S('bulk', 'BULK', 'Bulk Cargo', 'domestic', 'Loose and bulk commodities such as grain, cement, aggregates and minerals.', '19.25%', ['Dry bulk', 'Liquid bulk']),
  S('cold_chain', 'COLD', 'Cold Chain', 'domestic', 'Temperature-controlled transport and storage.', '19.25%', ['Chilled', 'Frozen']),
];
const brief = ({ sub_services, ...s }) => ({ ...s, sub_service_count: sub_services.length });
const find = (id) => { const s = CATALOGUE.find((x) => x.id === id || x.code.toLowerCase() === String(id).toLowerCase()); if (!s) throw new ApiError(404, 'Service not found.'); return s; };

module.exports = {
  list(req, res) {
    let rows = CATALOGUE;
    if (req.query.group) rows = rows.filter((s) => s.group === String(req.query.group).toLowerCase());
    if (req.query.q) rows = rows.filter((s) => s.name.toLowerCase().includes(String(req.query.q).toLowerCase()));
    if (req.query.view === 'intro') return ok(res, rows.map(({ id, code, name, description }) => ({ id, code, name, description })));
    if (req.query.view === 'booking') return ok(res, rows.map(({ id, code, name, group }) => ({ id, code, name, group })));
    ok(res, rows.map(brief));
  },
  show(req, res) {
    if (req.params.id === 'domestic_road_freight') {   // group intro: FTL + LTL road freight
      const sv = CATALOGUE.filter((s) => s.id.startsWith('domestic_road_freight_')).map(brief);
      return ok(res, { id: 'domestic_road_freight', name: 'Domestic Road Freight', description: 'Truck transport within Cameroon and Central Africa: full or shared loads, door to door.', services: sv });
    }
    const svc = find(req.params.id);
    if (['international_freight', 'air_freight', 'sea_freight'].includes(svc.id)) { const F = require('../../support/FreightConfig'); return ok(res, { ...svc, required_fields: F.requiredFieldMatrix(), optional_fields: F.OPTIONAL_FIELDS }); }
    ok(res, svc);
  },
  subServices(req, res) { ok(res, find(req.params.id).sub_services); },
};
module.exports.CATALOGUE = CATALOGUE;
