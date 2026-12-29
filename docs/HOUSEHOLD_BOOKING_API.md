# Road booking: Furniture & Household, Intracity / Intercity (items 105–112)

Base URL `/api/v1`. All calls need `Authorization: Bearer <token>` except the catalogue.
The samples below are written from the code; they were not captured from a running server.

**Status: not deployed and not tested.**

## Envelope and errors

```json
{ "success": true, "data": {}, "message": "OK" }
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "The given data was invalid.", "field_errors": { "items.0.quantity": ["The quantity must be a whole number of 1 or more."] }, "request_id": "req_..." } }
```

| HTTP | code | When |
|---|---|---|
| 401 | `NO_TOKEN`, `ACCESS_TOKEN_EXPIRED`, `ACCESS_TOKEN_INVALID` | Sign-in |
| 404 | `NOT_FOUND` | Draft or booking is not yours or does not exist |
| 409 | `CONFLICT` | Draft already submitted |
| 422 | `VALIDATION_ERROR` | See `field_errors` |

## 105. Booking type

`POST /customer/bookings/drafts` takes `booking_type`: `goods` (default) or `household`. `PATCH /customer/bookings/drafts/:id` can change it.
A household booking needs `service` = `domestic_road_freight_ftl` or `domestic_road_freight_ltl`.

```json
{ "booking_type": "household", "service": "domestic_road_freight_ftl",
  "origin": "Douala", "pickup_address": "Akwa, Rue 12", "pickup_contact_name": "A. Ndi", "pickup_contact_phone": "+237670000001", "pickup_lat": 4.05, "pickup_lng": 9.70,
  "destination": "Yaoundé", "delivery_address": "Bastos", "delivery_contact_name": "B. Ewane", "delivery_contact_phone": "+237670000002", "delivery_lat": 3.89, "delivery_lng": 11.51 }
```
Response `201`: `{ "id": 41, "status": "Draft", "sections_done": ["route"], "data": { "route": { }, "booking_type": "household" } }`

Then set the date as before: `PUT /customer/bookings/drafts/:id/schedule` `{ "pickup_date": "2027-01-10", "slot": "08:00-10:00" }`.
No cargo, vehicle, handling or documents step.

## 106. Catalogue and items

`GET /customer/household/catalogue?search=&category=furniture|appliances|household&lang=en|fr|ar`

```json
{ "categories": [ { "id": "furniture", "name": "Furniture" }, { "id": "appliances", "name": "Home Appliances" }, { "id": "household", "name": "Household Items" } ],
  "items": [ { "id": 1, "code": "bed", "category": "furniture", "name": "Bed", "name_en": "Bed", "name_fr": "Lit", "name_ar": "سرير", "image": null, "active": true } ] }
```

`PUT /customer/bookings/drafts/:id/items` (replaces the list)

```json
{ "items": [ { "catalogue_item_id": 1, "quantity": 2 }, { "custom_name": "Piano", "quantity": 1 } ], "description": "Two-room move" }
```
Response: `{ "id": 41, "status": "Draft", "sections_done": ["route","items","schedule"], "data": { "items": [ ], "description": "Two-room move" } }`

## 107. Help and access (all optional)

`PUT /customer/bookings/drafts/:id/access`

```json
{ "packing_help": true, "loading_help": true, "unloading_help": true, "dismantle_reassemble": false,
  "pickup_floor": 3, "pickup_lift": false, "delivery_floor": 0, "delivery_lift": true,
  "parking_access": "Narrow lane, no truck after 7am", "note": "Call on arrival" }
```
Only the fields sent are changed; `null` clears one.

## 108. No items / photos

`POST /customer/bookings/drafts/:id/photos` (existing, multipart `photos`, up to 8).
Submit needs at least one item, a description, or a photo. With no items the booking gets `needs_review: true`.

## Review and submit (existing endpoints)

`GET /customer/bookings/drafts/:id/review` adds, for household:

```json
{ "ready_to_submit": true, "requires_quote": true, "pricing": null, "pricing_error": "Household moves are quoted after submit.",
  "missing_sections": [], "missing_fields": {}, "missing_documents": [],
  "service_type": "intercity", "needs_review": true, "review_reasons": ["custom_item"], "estimate": { } }
```

`POST /customer/bookings/drafts/:id/submit` adds `"booking_type": "household", "service_type": "intercity", "needs_review": true`. There is no tariff price; it follows the current quote / transporter-selection flow.

## 109. Estimate

`GET /customer/bookings/drafts/:id/estimate` (same object as `estimate` above)

