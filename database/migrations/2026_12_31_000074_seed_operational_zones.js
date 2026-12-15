'use strict';

/**
 * Seeds operational zones so the Branch form's "Operational zone" dropdown has options.
 *  - Cameroon / Central African Republic / Gabon: one zone per administrative division (state set, first city).
 *  - Every other country region: five generic zones (no state, so they show for any state).
 * Idempotent: a zone code already present in a region is skipped.
 */
const Z = {
  'Cameroon': { Adamawa: 'Ngaoundéré', Centre: 'Yaoundé', East: 'Bertoua', 'Far North': 'Maroua', Littoral: 'Douala', North: 'Garoua', 'North-West': 'Bamenda', South: 'Ebolowa', 'South-West': 'Buea', West: 'Bafoussam' },
  'Central African Republic': { Bangui: 'Bangui', "Ombella-M'Poko": 'Bimbo', Lobaye: 'Mbaïki', 'Mambéré-Kadéï': 'Berbérati', 'Nana-Mambéré': 'Bouar', 'Sangha-Mbaéré': 'Nola', Ouham: 'Bossangoa', 'Ouham-Pendé': 'Bozoum', Kémo: 'Sibut', 'Nana-Grébizi': 'Kaga-Bandoro', Ouaka: 'Bambari', 'Basse-Kotto': 'Mobaye', 'Haute-Kotto': 'Bria', Mbomou: 'Bangassou', 'Haut-Mbomou': 'Obo', Vakaga: 'Birao', 'Bamingui-Bangoran': 'Ndélé' },
  'Gabon': { Estuaire: 'Libreville', 'Haut-Ogooué': 'Franceville', 'Moyen-Ogooué': 'Lambaréné', Ngounié: 'Mouila', Nyanga: 'Tchibanga', 'Ogooué-Ivindo': 'Makokou', 'Ogooué-Lolo': 'Koulamoutou', 'Ogooué-Maritime': 'Port-Gentil', 'Woleu-Ntem': 'Oyem' },
};
const GENERIC = ['Central', 'North', 'South', 'East', 'West'];

module.exports = {
  async up({ context: qi }) {
    const q = qi.sequelize; const now = new Date();
    const [regions] = await q.query('SELECT id, country, code FROM regions WHERE deleted_at IS NULL');
    const add = async (regionId, code, name, state, city) => {
      const [h] = await q.query('SELECT id FROM operational_zones WHERE region_id = :r AND code = :c', { replacements: { r: regionId, c: code } });
      if (!h.length) await q.query("INSERT INTO operational_zones (name, code, region_id, state, city, status, created_at, updated_at) VALUES (:n,:c,:r,:s,:ci,'Active',:now,:now)", { replacements: { n: name, c: code, r: regionId, s: state, ci: city, now } });
    };
    for (const r of regions) {
      const z = Z[r.country];
      if (z) { let i = 0; for (const [st, city] of Object.entries(z)) await add(r.id, 'Z' + String(++i).padStart(2, '0'), st + ' Zone', st, city); }
      else { let i = 0; for (const g of GENERIC) await add(r.id, 'Z' + String(++i).padStart(2, '0'), g + ' Zone', null, null); }
    }
  },
  async down() {},
};
