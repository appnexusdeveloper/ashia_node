# ASHIA LOGISTICS — Driver Mobile App: API Endpoint List

Base URL: `/api/v1/driver` (Laravel REST, Flutter client). Auth = Bearer token (Sanctum/JWT) unless marked **Public**.
Common headers: `Accept-Language` (fr|en|ar), `X-Device-Id`, `X-Correlation-Id`, `Idempotency-Key` (all POST events/uploads).
Driver identity and assignment ownership are always resolved server-side (never trust IDs from client).

Source: Driver App spec PDF + UI screens Step 1–17.

---

## 1. Splash, Welcome & Onboarding (Step 1)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 1 | GET | `/app/config` | Get App Config (version, environment, force-update, feature flags) **Public** | Splash |
| 2 | GET | `/app/onboarding-slides` | Get Onboarding / Benefits Slides **Public** | Welcome, Driver App Benefits |
| 3 | GET | `/app/legal/{type}` | Get Terms / Privacy / Location / Safety Policy (type = terms, privacy, location, safety) **Public** | Policy acknowledgement |
| 4 | POST | `/app/legal/acknowledge` | Acknowledge Policies | Policy acknowledgement |

## 2. Language & Country (Step 2)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 5 | GET | `/master/languages` | List Languages (English, Français, العربية) **Public** | Select Language |
| 6 | GET | `/master/countries` | List Operating Countries (search `?q=`) **Public** | Select Country |
| 7 | PUT | `/driver/preferences/language` | Update Preferred Language | Select Language / Settings |
| 8 | PUT | `/driver/preferences/country` | Update Operating Country | Select Country |

## 3. Authentication & Activation (Step 2–3)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 9 | POST | `/auth/login` | Driver Login (phone+password or driver ID+password) **Public** | Driver Login |
| 10 | POST | `/auth/activate/verify-details` | Activation – Verify Driver ID & Phone **Public** | Activate Driver Account (step 1) |
| 11 | POST | `/auth/otp/send` | Send OTP **Public** | Activate / Forgot / Login |
| 12 | POST | `/auth/otp/resend` | Resend OTP (28 s timer, throttled) **Public** | OTP Verification |
| 13 | POST | `/auth/otp/verify` | Verify OTP **Public** | OTP Verification |
| 14 | POST | `/auth/activate/set-credentials` | Activation – Set Password & PIN | Activate (step 2) |
| 15 | POST | `/auth/activate/confirm` | Activation – Confirm Account | Activate Driver Account (step 3) |
| 16 | POST | `/auth/phone/change` | Change Phone Number (before verification; sign-in required) | OTP Verification |
| 17 | POST | `/auth/password/forgot` | Forgot Password – Request OTP **Public** | Forgot Password / PIN |
| 18 | POST | `/auth/pin/forgot` | Forgot Security PIN – Request OTP **Public** | Forgot Password / PIN |
| 19 | POST | `/auth/password/reset` | Reset Password & PIN **Public** | Reset Password & PIN |
| 20 | POST | `/auth/pin/login` | Login with PIN | Quick login |
| 21 | POST | `/auth/biometric/enable` | Enable Biometric Login | Biometric enablement |
| 22 | POST | `/auth/biometric/login` | Biometric Login | Quick login |
| 23 | POST | `/auth/refresh` | Refresh Access Token (rotating refresh) **Public** | Session |
| 24 | POST | `/auth/logout` | Logout | Logout |
| 25 | GET | `/auth/session-status` | Get Session / Account State (expired, locked, revoked, suspended) | Session states |
| 26 | POST | `/devices/register` | Register Device (FCM token, platform) | Trusted device |
| 27 | GET | `/devices` | List Trusted Devices & Active Sessions | Trusted Devices |
| 28 | DELETE | `/devices/{deviceId}` | Revoke Device / Session | Trusted Devices |
| 29 | PUT | `/devices/fcm-token` | Update Push Token | Notifications |

