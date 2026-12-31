# Only the driver moves a trip (30 December 2026)

## Transporter app: action needed
These now answer **403, code `DRIVER_ONLY`** for jobs linked to a booking. Remove or hide the buttons.
- `POST /partner/smart/bookings/{id}/trip` with any status other than `VEHICLE_ASSIGNED` or `DRIVER_ASSIGNED`
- `POST /partner/jobs/{id}/start-trip`, `/arrive-pickup`, `/pickup`, `/arrive-delivery`, `/pod`, `/deliver`

Vehicle and driver assignment are unchanged.

## Driver app
No request changes. Accept, arrival, pick-up, in transit, delivery and proof of delivery update the booking stage for the customer app, transporter app and admin.

## Customer and transporter apps
A new notification, "Driver accepted", is sent when the driver accepts the trip.
