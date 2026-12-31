'use strict';
/**
 * Launching a campaign: each active customer (limited to the audience size) gets the message by SMS and/or push.
 * Every message carries a personal tracking link (/t/<code>); the first visit stamps clicked_at, which feeds the campaign's
 * Open Rate (clicked / sent) and Conversions (clickers who then booked a shipment).
 */
const crypto = require('node:crypto');
const models = require('../models');
const { Op } = require('sequelize');
const Sms = require('./Sms');
const Push = require('./Push');

const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const baseUrl = () => (process.env.APP_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

async function record(campaignId, customerId, channel, code) {
  await models.sequelize.query('INSERT INTO campaign_recipients (campaign_id, customer_id, channel, code, sent_at, created_at, updated_at) VALUES (:c, :u, :ch, :code, :n, :n, :n)',
    { replacements: { c: campaignId, u: customerId, ch: channel, code, n: now() }, transaction: null });
}

const Campaigns = {
  launch(c, id) {
    setTimeout(async () => {
      try {
        const limit = Number(c.audience) > 0 ? Number(c.audience) : undefined;
        const customers = await models.Customer.findAll({ where: { status: 'Active', ...(c.channel === 'SMS' ? { phone: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] } } : {}) }, order: [['id', 'ASC']], limit, transaction: null });   // an SMS audience counts only customers who can receive it
        const text = c.message || c.name;
        for (const cu of customers) {
          if (/SMS/.test(c.channel) && cu.phone) {
            const code = crypto.randomBytes(8).toString('hex');
            if (await Sms.send(cu.phone, `${text} ${baseUrl()}/t/${code}`)) await record(id, cu.id, 'SMS', code);
          }
          if (c.channel === 'Push') {
            const devices = await models.sequelize.query('SELECT token, platform FROM device_tokens WHERE customer_id = :c', { replacements: { c: cu.id }, type: 'SELECT', transaction: null });
            for (const d of devices) {
              const code = crypto.randomBytes(8).toString('hex');
              if (await Push.send(d, c.name, text, `${baseUrl()}/t/${code}`)) await record(id, cu.id, 'Push', code);
            }
          }
        }
      } catch (e) { console.error('campaign launch failed:', e.message); }
    }, 100).unref();
  },

  /** Tracking-link visit: stamp the first click and return the landing URL (null for unknown codes). */
  async click(code) {
    const [r] = await models.sequelize.query('SELECT id FROM campaign_recipients WHERE code = :c', { replacements: { c: String(code).slice(0, 32) }, type: 'SELECT' });
    if (!r) return null;
    await models.sequelize.query('UPDATE campaign_recipients SET clicked_at = :n, updated_at = :n WHERE id = :i AND clicked_at IS NULL', { replacements: { n: now(), i: r.id } });
    return process.env.CAMPAIGN_LANDING_URL || baseUrl() + '/login';
  },
};
module.exports = Campaigns;