## 4. Identity Verification (Step 3)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 30 | GET | `/verification/status` | Get Identity Verification Status | Identity Verification |
| 31 | POST | `/verification/documents` | Upload Identity Document (National ID / Passport) | Identity Verification |
| 32 | POST | `/verification/selfie` | Upload Live Selfie | Identity Verification |
| 33 | POST | `/verification/submit` | Submit for Verification | Identity Verification |

## 5. Driver Profile (Step 4)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 34 | GET | `/profile` | Get Driver Profile (+ completion %) | Driver Profile |
| 35 | PUT | `/profile/personal` | Update Personal Information | Personal Information |
| 36 | PUT | `/profile/contact` | Update Contact Details | Contact & Emergency |
| 37 | PUT | `/profile/emergency-contact` | Update Emergency Contact | Contact & Emergency |
| 38 | PUT | `/profile/address` | Update Address & Nationality | Address, Nationality & Photo |
| 39 | POST | `/profile/photo` | Upload Profile Photo | Address, Nationality & Photo |
| 40 | POST | `/profile/change-requests` | Submit Profile Change Request (sensitive fields) | Edit request |
| 41 | GET | `/profile/change-requests` | List Profile Change Requests | Edit request |
| 42 | GET | `/master/blood-groups` | List Blood Groups **Public** | Personal Information |
| 43 | GET | `/master/nationalities` | List Nationalities **Public** | Personal Information |
| 44 | GET | `/master/relationships` | List Emergency Relationships **Public** | Contact & Emergency |

## 6. Driving Licence & Compliance (Step 5; PDF Step 3–4)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 45 | GET | `/licence` | Get Driving Licence | Driving Licence Information |
| 46 | PUT | `/licence` | Save Driving Licence Details | Driving Licence Information |
| 47 | GET | `/master/licence-categories` | List Licence Categories (C, CE, D, BE…) **Public** | Licence Category |
| 48 | GET | `/master/vehicle-types` | List Authorized Vehicle Types **Public** | Licence Category |
| 49 | PUT | `/licence/categories` | Save Licence Category & Authorized Vehicle Types | Licence Category |
| 50 | POST | `/licence/documents` | Upload Licence Front/Back | Upload Licence Documents |
| 51 | POST | `/documents` | Upload Driver Document (ID, passport, medical, training, ADR, other) | Documents / Medical |
| 52 | GET | `/documents` | List Driver Documents (wallet) | Document wallet |
| 53 | GET | `/documents/{id}` | View Driver Document | Document viewer |
| 54 | DELETE | `/documents/{id}` | Remove Draft Document | Documents |
| 55 | POST | `/documents/{id}/renew` | Submit Document Renewal | Expiry renewal |
| 56 | GET | `/medical-certificates` | Get Medical Fitness & Other Certificates | Medical Fitness & Certificates |
| 57 | POST | `/medical-certificates` | Upload Medical / Defensive Driving / ADR Certificate | Medical Fitness & Certificates |
| 58 | GET | `/training-records` | List Safety Training & Certifications | Training records |
| 59 | GET | `/permits` | List Country / Route Permits | Permits |
| 60 | GET | `/compliance/status` | Get Compliance Verification Status & Rejection Reasons | Verification Status & Expiry |
| 61 | GET | `/compliance/expiry-alerts` | List Document Expiry Reminders | Verification Status & Expiry |
| 62 | PUT | `/compliance/reminder-preferences` | Set Expiry Reminder Preferences | Set Reminder Preferences |

