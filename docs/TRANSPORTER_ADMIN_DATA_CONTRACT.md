# Transporter app and Admin data contract

The Transporter app persists onboarding sections and app-only records in `partner_records`; Admin must read the same source. `data` is a JSON object. Section updates are partial patches, so Admin merges records by ascending `id` (last value for each field wins). Master entity and operational status fields remain on `transporters`, `vehicles`, and `drivers`.

| App record | Scope / reference | Admin projection |
| --- | --- | --- |
| `profile_type`, `profile_company`, `profile_address`, `profile_services`, `profile_coverage` | no scope | Transporter identity, business profile, contact/address, operations |
| `payout_account` | no scope | Wallet/profile payout summary; account or phone is masked except the final four digits |
| `driver_info` | `driver` / driver ID | Driver directory and profile fields, including `licence_expiry` |
| `driver_vehicle` | `driver` / driver ID | Current assignment; latest record wins, including a latest `null` vehicle ID to release. App and Admin assignment actions write this record and keep `drivers.vehicle_id` synchronized |
| `document` / `kyc_submission` | no scope | KYC document metadata and review status; these do not imply approval until the submission status is approved |
| `vehicle_document` | `vehicle` / vehicle ID | Verification evidence only when the record is approved |

Onboarding, account, and KYC statuses are independent and must be labelled separately. A vehicle can be reported as `Verified` only when its persisted verification state is `Verified`, at least one current document has a recorded verification decision, and the vehicle verification audit event exists. Missing evidence or audit history never promotes a vehicle.

No backfill is required: app records stay intact and Admin reads them through this contract. Legacy profile values remain fallbacks only where the app has no value; no migration overwrites either source.
