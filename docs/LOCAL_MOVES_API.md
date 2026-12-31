# Local (intracity) moves: app API changes

Local / test server only. Booking, quotation, selection, confirmation, test-wallet payment, trip updates and proof of delivery work as before.
The examples show the `data` object of each response; the values are illustrative.

## service_type

`"intracity"` | `"intercity"` | `null`. It is `null` for non-road bookings, and while a pickup or delivery pin is missing.

Rule: same service zone = intracity, different zones = intercity. If either point is outside all zones: straight line up to 50 km = intracity, else intercity.

| Where | Field |
|---|---|
| Customer draft: create, get, every save, review | `service_type` |
| Customer submit, booking list, booking detail | `service_type` |
| Transporter: `/partner/smart/alerts`, `/partner/smart/bookings/:id`, `.../bid`, `/partner/jobs`, `/partner/trips` | `service_type` |
| Driver: `/assignments`, `/assignments/:id`, dashboard `current_trip` | `service_type` |
| Admin booking list and detail | `move_type` (filter `?move_type=intracity`) |

Admin uses `move_type` because Admin's `service_type` already means "Door to Door", "Depot to Depot" and so on.

```json
{ "id": 41, "status": "Draft", "service_type": "intracity", "sections_done": ["route"], "data": { "route": { "origin": "Mumbai", "destination": "Mumbai" } } }
```

```json
{ "booking_id": 512, "booking_number": "BKG-92513-X1A", "pickup_city": "Mumbai", "destination_city": "Mumbai", "service_type": "intracity", "distance_km": 0.4, "status": "SENT" }
```

## Route estimate: POST /routes/calculate

Request:

```json
{ "origin": "Mumbai", "destination": "Mumbai", "pickup_lat": 19.0596, "pickup_lng": 72.8295, "delivery_lat": 18.9067, "delivery_lng": 72.8147 }
```

Local response:

```json
{ "origin": "Mumbai", "destination": "Mumbai", "service_type": "intracity", "distance_km": 22.2, "duration_minutes": 53, "distance_source": "estimated",
  "eta_hours": 1, "transit_days": 0, "stops": [], "price_on_request": true, "reason": "Transporters quote the price after you submit.", "estimated_price": null, "currency": "INR" }
```

- `distance_source` is `route` (road distance from the map service) or `estimated` (straight line x 1.3).
- `duration_minutes` is calculated from the distance at 25 km/h local and 45 km/h intercity. It does not use live traffic.
- Intercity responses keep their old fields and gain `service_type` and `duration_minutes`.
- Same city with no coordinates returns 422.

## Pickup slots: GET /schedule/slots

`?date=2027-01-02&pickup_lat=19.0596&pickup_lng=72.8295&delivery_lat=18.9067&delivery_lng=72.8147`

`service_type=intracity` can replace the delivery pin.

```json
{ "date": "2027-01-02", "timezone": "Asia/Kolkata", "service_type": "intracity",
  "slots": [ { "id": "14:00-16:00", "from": "14:00", "to": "16:00" }, { "id": "16:00-18:00", "from": "16:00", "to": "18:00" } ] }
```

- Format: `HH:MM-HH:MM`, 24-hour, pickup location time.
- Local slots: 2 hours each, 08:00 to 20:00. A slot is removed once its start time is reached.
- Save it with `PUT .../drafts/:id/schedule` `{ "pickup_date": "2027-01-02", "slot": "14:00-16:00" }`.
- A passed slot returns 422 on `slot`, both when saving and at submit.
- Without pins or `service_type`, the old four intercity slots are returned.

## Vehicle types: GET /meta/vehicle-types

Add `service_type=intracity`, or the four pin parameters. Local vehicles come first; larger ones are still listed.

```json
[ { "id": "3wheeler", "code": "3wheeler", "name": "3-wheeler cargo", "capacity_tonnes": 0.5, "volume_m3": 3, "image_url": null, "sort_order": 0, "local_suitable": true },
  { "id": "ace", "code": "ace", "name": "Small pickup (Tata Ace)", "capacity_tonnes": 0.75, "volume_m3": 3.5, "image_url": null, "sort_order": 1, "local_suitable": true } ]
```

The 3-wheeler is new, is offered for local moves only, and has no rate card.

## Other rules

- Road freight drafts may now have the same pickup and delivery city. The places must differ, and the delivery pin is required at submit.
- `load_type: "shared"` on a local move returns 422 on `load_type`: "Shared truck loading is not available for local moves yet. Book a full truck."
- Alerts for local moves: 15 km, then 30 km, then 90 km, waiting 15 minutes at each step while there is no quotation. Intercity stays at 90 km.

## Admin

Pricing > Household Setup: the radii, the waiting time, the local vehicle ticks and the service zones.

## Limits

- Widening applies to the transporter-bidding flow and runs on the server's one-minute scheduler.
- Marketplace loads (`/partner/opportunities`) are not classified.
- The Delhi NCR and Mumbai zone boundaries are approximate. Check them in Admin.

## Test data

`node scripts/seed-local-test.js` creates the Mumbai test transporter, vehicle and driver (local database only).

## Pickup dates and slots (all road moves)

- `GET /schedule/available-dates` includes today while at least one pickup slot is still open (Sundays are still excluded).
- `?month=YYYY-MM` returns that month's remaining dates; a past month returns `[]`; a bad format is a 422.
- `/schedule/slots` leaves out started slots for local and intercity moves. Intercity windows are unchanged: 08-10, 10-12, 13-15, 15-17.
- Saving the schedule, submitting a draft and creating a booking reject a started slot for local and intercity road moves (422 on `slot`, or `pickup_date` for a past date).
- "Today" and "started" use the pickup location's time. Send `pickup_lat` and `pickup_lng` to **both** endpoints (plus `delivery_lat`/`delivery_lng` or `service_type=intracity` for local moves). Without them, Douala time is used.