## 7. Vehicle Assignment & Information (Step 6; PDF Step 7)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 63 | GET | `/vehicle` | Get My Assigned Vehicle (+ trailer) | My Vehicle |
| 64 | GET | `/vehicles/{id}` | Get Vehicle Details (specs, features) | Vehicle Details |
| 65 | GET | `/vehicles/{id}/documents` | List Vehicle Documents (RC, fitness, pollution, HazGoods) | Documents & Insurance |
| 66 | GET | `/vehicles/{id}/insurance` | List Vehicle Insurance | Documents & Insurance |
| 67 | POST | `/vehicles/{id}/documents` | Upload Vehicle Document | Upload Document |
| 68 | GET | `/vehicle/assignment-confirmation` | Get Vehicle Assignment Confirmation | Vehicle Assigned Successfully |
| 69 | POST | `/assignments/{id}/vehicle/confirm` | Confirm Assigned Vehicle & Trailer | Confirm vehicle |
| 70 | POST | `/assignments/{id}/vehicle/mismatch` | Report Vehicle Mismatch / Unavailable | Assignment mismatch |

## 8. Dashboard, Availability & Notifications (Step 7; PDF Step 5)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 71 | GET | `/dashboard` | Get Driver Dashboard (stats, current trip, quick actions, account state) | Home |
| 72 | GET | `/dashboard/briefing` | Get Daily Safety Briefing / Operational Notices | Daily briefing |
| 73 | GET | `/availability` | Get Availability Status | My Availability |
| 74 | PUT | `/availability/status` | Set Online / Offline | My Availability |
| 75 | PUT | `/availability/auto-accept` | Toggle Auto-Accept Trips | My Availability |
| 76 | POST | `/availability/requests` | Request Leave / Rest / Unavailable Period | Leave request |
| 77 | GET | `/availability/requests` | List Availability Requests | Leave request |
| 78 | GET | `/schedule` | Get Today's Trip Schedule (`?date=`, `?status=`) | Today's Trip Schedule |
| 79 | GET | `/duty-summary` | Get Today's Duty Summary | Duty summary |
| 80 | GET | `/notifications` | List Notifications & Alerts (`?type=all/trips/payments/system`) | Notifications & Alerts |
| 81 | GET | `/notifications/unread-count` | Get Unread Notification Count | Bell badge |
| 82 | POST | `/notifications/{id}/read` | Mark Notification Read | Notifications |
| 83 | POST | `/notifications/read-all` | Mark All Notifications Read | Notifications |
| 84 | GET | `/notifications/preferences` | Get Notification Preferences | Notifications & Preferences |
| 85 | PUT | `/notifications/preferences` | Update Notification Preferences (types + push/email/SMS) | Notifications & Preferences |

## 9. Trip Assignment & Job Management (Step 8; PDF Step 6, 8)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 86 | GET | `/assignments` | List Trips (`?status=upcoming/active/completed/cancelled/reassigned`, paginated) | My Trips |
| 87 | GET | `/assignments/new` | Get New Trip Assignment Alert | Home – New Trip |
| 88 | GET | `/assignments/{id}` | Get Trip Details | Trip Details |
| 89 | GET | `/assignments/{id}/cargo` | Get Cargo Details & Reference Photos | Trip Details |
| 90 | GET | `/assignments/{id}/locations` | Get Pickup & Delivery Locations (with site contacts) | Pickup & Delivery Locations |
| 91 | GET | `/assignments/{id}/route` | Get Route, Stop Sequence, ETA, Checkpoints | Route / Stops |
| 92 | GET | `/assignments/{id}/instructions` | Get Trip Instructions & Special Requirements | Trip Instructions |
| 93 | GET | `/assignments/{id}/documents` | List Job Documents (waybill, invoice, packing list) | Required Documents |
| 94 | GET | `/assignments/{id}/documents/{docId}/download` | Secure Download Job Document (signed URL) | Document viewer |
| 95 | POST | `/assignments/{id}/accept` | Accept Trip | Accept / Reject Trip |
| 96 | POST | `/assignments/{id}/reject` | Reject Trip (reason required) | Accept / Reject Trip |
| 97 | GET | `/master/rejection-reasons` | List Trip Rejection Reasons **Public** | Accept / Reject Trip |
| 98 | POST | `/assignments/{id}/acknowledge` | Acknowledge Assignment / Briefing | Trip briefing |
| 99 | POST | `/assignments/{id}/acknowledge-instructions` | Acknowledge Cargo, Route & Safety Instructions | Acknowledgements |
| 100 | GET | `/assignments/{id}/readiness` | Get Readiness Validation & Blockers | Readiness |
| 101 | POST | `/assignments/{id}/readiness-acknowledgement` | Submit Readiness Acknowledgement | Readiness |
| 102 | GET | `/assignments/{id}/dispatch-status` | Get Dispatch Authorisation / Trip Released State | Trip released |
| 103 | GET | `/assignments/{id}/crew` | Get Driver / Co-driver Roster | Roster confirm |
| 104 | POST | `/assignments/{id}/crew/confirm` | Confirm Driver & Co-driver Roster | Roster confirm |
| 105 | POST | `/assignments/{id}/issues` | Report Assignment Issue (unsafe instruction, resource unavailable) | Assignment mismatch |
| 106 | GET | `/assignments/{id}/timeline` | Get Trip Timeline & Event History | Trip timeline |

