# Smart WMS — mobile app & device integration guide

The mobile app code is not part of this repo; the server side is complete. Same router, two mounts:

| Client | Base URL | Auth |
|---|---|---|
| Web portal | `/admin/wms/api` | session + `X-CSRF-TOKEN` |
| Mobile apps | `/api/v1/warehouse` | `Authorization: Bearer <access token>` (existing login) |
| IoT / GPS devices | `/api/v1/warehouse/ingest/sensor`, `/ingest/gps` | `X-Device-Token` (issued by *IoT & Device Management → Register device*) |

Mobile screens map to endpoints: scan → `GET /lookup?code=`; receiving → `POST /receipts`, `POST /receipts/:id/advance`; dispatch → `/dispatches/...`; stock → `/crud/wms_stock`, `/inventory/:id/adjust|transfer`; pallets/containers → `/pallets/:id`, `/containers/:id`; customer app → `/customer/*` (tenant-isolated). Errors: `{success:false,error:{message,field_errors}}`. Permissions are enforced server-side per role.

Sensor payload: `{"temperature":4.2,"humidity":61,"recorded_at":"2026-11-30T10:00:00Z"}`. GPS: `{"lat":4.05,"lng":9.70}`.

Going live: set `WMS_INGEST_TOKEN`, provider URL/credentials, `WMS_MQTT_URL`, `WMS_CCTV_URL` (see `src/integrations/wms`), optional `WMS_AUTO_BILLING=true`. Until then those screens show "Awaiting Integration" — no data is simulated.
