'use strict';
/**
 * Smart WMS device/provider integration layer. Nothing here fabricates data: a provider is "connected" only when it is configured
 * through environment variables AND has delivered at least one payload. Credentials are never stored in code.
 *
 *   WMS_INGEST_TOKEN        shared secret for the REST/webhook ingest endpoints (POST /api/v1/warehouse/ingest/{sensor|gps})
 *   WMS_MQTT_URL            e.g. mqtts://broker.example.com:8883   (requires `npm i mqtt`; optional)
 *   WMS_MQTT_USERNAME / WMS_MQTT_PASSWORD / WMS_MQTT_TOPIC (default "wms/#")
 *   WMS_PROVIDER_REST_URL / WMS_PROVIDER_REST_KEY   third-party provider polling endpoint (adapter below)
 *   WMS_CCTV_URL            VMS/NVR base URL (CCTV integration-ready; no stream is proxied until configured)
 *
 * MQTT payload (JSON): {"kind":"sensor","device_code":"DEV-1","temperature":4.2,"humidity":61} | {"kind":"gps","device_code":"DEV-2","asset_type":"container","asset_id":7,"lat":4.05,"lng":9.7}
 */
const env = process.env;
const state = { rest: null, timer: null, mqtt: { started: false, error: null, last_message_at: null } };

function status() {
  const has = (k) => !!env[k];
  return {
    adapters: [
      { id: 'webhook', label: 'REST / Webhook ingest', configured: has('WMS_INGEST_TOKEN') || true, endpoint: '/api/v1/warehouse/ingest/{sensor|gps}', auth: 'X-Device-Token (per-device token or WMS_INGEST_TOKEN)', state: 'ready — waiting for device payloads' },
      { id: 'mqtt', label: 'MQTT broker', configured: has('WMS_MQTT_URL'), state: !has('WMS_MQTT_URL') ? 'not configured (set WMS_MQTT_URL)' : state.mqtt.started ? 'subscribed' : `not running${state.mqtt.error ? ': ' + state.mqtt.error : ''}`, last_message_at: state.mqtt.last_message_at },
      { id: 'provider_rest', label: 'Third-party provider (REST polling)', configured: has('WMS_PROVIDER_REST_URL') && has('WMS_PROVIDER_REST_KEY'), state: has('WMS_PROVIDER_REST_URL') ? (state.rest ? (state.rest.error ? 'poll error: ' + state.rest.error : 'polling OK, last ' + state.rest.last_poll_at) : 'configured — waiting for first poll') : 'not configured (set WMS_PROVIDER_REST_URL / WMS_PROVIDER_REST_KEY)' },
      { id: 'cctv', label: 'CCTV / VMS', configured: has('WMS_CCTV_URL'), state: has('WMS_CCTV_URL') ? 'configured — use /integrations/cctv for live reachability; streams not proxied' : 'not connected — no CCTV integration is active' },
    ],
    note: 'Devices show "Awaiting Integration" until real payloads arrive. No simulated readings are generated.',
  };
}

/** Start the optional MQTT subscriber. Safe no-op when not configured or the `mqtt` package is absent. */
function startMqtt() {
  if (!env.WMS_MQTT_URL || state.mqtt.started) return;
  let mqtt; try { mqtt = require('mqtt'); } catch (_) { state.mqtt.error = 'package "mqtt" not installed'; console.warn('[wms] MQTT configured but "mqtt" package is not installed.'); return; }
  const A = require('../../services/wms/assets');
  const client = mqtt.connect(env.WMS_MQTT_URL, { username: env.WMS_MQTT_USERNAME, password: env.WMS_MQTT_PASSWORD });
  client.on('connect', () => { state.mqtt.started = true; state.mqtt.error = null; client.subscribe(env.WMS_MQTT_TOPIC || 'wms/#'); });
  client.on('error', (e) => { state.mqtt.error = e.message; });
  client.on('message', async (_t, buf) => {
    try { const p = JSON.parse(buf.toString()); state.mqtt.last_message_at = new Date().toISOString(); await A.ingest(p.kind || 'sensor', env.WMS_INGEST_TOKEN, p); } catch (e) { console.warn('[wms] mqtt payload rejected:', e.message); }
  });
}

/** Third-party provider polling: GET WMS_PROVIDER_REST_URL (Bearer WMS_PROVIDER_REST_KEY) -> JSON array of payloads
 *  [{kind:'sensor'|'gps', device_code, ...}] every WMS_PROVIDER_POLL_SECONDS (default 60). Payloads pass through the normal ingest rules. */
async function pollProvider() {
  if (!env.WMS_PROVIDER_REST_URL || !env.WMS_PROVIDER_REST_KEY) return { polled: 0 };
  const A = require('../../services/wms/assets'); let ok = 0; let rejected = 0;
  try {
    const r = await fetch(env.WMS_PROVIDER_REST_URL, { headers: { Authorization: 'Bearer ' + env.WMS_PROVIDER_REST_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); const list = Array.isArray(j) ? j : (j.data || j.readings || []);
    for (const p of list) { try { await A.ingest(p.kind || 'sensor', env.WMS_INGEST_TOKEN, p); ok++; } catch (e) { rejected++; } }
    state.rest = { last_poll_at: new Date().toISOString(), error: null, accepted: ok, rejected };
  } catch (e) { state.rest = { last_poll_at: new Date().toISOString(), error: e.message, accepted: 0, rejected: 0 }; }
  return state.rest;
}
function startPolling() {
  if (!env.WMS_PROVIDER_REST_URL || state.timer) return;
  state.timer = setInterval(pollProvider, Math.max(15, Number(env.WMS_PROVIDER_POLL_SECONDS) || 60) * 1000); state.timer.unref();
}
/** CCTV/VMS: live reachability probe of WMS_CCTV_URL (video streams themselves are not proxied by WMS). */
async function cctvHealth() {
  if (!env.WMS_CCTV_URL) return { configured: false, reachable: false };
  try { const r = await fetch(env.WMS_CCTV_URL, { method: 'HEAD', headers: env.WMS_CCTV_KEY ? { Authorization: 'Bearer ' + env.WMS_CCTV_KEY } : {}, signal: AbortSignal.timeout(5000) }); return { configured: true, reachable: r.status < 500, http_status: r.status, checked_at: new Date().toISOString() }; } catch (e) { return { configured: true, reachable: false, error: e.message }; }
}
module.exports = { status, startMqtt, pollProvider, startPolling, cctvHealth };