## 10. Pre-Trip Inspection (Step 9; PDF Step 7)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 107 | GET | `/assignments/{id}/inspection-template` | Get Pre-Trip Inspection Template | Pre-Trip Vehicle Inspection |
| 108 | POST | `/assignments/{id}/inspections` | Start / Save Inspection Draft | Safety Checklist |
| 109 | PUT | `/inspections/{inspId}/checklist` | Save Checklist Results (pass/fail/NA, comment, photo) | Vehicle Safety Checklist |
| 110 | PUT | `/inspections/{inspId}/fuel-odometer` | Save Fuel Level, Odometer, Fuel Added | Fuel Level & Odometer |
| 111 | POST | `/inspections/{inspId}/fuel-receipt` | Upload Fuel Receipt | Fuel Level & Odometer |
| 112 | POST | `/inspections/{inspId}/photos` | Upload Vehicle Damage / Angle Photos | Vehicle Damage & Photos |
| 113 | POST | `/inspections/{inspId}/defects` | Report Defect (severity, photo, comment) | Defect capture |
| 114 | POST | `/inspections/{inspId}/submit` | Submit Inspection with Declaration | Inspection summary |
| 115 | GET | `/inspections/{inspId}` | Get Inspection Status (Completed / Under Review / Approved) | Inspection Submitted |
| 116 | GET | `/inspections` | List Inspection History | Inspections |

## 11. Pickup, Loading & Cargo Verification (Step 10; PDF Step 9)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 117 | GET | `/assignments/{id}/pickup` | Get Pickup Details, Route to Pickup & Site Instructions | Navigate to Pickup |
| 118 | POST | `/assignments/{id}/navigation/start` | Log Start Navigation to Pickup | Navigate to Pickup |
| 119 | POST | `/assignments/{id}/arrival` | Confirm Pickup Arrival (GPS advisory) | Pickup Arrival Confirmation |
| 120 | POST | `/assignments/{id}/arrival/photos` | Upload Arrival Photos | Pickup Arrival Confirmation |
| 121 | POST | `/assignments/{id}/loading/start` | Start Loading | Loading checklist |
| 122 | GET | `/assignments/{id}/loading/checklist` | Get Loading Checklist | Loading checklist |
| 123 | POST | `/assignments/{id}/loading/cargo-verification` | Submit Cargo Verification & Package Count | Cargo Verification |
| 124 | POST | `/assignments/{id}/loading/barcode-scan` | Scan / Verify Package Barcode | Scan Barcode |
| 125 | POST | `/assignments/{id}/loading/seal` | Record Seal / Container / Lock Numbers | Seal details |
| 126 | POST | `/assignments/{id}/loading/photos` | Upload Loading Photos | Loading Photos & Documents |
| 127 | POST | `/assignments/{id}/loading/documents` | Upload Loading Documents (packing list, waybill, certificate) | Loading Photos & Documents |
| 128 | POST | `/assignments/{id}/loading/discrepancy` | Report Cargo Discrepancy (exception) | Pickup discrepancy |
| 129 | POST | `/assignments/{id}/loading/complete` | Confirm Loading Complete | Loading Confirmation |
| 130 | POST | `/assignments/{id}/departure-request` | Submit for Departure Authorization | Departure Authorization |
| 131 | GET | `/assignments/{id}/departure-request` | Get Departure Authorization Status | Departure Authorization |

