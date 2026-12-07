'use strict';
/** Customs authority / broker gateway over HTTP. Configure CUSTOMS_API_URL (+ CUSTOMS_API_TOKEN). Nothing is faked: without configuration, submission is refused
 *  and clearance stays an internal workflow. The gateway receives POST {declaration fields} and must answer 2xx JSON {reference, status?}.
 *  Status updates come back through POST /api/v1/webhooks/customs with header X-Customs-Secret = CUSTOMS_WEBHOOK_SECRET. */
const configured = () => !!process.env.CUSTOMS_API_URL;
async function submit(decl) {
  if (!configured()) return { ok: false, reason: 'not_configured' };
  const body = { number: decl.number, kind: decl.kind, goods: decl.goods, hs_code: decl.hs_code, border: decl.border, broker: decl.broker, booking: decl.booking_number, customer: decl.customer_name };
  try {
    const res = await fetch(process.env.CUSTOMS_API_URL, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.CUSTOMS_API_TOKEN ? { authorization: `Bearer ${process.env.CUSTOMS_API_TOKEN}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, reason: 'gateway_error', status: res.status, message: j.message || `Gateway HTTP ${res.status}` };
    return { ok: true, reference: String(j.reference || j.ref || j.id || '').slice(0, 60) || null };
  } catch (e) { return { ok: false, reason: 'unreachable', message: e.message }; }
}
module.exports = { configured, submit };