```json
{ "is_estimate": true, "complete": false,
  "weight_kg": { "min": 80, "max": 120 }, "volume_m3": { "min": 2.5, "max": 3.4 },
  "suggested_vehicles": [ { "code": "ace", "name": "Small pickup (Tata Ace)", "payload_kg": 750, "volume_m3": 3.5 } ],
  "items_without_estimate": ["Piano"], "review_reasons": ["custom_item"] }
```
The numbers are illustrative. `weight_kg`, `volume_m3` are `null` and `suggested_vehicles` is empty until Admin enters item values.

`POST /pricing/estimate` with `"booking_type": "household"` or a household `draft_id` no longer asks for weight:
`{ "booking_type": "household", "price_on_request": true, "reason": "Household moves are quoted after submit.", "service_type": null, "estimate": { }, "draft_id": 41 }`

## 110. Intracity / intercity

`service_type` is `intracity` (same zone), `intercity` (different zones) or `null` (a point is outside all zones, or has no coordinates).
`review_reasons`: `no_items`, `custom_item`, `oversized_item`, `fragile_item`, `missing_estimate`, `outside_zones`.
Goods bookings are classified too; they are only flagged `outside_zones` once at least one zone exists.

## 111. Transporter and driver

Added to: `GET /partner/smart/alerts`, `GET /partner/smart/bookings/:id`, `GET /partner/jobs/:id/dispatch`, `GET /driver/assignments`, `GET /driver/assignments/:id` and other driver trip views. Customer: `GET /customer/bookings/:id` has it under `household` (that endpoint's `booking_type` keeps its Domestic / International meaning).

```json
{ "booking_type": "household", "service_type": "intercity", "zone_version": 3, "needs_review": true, "review_reasons": ["custom_item"],
  "items": [ { "id": 7, "catalogue_item_id": 1, "custom_name": null, "name": "Bed", "name_en": "Bed", "name_fr": "Lit", "name_ar": "سرير", "image": null, "quantity": 2, "fragile": false, "oversized": false } ],
  "photos": [ { "id": 12, "name": "room.jpg", "url": "https://<host>/api/v1/files/<token>", "expires_at": "2027-01-05T10:00:00.000Z" } ],
  "description": "Two-room move", "access_details": { "pickup_floor": 3, "pickup_lift": false }, "estimate": { } }
```
Cargo weight is `null` when not given; vehicle capacity is never used in its place.

## 112. Admin

- **Pricing → Household Setup** (`/admin/pricing/household-setup`): catalogue items, estimate values, service zones. Changes need the `tariff` permission.
- **Pricing → Road Pricing Setup**: vehicle class payload and volume (existing).
- **Booking detail → Load Details tab**: items, photos, access details, estimate, service type, review flag.

## 113. Road bookings without a tariff

With customer quotation bidding switched on, `PUT /customer/bookings/drafts/:id/vehicle` `{ "vehicle_class": "heavy" }` no longer returns 422 when the route has no tariff. The weight must still fit the class (light 1.5 t, medium 5 t, heavy 15 t, extra_heavy 30 t).
Review then returns `"pricing": null, "requires_quote": true, "pricing_errors": null, "pricing_error": "Transporters quote the price after you submit."`, and submit works as usual.
With bidding off, and for parcel, express, warehousing and international bookings, the tariff rules are unchanged.

## Setup after deploy

1. Migration `2027_03_30_000149_household_booking.js` (`npm run migrate`; `npm start` also runs it).
2. Enter weight and volume values for the 12 seeded items; add item images.
3. Add the service zones. Until then every household booking is flagged `outside_zones`.

## Vehicle classes (items 128-131)

`GET /vehicles/types` (optional `?country=`) returns each active class: `id`, `code`, `name`, `capacity_tonnes`, `volume_m3`, `image_url`, `sort_order`.
Admin edits them in Road Pricing Setup > Vehicle classes (`image_url` is a full image address).

Choosing a class (road and household drafts, with or without a tariff):

* `PUT /customer/bookings/drafts/{id}/vehicle` with `{ "vehicle_class": "<code>" }`
* Household drafts also accept `vehicle_class` on the items and access requests. The chosen class is kept; the estimate only suggests.

The booking then returns `vehicle_class` (same fields as above) to customer, transporter and admin.

Transporters:

* Only transporters with a verified, available vehicle of that class or larger are alerted. A vehicle counts by its class (`vehicle_class` or type naming the class) or its recorded capacity; with neither recorded it does not count.
* `GET /partner/smart/bookings/{id}` and `.../bid` return `eligible_vehicles`: a list of `{ id, plate, type, capacity }`, or `null` when the customer chose no class. Show only these in the quotation form. A `vehicle_id` outside the list is refused (422).
* Assigning a smaller vehicle later is refused (422 on `vehicle_id`).

When no transporter is eligible, submit returns `code` and `booking_state` = `NO_ELIGIBLE_TRANSPORTERS`, and the booking returns `transporter_search: "NO_ELIGIBLE_TRANSPORTERS"`.