## 12. Navigation & Live Tracking (Step 11; PDF Step 10)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 132 | GET | `/assignments/{id}/active-trip` | Get Active Trip Control Data | Active Trip |
| 133 | POST | `/assignments/{id}/start-journey` | Start Journey (Trip Started) | Start journey confirmation |
| 134 | POST | `/assignments/{id}/events` | Submit Trip Event (idempotent; event_type, occurred_at, lat/lng, evidence) | Update Trip Status |
| 135 | POST | `/assignments/{id}/events/batch` | Sync Queued Offline Events | Offline sync |
| 136 | POST | `/assignments/{id}/locations` | Send Location Ping (accuracy, device time) | Live Route & GPS Tracking |
| 137 | POST | `/assignments/{id}/locations/batch` | Send Buffered Location Pings | Offline sync |
| 138 | GET | `/assignments/{id}/progress` | Get Journey Progress (%, distance covered/remaining, ETA, route status) | Journey Progress |
| 139 | POST | `/assignments/{id}/eta-update` | Update ETA with Delay Reason | ETA update |
| 140 | POST | `/assignments/{id}/route-deviation` | Request Route Deviation | Route deviation |
| 141 | GET | `/assignments/{id}/route-deviation/{reqId}` | Get Route Deviation Approval Status | Route deviation |
| 142 | GET | `/assignments/{id}/stops` | List Planned & Trip Stops (rest / fuel / break) | Rest, Fuel & Break |
| 143 | POST | `/assignments/{id}/stops` | Record Stop (rest, fuel, break, planned stop) | Record a Stop |
| 144 | PUT | `/assignments/{id}/stops/{stopId}/end` | End Stop / Resume | Record a Stop |
| 145 | POST | `/assignments/{id}/location-sharing` | Start / Stop Share Live Location | Share Live Location |
| 146 | GET | `/assignments/{id}/location-sharing` | Get Tracking & Permission Status | Location sharing status |
| 147 | POST | `/tracking/consent` | Record Location Tracking Consent | Permission explanation |
| 148 | POST | `/assignments/{id}/navigation/open` | Log External Map Handoff | Open in map app |

## 13. Checkpoints, Border & Customs (Step 12; PDF Step 10, 6.7)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 149 | GET | `/assignments/{id}/checkpoints` | List Checkpoints | Checkpoint Arrival |
| 150 | POST | `/assignments/{id}/checkpoints/{cpId}/arrival` | Confirm Checkpoint Arrival | Checkpoint Arrival |
| 151 | POST | `/assignments/{id}/checkpoints/{cpId}/departure` | Confirm Checkpoint Departure | Checkpoint |
| 152 | GET | `/assignments/{id}/border` | Get Border Crossing Info & Requirements | Border Crossing Information |
| 153 | POST | `/assignments/{id}/border/arrival` | Record Border Arrival / Queue Start-End | Border Crossing |
| 154 | POST | `/assignments/{id}/border/documents` | Upload Customs / Border Documents | Customs Document Upload |
| 155 | GET | `/assignments/{id}/border/documents` | List Uploaded Customs Documents | Customs Document Upload |
| 156 | GET | `/assignments/{id}/border/clearance-status` | Get Customs Clearance Status | Customs Clearance Status |
| 157 | POST | `/assignments/{id}/border/exception` | Report Border Exception (missing papers, hold, inspection, closure) | Border exception |
| 158 | POST | `/assignments/{id}/border/exit` | Confirm Border Exit & Resume Journey | Border Exit & Journey Resume |

