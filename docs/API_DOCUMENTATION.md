# Routes

All routes are defined in `src/routes/web.js`. Mutating routes require a CSRF token (`_token` field or `X-CSRF-TOKEN` header) and a session.

| Method | Path | Notes |
|---|---|---|
| GET | `/up` | health check |
| GET/POST | `/login`, `/logout` | session login |
| GET/POST | `/2fa`, `/2fa/resend` | 6-digit code, throttled |
| GET/POST | `/forgot-password`, `/reset-password[/:token]` | password reset, throttled |
| GET | `/session-expired`, `/access-denied` | static states |
| GET | `/admin/dashboard` | redirects to `/admin/dashboard/enterprise-overview` |
| GET | `/admin/:module`, `/admin/:module/:screen` | data-driven portal screens (`src/support/screens`) |
| POST/PUT/DELETE | `/admin/data/:ds[/:id]` | dataset CRUD (`write` / `delete` ability) |
| POST | `/admin/form/:module/:screen` | screen form submit |
| GET | `/admin/export/dataset/:ds`, `/admin/export/screen/:module/:screen` | CSV export |
| POST | `/admin/block`, `/admin/action`, `/admin/toggle` | block overrides, action log, settings toggles (`admin`) |
| GET | `/admin/api/:ds`, `/admin/api/:ds/options` | read-only JSON over datasets |
| POST | `/admin/workflow/bookings`, `/bookings/:booking/approve` | booking workflow |
| GET | `/admin/workflow/dispatch/ready` | shipments ready for dispatch |
| POST | `/admin/workflow/shipments/:shipment/{dispatch,status,deliver}` | shipment lifecycle |
| GET | `/admin/workflow/shipments/:shipment/{pod,tracking}` | proof of delivery, tracking |

Mobile-app API contracts: [CUSTOMER_APP_API_ENDPOINTS.md](CUSTOMER_APP_API_ENDPOINTS.md), [DRIVER_APP_API_ENDPOINTS.md](DRIVER_APP_API_ENDPOINTS.md), [Transporter_App_API_Endpoints.md](Transporter_App_API_Endpoints.md).
