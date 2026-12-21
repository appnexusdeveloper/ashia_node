# Driver delivery test (booking 76 / TRP-78036): backend status, 2026-12-19

Numbers match `BACKEND_PENDING_DELIVERY.md`. Add these as R42 and following in `BACKEND_OPEN_POINTS.md`.
"Fixed in code" means written but not run; restart the server first.

| # | Point | State | Where |
|---|-------|-------|-------|
| 1 | Repeat `delivery/arrival` | Fixed in code: a repeat is answered 200 "Already arrived." from the saved record before the distance and state checks | `cr` in DriverAppController.js, `idempotent` + `repeatMsg` on the route |
| 2 | Duplicate "Delivery arrival override" rows | Fixed in code: written only after the arrival is accepted (`after` hook). Old duplicates are removed by step 6 of `scripts/cleanup-qa-test-data.js` | `H.arrivedAtDelivery` |
| 3 | POD validation | Fixed in code: `GET /pod` returns `trip_reference`, `delivered_quantity`, `expected_quantity`, `can_submit`, `rules`, `validation.otp_verified`. Submit needs receiver + outcome + (signature or verified code); photos are evidence only (minimum 0); any outcome can be submitted | `podGet` |
| 4 | OTP in a header | No `otp` header found. `debug_otp` appears in the body only in development, local and test environments (never with `RENDER` or production) | `devOtpOn` in MobileAuthController.js |
| 5 | Stale stage after arrival and unloading | Fixed in code: shipment becomes Out for Delivery; booking history gets "Arrived at delivery" and "Unloading recorded". The offer's "Trip stage" has no at-delivery step, so it reads In transit until delivery | `H.arrivedAtDelivery`, `H.unloadingRecorded` |
| 6 | Driver status Assigned, then On Trip | Fixed in code earlier (Assigned on assignment, On Trip from pickup and while a smart-alert trip runs); to confirm in Admin | `accept`, `healDriverStatuses`, `ops.recalc` |
| 7 | Partner trip route returns 409 `DISPATCH_NOT_RELEASED` | Fixed in code; test on a new booking | `advanceTrip` in SmartAlert.js |
| 8 | `dispatch-status` returns `released: true` after approval | Fixed in code; the driver app has no screen for it | `releaseOf` |
| 9 | Live-location fix older than 10 minutes gives `live: false` + `last_known` | Fixed in code; test with a stopped phone | `FleetGeo.liveForBooking` |
| 10 | Exception push to the Transporter app; vehicle-size warning | Fixed in code (test exception now carries a title and body; the warning is returned as `warnings`); the app must show the warning | `TripGeo.testException`, `advanceTrip` |
| 11 | Admin map extras | Built; needs a moving and an offline vehicle to see | `partials/live-map.ejs` |
| 12 | CTR-00001 in XAF used on INR bookings; BKG-75 payout 7,200 XAF | Owner decision. Re-run Select & price on BKG-75, or leave it as legacy | Admin |
| 13 | Cleanup on the server PC | Script ready: `node scripts/cleanup-qa-test-data.js` (dry run), then `--apply` | scripts/ |
| 14 | `Dispatch.js` lost its contract exemption once | Re-applied (line `if (!ct && !smart)`); cause unknown. Check for a deploy or a second process writing the file | Dispatch.js |