## 14. Trip Expenses & Incidents (Step 13; PDF Step 11, 13)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 159 | GET | `/assignments/{id}/expenses` | Get Trip Expense Dashboard / Summary | Trip Expenses |
| 160 | POST | `/assignments/{id}/expenses` | Add Trip Expense (fuel, toll, parking, meals, repair, other) | Add Trip Expense |
| 161 | PUT | `/expenses/{expenseId}` | Update Expense | Add Trip Expense |
| 162 | DELETE | `/expenses/{expenseId}` | Delete Draft Expense | Trip Expenses |
| 163 | POST | `/expenses/{expenseId}/receipts` | Upload Expense Receipt | Upload Expense Receipt |
| 164 | GET | `/master/expense-types` | List Expense Types & Fuel Types **Public** | Add Trip Expense |
| 165 | GET | `/safety/centre` | Get Safety Centre (emergency numbers, make-safe-first guidance) | Safety centre |
| 166 | POST | `/assignments/{id}/incidents` | Report Incident (breakdown, accident, emergency, cargo, security, illness, weather…) | Report an Incident |
| 167 | POST | `/incidents/{incId}/evidence` | Upload Incident Photos / Videos | Incident Evidence |
| 168 | POST | `/incidents/{incId}/support-request` | Request Roadside Support (mechanic, towing, replacement, medical) | Incident Evidence & Support |
| 169 | GET | `/incidents/{incId}` | Get Incident Status & Response Timeline | Incident submitted |
| 170 | GET | `/incidents` | List My Incidents | Incidents |
| 171 | POST | `/incidents/drafts/sync` | Sync Offline Incident Draft | Offline incident |
| 172 | POST | `/emergency/sos` | Trigger Emergency SOS (notify ops, safety, contacts) | Emergency (SOS) |
| 173 | GET | `/emergency/contacts` | Get Emergency & Support Contacts | Support & Emergency |
| 174 | GET | `/master/incident-categories` | List Incident Categories & Severities **Public** | Report an Incident |

## 15. Delivery & Proof of Delivery (Step 14; PDF Step 12)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 175 | GET | `/assignments/{id}/delivery` | Get Delivery Details & Route to Delivery | Navigate to Delivery |
| 176 | POST | `/assignments/{id}/delivery/arrival` | Confirm Delivery Arrival (GPS + photo) | Delivery Arrival Confirmation |
| 177 | POST | `/assignments/{id}/delivery/arrival-photos` | Upload Delivery Arrival Photo | Delivery Arrival Confirmation |
| 178 | POST | `/assignments/{id}/delivery/receiver` | Record / Verify Receiver (name, company) | Receiver verification |
| 179 | POST | `/assignments/{id}/delivery/otp/send` | Send Delivery OTP to Receiver | Delivery OTP |
| 180 | POST | `/assignments/{id}/delivery/otp/verify` | Verify Delivery OTP | Delivery OTP |
| 181 | POST | `/assignments/{id}/delivery/unloading` | Submit Unloading & Quantity Verification (start/end, delivered qty, condition, remarks) | Cargo Unloading |
| 182 | POST | `/assignments/{id}/delivery/returnables` | Record Equipment / Returnable Assets Return | Unloading checklist |
| 183 | POST | `/assignments/{id}/delivery/signature` | Upload Receiver Signature | Receiver Signature |
| 184 | POST | `/assignments/{id}/delivery/photos` | Upload Delivery Photos / Documents | Delivery Photos |
| 185 | POST | `/assignments/{id}/delivery/outcome` | Submit Delivery Outcome (full / partial / refused / damaged / failed + reason) | Delivery outcome |
| 186 | POST | `/assignments/{id}/pod` | Submit Proof of Delivery (immutable) | POD Submission |
| 187 | GET | `/assignments/{id}/pod` | Get POD Summary & Validation State | POD / Delivered Cargo |
| 188 | GET | `/assignments/{id}/pod/pdf` | Download POD (PDF, signed URL) | View POD (PDF) |
| 189 | POST | `/assignments/{id}/pod/additional-evidence` | Submit Additional Evidence (when requested / rejected) | POD rejected |

## 16. Trip Completion, Close-out & Performance (Step 15; PDF Step 13, 16)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 190 | POST | `/assignments/{id}/post-trip-inspection` | Submit Post-Trip Inspection | Post-trip inspection |
| 191 | POST | `/assignments/{id}/return-condition` | Submit Vehicle Return (odometer, fuel, defects, keys/docs/seals/equipment) | Vehicle return |
| 192 | POST | `/assignments/{id}/maintenance-report` | Report Vehicle Defect / Maintenance Need | Maintenance report |
| 193 | GET | `/assignments/{id}/completion-summary` | Get Trip Completion Summary | Trip Completion Summary |
| 194 | POST | `/assignments/{id}/close-out` | Submit Close-out Declaration (Complete Trip) | Complete Trip |
| 195 | GET | `/assignments/{id}/close-out-status` | Get Dispatcher Review / Trip Closed Status | Trip closed status |
| 196 | GET | `/assignments/{id}/delivered-cargo` | Get Delivered Cargo & POD Confirmation | Delivered Cargo & POD |
| 197 | GET | `/assignments/{id}/rating` | Get Trip Rating, Feedback & Metrics | Driver Rating & Feedback |
| 198 | GET | `/performance` | Get Driver Performance Summary | Performance |
| 199 | GET | `/performance/details` | Get Performance Details (metric definitions) | View Performance Details |
| 200 | GET | `/trips/history` | Get Trip History / Completed Jobs (`?tab=completed/ongoing/all`, paginated) | Trip History & Completed Jobs |

## 17. Earnings, Allowances & Payments (Step 7, 16)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 201 | GET | `/earnings/summary` | Get Earnings Summary (period, trip earnings, allowances, reimbursements, pending, settled) | Driver Earnings Dashboard |
| 202 | GET | `/earnings/trips` | List Trip-wise Earnings & Allowances | Trip-wise Allowances & Payments |
| 203 | GET | `/earnings/trips/{assignmentId}` | Get Trip Payment Breakdown | Trip-wise Earnings |
| 204 | GET | `/allowances` | List Allowances & Per Diem | Allowances & Per Diem |
| 205 | GET | `/payments/pending` | List Pending Payments | Pending Payments |
| 206 | GET | `/payments/history` | Get Payment History & Settlement Status (`?type=all/earnings/advance/reimbursement`) | Payment History |
| 207 | GET | `/payments/{id}` | Get Payment / Settlement Detail | Payment History |
| 208 | POST | `/advances` | Request Advance Payment | Advance Payment |
| 209 | GET | `/advances` | List Advance Requests | Advance Payment |
| 210 | POST | `/reimbursements` | Request Expense Reimbursement | Reimburse Expense |
| 211 | GET | `/reimbursements` | List Reimbursement Requests | Expense Reimbursements |
| 212 | POST | `/settlements/request` | Request Settlement | Settlement Request |
| 213 | GET | `/settlements` | List Settlement Requests | Settlement Request |

## 18. Messages & Communication (PDF Step 14)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 214 | GET | `/conversations` | List Conversations (trip chat, operations, support) | Messages |
| 215 | GET | `/conversations/{id}/messages` | List Messages (paginated) | Dispatcher chat |
| 216 | POST | `/conversations/{id}/messages` | Send Message | Dispatcher chat |
| 217 | POST | `/conversations/{id}/attachments` | Attach Photo / Document to Message | Attach to message |
| 218 | POST | `/conversations/{id}/read` | Mark Conversation Read | Messages |
| 219 | GET | `/announcements` | List Announcements & Safety Bulletins | Announcements |
| 220 | GET | `/announcements/{id}` | Get Announcement | Announcements |

## 19. Support, Help & Tickets (Step 17; PDF Step 14)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 221 | GET | `/support/contacts` | Get Support & Emergency Contacts (Ops Control Room, Technical, Fleet, Medical, WhatsApp) | Driver Support & Emergency |
| 222 | GET | `/support/tickets` | List Support Tickets (`?status=open/closed`) | Support Tickets & Complaints |
| 223 | POST | `/support/tickets` | Raise New Ticket (job ID, category, urgency, description, attachments) | Raise New Ticket |
| 224 | GET | `/support/tickets/{id}` | Get Ticket Detail & Conversation | Support conversation |
| 225 | POST | `/support/tickets/{id}/replies` | Reply to Ticket | Support conversation |
| 226 | POST | `/support/tickets/{id}/attachments` | Attach File to Ticket | Support conversation |
| 227 | GET | `/master/ticket-categories` | List Ticket Categories **Public** | Raise New Ticket |
| 228 | GET | `/help/articles` | Search Help / FAQs / User Guides | Help Centre |
| 229 | GET | `/help/faqs` | List FAQs | FAQs |
| 230 | GET | `/help/videos` | List Video Tutorials | Video Tutorials |
| 231 | GET | `/help/about` | About ASHIA Logistics | About |

## 20. Settings, Security & Account (Step 17; PDF Step 15)
| # | Method | Endpoint | Name | Screen |
|---|--------|----------|------|--------|
| 232 | GET | `/settings` | Get App Settings (language, theme, map, date, accessibility) | App Preferences |
| 233 | PUT | `/settings` | Update App Settings | App Preferences |
| 234 | GET | `/settings/permissions` | Get App Permission Status Log (location, camera, files, notifications) | App permissions |
| 235 | POST | `/settings/permissions` | Report Permission State Change | App permissions |
| 236 | GET | `/settings/privacy` | Get Privacy & Location Tracking Explanation | Privacy controls |
| 237 | PUT | `/security/password` | Change Password | Security |
| 238 | PUT | `/security/pin` | Change Security PIN | Security |
| 239 | PUT | `/security/biometric` | Enable / Disable Biometric | Security |
| 240 | PUT | `/security/2fa` | Enable / Disable 2FA | Security |
| 241 | GET | `/sessions` | List Active Sessions | Trusted devices & sessions |
| 242 | DELETE | `/sessions/{id}` | Terminate Session | Trusted devices & sessions |
| 243 | GET | `/app/version` | Get App Version & Update Check (Version 1.0.0, Build 100) | App Information |
| 244 | GET | `/sync/status` | Get Sync Status (last sync, queued count) | Diagnostics |
| 245 | POST | `/sync/retry` | Manual Sync Retry | Diagnostics |
| 246 | POST | `/diagnostics/logs` | Upload Diagnostics Log | Diagnostics |
| 247 | POST | `/account/deactivation-request` | Request Account Deactivation | Logout & deactivation |

---

**Total: 247 endpoints.** All `{id}` assignment/incident/inspection/ticket IDs are validated server-side against the authenticated driver (no IDOR / cross-partner access). Trip status is advanced only by the server state machine (`Assigned → Acknowledged → Readiness Pending → Ready for Dispatch → En Route to Pickup → At Pickup → Loading → Pickup Completed → In Transit → At Checkpoint/Border → At Delivery → Delivered/POD Pending → Completed`; plus `Exception/On Hold`, `Cancelled/Reassigned`); the app only submits permitted events.

Standard response envelope: `{ "success": bool, "message": str, "data": {}, "errors": {}, "meta": {pagination} }`.
