# ASHIA LOGISTICS — Transporter / Fleet Partner App — API Endpoints

Base URL: `/api/v1` · Auth: Bearer JWT (except public endpoints) · JSON · paginated lists (`?page=&per_page=`) · critical POSTs take an `Idempotency-Key` header.
Items marked (PDF) are named in the spec; the rest are derived from the screens.

---

## Step 1 — Splash, Welcome & Onboarding
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 1 | App config (version, force-update, feature flags) | GET | `/app/config` |
| 2 | Onboarding slides (Why Partner with ASHIA) | GET | `/app/onboarding-slides` |
| 3 | Supported languages | GET | `/app/languages` |
| 4 | Translations bundle (fr / en / ar) | GET | `/app/translations/{locale}` |

## Step 2 — Language, Country & Authentication
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 5 | List countries | GET | `/master/countries` |
| 6 | List operating regions of a country | GET | `/master/countries/{id}/regions` |
| 7 | Register transporter (Create Account) (PDF) | POST | `/auth/register` |
| 8 | Login (email or phone + password) (PDF) | POST | `/auth/login` |
| 9 | Social login – Google | POST | `/auth/social/google` |
| 10 | Social login – Apple | POST | `/auth/social/apple` |
| 11 | Refresh token (PDF) | POST | `/auth/refresh` |
| 12 | Logout (PDF) | POST | `/auth/logout` |
| 13 | Get terms, privacy & code of conduct | GET | `/legal/{type}` |
| 14 | Accept terms & code of conduct | POST | `/auth/accept-terms` |

## Step 3 — Account Security (OTP, Email, Password)
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 15 | Send mobile OTP | POST | `/auth/otp/send` |
| 16 | Verify mobile OTP (PDF) | POST | `/auth/otp/verify` |
| 17 | Resend mobile OTP | POST | `/auth/otp/resend` |
| 18 | Change mobile number | PUT | `/auth/mobile` |
| 19 | Send email verification link | POST | `/auth/email/send-verification` |
| 20 | Verify email (link token) | POST | `/auth/email/verify` |
| 21 | Resend verification email | POST | `/auth/email/resend` |
| 22 | Forgot password (email/mobile) | POST | `/auth/forgot-password` |
| 23 | Reset password | POST | `/auth/reset-password` |
| 24 | Change password | PUT | `/auth/password` |

## Step 4 — Transporter Company Profile (Registration)
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 25 | List transporter types | GET | `/master/partner-types` |
| 26 | Select transporter type | PUT | `/partner/onboarding/type` |
| 27 | Save company information | PUT | `/partner/onboarding/company` |
| 28 | List business types | GET | `/master/business-types` |
| 29 | Save business address & contact | PUT | `/partner/onboarding/address` |
| 30 | List cities by country | GET | `/master/countries/{id}/cities` |
| 31 | List transport service types | GET | `/master/service-types` |
| 32 | Save services & operating coverage | PUT | `/partner/onboarding/services` |
| 33 | Get onboarding progress (save & resume) | GET | `/partner/onboarding/progress` |
| 34 | Submit registration for review | POST | `/partner/onboarding/submit` |
| 35 | Get partner profile (PDF) | GET | `/partner/profile` |
| 36 | Update partner profile (PDF) | PUT | `/partner/profile` |
| 37 | List branches (PDF) | GET | `/partner/branches` |
| 38 | Add branch (PDF) | POST | `/partner/branches` |
| 39 | Update branch | PUT | `/partner/branches/{id}` |
| 40 | Delete branch | DELETE | `/partner/branches/{id}` |
| 41 | Save routes, corridors & preferred zones | PUT | `/partner/coverage/routes` |
| 42 | Get routes, corridors & preferred zones | GET | `/partner/coverage/routes` |

## Step 5 — Business Registration & KYC
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 43 | Get compliance checklist with expiry dates (PDF) | GET | `/partner/compliance` |
| 44 | List required document types | GET | `/master/document-types` |
| 45 | Get signed media upload URL | POST | `/media/uploads` |
| 46 | Confirm media upload | POST | `/media/uploads/{id}/complete` |
| 47 | Upload partner document (PDF) | POST | `/partner/documents` |
| 48 | List partner documents | GET | `/partner/documents` |
| 49 | Get / download partner document | GET | `/partner/documents/{id}` |
| 50 | Replace / resubmit partner document (PDF) | PUT | `/partner/documents/{id}` |
| 51 | Delete draft document | DELETE | `/partner/documents/{id}` |
| 52 | Save authorised representative KYC | PUT | `/partner/kyc/representative` |
| 53 | Submit KYC for verification | POST | `/partner/kyc/submit` |
| 54 | Get verification / review status (PDF) | GET | `/partner/review-status` |
| 55 | Get review notes & rejected documents | GET | `/partner/review-notes` |
| 56 | Resubmit documents | POST | `/partner/kyc/resubmit` |

## Step 6 — Bank Account & Payment Setup
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 57 | List supported banks | GET | `/master/banks` |
| 58 | List mobile money providers | GET | `/master/mobile-money-providers` |
| 59 | List currencies | GET | `/master/currencies` |
| 60 | Add bank account | POST | `/partner/payout-accounts/bank` |
| 61 | Add mobile money account | POST | `/partner/payout-accounts/mobile-money` |
| 62 | List payout accounts (masked) | GET | `/partner/payout-accounts` |
| 63 | Update payout account | PUT | `/partner/payout-accounts/{id}` |
| 64 | Delete payout account | DELETE | `/partner/payout-accounts/{id}` |
| 65 | Get payout account verification status | GET | `/partner/payout-accounts/{id}/verification` |
| 66 | Get payment & settlement preferences | GET | `/partner/payment-preferences` |
| 67 | Save payment & settlement preferences | PUT | `/partner/payment-preferences` |

## Step 7 — Transporter Dashboard
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 68 | Dashboard summary (profile, KPIs, rating, quick stats) | GET | `/partner/dashboard` |
| 69 | Dashboard – readiness & compliance | GET | `/partner/dashboard/readiness` |
| 70 | Dashboard – new load opportunities / banners | GET | `/partner/dashboard/opportunities` |
| 71 | Dashboard – active jobs & upcoming milestones | GET | `/partner/dashboard/active-jobs` |
| 72 | Dashboard – fleet availability snapshot | GET | `/partner/dashboard/fleet` |
| 73 | Dashboard – driver readiness & expiring docs | GET | `/partner/dashboard/drivers` |
| 74 | Earnings & performance summary | GET | `/partner/earnings/summary` |
| 75 | Earnings trend (last N months) | GET | `/partner/earnings/trend` |
| 76 | Performance scorecard (PDF) | GET | `/partner/performance` |
| 77 | My Jobs list (Active / Pending / Completed tabs) | GET | `/partner/jobs` |
| 78 | Alerts centre (action required filter) | GET | `/partner/alerts` |
| 79 | Notifications list (PDF) | GET | `/partner/notifications` |
| 80 | Mark notification read | PUT | `/partner/notifications/{id}/read` |
| 81 | Mark all notifications read | PUT | `/partner/notifications/read-all` |
| 82 | Register push device token | POST | `/partner/devices` |
| 83 | Unregister push device token | DELETE | `/partner/devices/{id}` |

## Step 8 — Fleet & Vehicle Management
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 84 | Fleet overview counts | GET | `/partner/fleet/summary` |
| 85 | List vehicles with search & filters (PDF) | GET | `/partner/vehicles` |
| 86 | Add vehicle (PDF) | POST | `/partner/vehicles` |
| 87 | Get vehicle detail & compliance (PDF) | GET | `/partner/vehicles/{id}` |
| 88 | Update vehicle (PDF) | PUT | `/partner/vehicles/{id}` |
| 89 | Deactivate vehicle | DELETE | `/partner/vehicles/{id}` |
| 90 | List vehicle types / body types / fuel types | GET | `/master/vehicle-types` |
| 91 | Upload vehicle photos | POST | `/partner/vehicles/{id}/photos` |
| 92 | Upload vehicle document (registration, insurance, roadworthiness, road tax) | POST | `/partner/vehicles/{id}/documents` |
| 93 | List vehicle documents | GET | `/partner/vehicles/{id}/documents` |
| 94 | Delete vehicle document | DELETE | `/partner/vehicles/{id}/documents/{docId}` |
| 95 | Update vehicle status (Active / In Service / Inactive) | PUT | `/partner/vehicles/{id}/status` |
| 96 | Set vehicle availability (PDF) | POST | `/partner/vehicles/{id}/availability` |
| 97 | Get vehicle availability calendar | GET | `/partner/vehicles/{id}/availability` |
| 98 | List maintenance records | GET | `/partner/vehicles/{id}/maintenance` |
| 99 | Add maintenance / service record | POST | `/partner/vehicles/{id}/maintenance` |
| 100 | Vehicle assignment & job history | GET | `/partner/vehicles/{id}/history` |
| 101 | List trailers / equipment | GET | `/partner/trailers` |
| 102 | Add trailer / equipment | POST | `/partner/trailers` |
| 103 | Update trailer / equipment | PUT | `/partner/trailers/{id}` |

## Step 9 — Driver Management
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 104 | Driver summary counts | GET | `/partner/drivers/summary` |
| 105 | List drivers with search & filters (PDF) | GET | `/partner/drivers` |
| 106 | Add driver (PDF) | POST | `/partner/drivers` |
| 107 | Get driver detail | GET | `/partner/drivers/{id}` |
| 108 | Update driver (PDF) | PUT | `/partner/drivers/{id}` |
| 109 | Deactivate driver | DELETE | `/partner/drivers/{id}` |
| 110 | Upload driver document – licence, ID/passport, medical, photo (PDF) | POST | `/partner/drivers/{id}/documents` |
| 111 | List driver documents | GET | `/partner/drivers/{id}/documents` |
| 112 | Delete driver document | DELETE | `/partner/drivers/{id}/documents/{docId}` |
| 113 | Assign vehicle to driver | PUT | `/partner/drivers/{id}/vehicle` |
| 114 | Update driver status (Available / On Trip / Off Duty) | PUT | `/partner/drivers/{id}/status` |
| 115 | Set driver availability & schedule | PUT | `/partner/drivers/{id}/availability` |
| 116 | Get driver availability / leave calendar | GET | `/partner/drivers/{id}/availability` |
| 117 | Driver performance & incident history | GET | `/partner/drivers/{id}/performance` |
| 118 | Driver job history | GET | `/partner/drivers/{id}/jobs` |
| 119 | Invite / activate driver access | POST | `/partner/drivers/{id}/invite` |
| 120 | Revoke driver access | DELETE | `/partner/drivers/{id}/access` |

## Step 10 — Load Marketplace
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 121 | Marketplace summary (available / applied / in progress / completed) | GET | `/partner/opportunities/summary` |
| 122 | List loads (search, filter, sort; map/list) (PDF) | GET | `/partner/opportunities` |
| 123 | Domestic loads | GET | `/partner/opportunities?scope=domestic` |
| 124 | International loads | GET | `/partner/opportunities?scope=international` |
| 125 | Recommended loads (match %) | GET | `/partner/opportunities/recommended` |
| 126 | Load map markers | GET | `/partner/opportunities/map` |
| 127 | Save search | POST | `/partner/saved-searches` |
| 128 | List saved searches | GET | `/partner/saved-searches` |
| 129 | Delete saved search | DELETE | `/partner/saved-searches/{id}` |
| 130 | Get load preferences | GET | `/partner/load-preferences` |
| 131 | Save load preferences | PUT | `/partner/load-preferences` |
| 132 | List cargo types / load types | GET | `/master/cargo-types` |

## Step 11 — Load Details & Bidding
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 133 | Load / opportunity detail (PDF) | GET | `/partner/opportunities/{id}` |
| 134 | Cargo & vehicle requirements | GET | `/partner/opportunities/{id}/requirements` |
| 135 | Route, checkpoints & border crossings | GET | `/partner/opportunities/{id}/route` |
| 136 | Job documents & instructions preview | GET | `/partner/opportunities/{id}/documents` |
| 137 | Save load to watchlist (PDF) | POST | `/partner/opportunities/{id}/watch` |
| 138 | Remove load from watchlist | DELETE | `/partner/opportunities/{id}/watch` |
| 139 | List watchlist / saved loads | GET | `/partner/watchlist` |
| 140 | Eligible vehicles for a load | GET | `/partner/opportunities/{id}/eligible-vehicles` |
| 141 | Submit quotation / bid (PDF) | POST | `/partner/opportunities/{id}/quotes` |
| 142 | Accept fixed-rate load | POST | `/partner/opportunities/{id}/accept` |
| 143 | No-bid / decline with reason | POST | `/partner/opportunities/{id}/decline` |
| 144 | Request clarification | POST | `/partner/opportunities/{id}/clarifications` |
| 145 | List my quotes / bids (PDF) | GET | `/partner/quotes` |
| 146 | Get bid status & detail | GET | `/partner/quotes/{id}` |
| 147 | Update / revise bid (PDF) | PUT | `/partner/quotes/{id}/revision` |
| 148 | Withdraw bid (PDF) | POST | `/partner/quotes/{id}/withdraw` |
| 149 | List negotiation messages | GET | `/partner/quotes/{id}/messages` |
| 150 | Send negotiation message | POST | `/partner/quotes/{id}/messages` |
| 151 | Accept counter-offer | POST | `/partner/quotes/{id}/accept-offer` |
| 152 | Bid result (awarded / unsuccessful / expired) | GET | `/partner/quotes/{id}/result` |

## Step 12 — Awarded Jobs & Dispatch
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 153 | List awarded jobs (PDF) | GET | `/partner/awards` |
| 154 | Awarded job detail & contract terms (PDF) | GET | `/partner/jobs/{id}` |
| 155 | Accept awarded job (PDF) | POST | `/partner/jobs/{id}/accept` |
| 156 | Decline awarded job | POST | `/partner/jobs/{id}/reject` |
| 157 | Available vehicles & drivers for job | GET | `/partner/jobs/{id}/available-resources` |
| 158 | Assign vehicle, trailer & driver (PDF) | POST | `/partner/jobs/{id}/resources` |
| 159 | Change nominated resources (PDF) | PUT | `/partner/jobs/{id}/resources` |
| 160 | Dispatch readiness validation (PDF) | GET | `/partner/jobs/{id}/readiness` |
| 161 | Get pre-trip inspection checklist | GET | `/partner/jobs/{id}/pre-trip-checklist` |
| 162 | Submit pre-trip inspection | POST | `/partner/jobs/{id}/pre-trip-checklist` |
| 163 | Acknowledge safety & handling instructions | POST | `/partner/jobs/{id}/acknowledge-instructions` |
| 164 | Dispatch instructions (info, documents, instructions) | GET | `/partner/jobs/{id}/dispatch` |
| 165 | Job documents list | GET | `/partner/jobs/{id}/documents` |

## Step 13 — Trip & Shipment Monitoring
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 166 | Active trips summary & list | GET | `/partner/trips` |
| 167 | Trip detail (overview / route / cargo / documents) | GET | `/partner/trips/{id}` |
| 168 | Start trip & location-sharing consent | POST | `/partner/jobs/{id}/start-trip` |
| 169 | Live driver & vehicle location | GET | `/partner/trips/{id}/live-location` |
| 170 | Post location ping (PDF) | POST | `/partner/jobs/{id}/locations` |
| 171 | Batch sync location pings (offline) | POST | `/partner/jobs/{id}/locations/batch` |
| 172 | Checkpoints & transit updates | GET | `/partner/jobs/{id}/checkpoints` |
| 173 | Record checkpoint / border event (PDF) | POST | `/partner/jobs/{id}/checkpoints` |
| 174 | Post job event / milestone (PDF) | POST | `/partner/jobs/{id}/events` |
| 175 | Job timeline (PDF) | GET | `/partner/jobs/{id}/timeline` |
| 176 | ETA & trip progress | GET | `/partner/trips/{id}/eta` |
| 177 | Report delay / waiting time / deviation | POST | `/partner/jobs/{id}/delays` |
| 178 | List delay reasons | GET | `/master/delay-reasons` |
| 179 | Share live location link | POST | `/partner/trips/{id}/share-location` |
| 180 | Contact driver (call / message info) | GET | `/partner/trips/{id}/driver-contact` |
| 181 | Operations requests for extra updates/documents | GET | `/partner/jobs/{id}/requests` |

## Step 14 — Delivery, POD & Incident Management
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 182 | Pickup confirmation detail | GET | `/partner/jobs/{id}/pickup` |
| 183 | Confirm arrival at pickup (geofence) | POST | `/partner/jobs/{id}/arrive-pickup` |
| 184 | Confirm pickup / loading (PDF) | POST | `/partner/jobs/{id}/pickup` |
| 185 | Update pickup time | PUT | `/partner/jobs/{id}/pickup-time` |
| 186 | Upload loading evidence & cargo photos | POST | `/partner/jobs/{id}/loading-evidence` |
| 187 | Capture quantity, seal & package count | POST | `/partner/jobs/{id}/loading-details` |
| 188 | Confirm loading & depart | POST | `/partner/jobs/{id}/depart` |
| 189 | Delivery details | GET | `/partner/jobs/{id}/delivery` |
| 190 | Confirm arrival at delivery | POST | `/partner/jobs/{id}/arrive-delivery` |
| 191 | Upload delivery evidence – photos, stamps (PDF) | POST | `/partner/jobs/{id}/delivery-evidence` |
| 192 | Submit POD (signature, receiver, condition) (PDF) | POST | `/partner/jobs/{id}/pod` |
| 193 | Get POD (PDF) | GET | `/partner/jobs/{id}/pod` |
| 194 | Partial / refused delivery | POST | `/partner/jobs/{id}/delivery-exception` |
| 195 | Confirm delivery | POST | `/partner/jobs/{id}/deliver` |
| 196 | Completed job summary & acknowledgement | GET | `/partner/jobs/{id}/completion` |
| 197 | Download job report | GET | `/partner/jobs/{id}/report` |
| 198 | Report incident / damage / delay (PDF) | POST | `/partner/jobs/{id}/exceptions` |
| 199 | List incident categories | GET | `/master/incident-categories` |
| 200 | Upload incident evidence | POST | `/partner/exceptions/{id}/evidence` |
| 201 | Breakdown & recovery request | POST | `/partner/jobs/{id}/breakdown` |
| 202 | List incidents | GET | `/partner/exceptions` |
| 203 | Incident status & resolution history | GET | `/partner/exceptions/{id}` |
| 204 | Emergency contacts & escalation | GET | `/partner/emergency-contacts` |

## Step 15 — Earnings & Settlements
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 205 | Earnings dashboard (PDF) | GET | `/partner/earnings` |
| 206 | Job-wise earning list | GET | `/partner/earnings/jobs` |
| 207 | Job earning & rate breakdown | GET | `/partner/earnings/jobs/{id}` |
| 208 | Commission & deductions breakdown | GET | `/partner/earnings/jobs/{id}/deductions` |
| 209 | Commission policy | GET | `/partner/commission-policy` |
| 210 | Download earnings report | GET | `/partner/earnings/report` |
| 211 | Settlement balance (available for settlement) | GET | `/partner/settlements/balance` |
| 212 | Request settlement | POST | `/partner/settlements/requests` |
| 213 | List settlements (PDF) | GET | `/partner/settlements` |
| 214 | Settlement statement & reconciliation | GET | `/partner/settlements/{id}` |
| 215 | Dispute settlement item (PDF) | POST | `/partner/settlements/{id}/disputes` |
| 216 | Transaction & payout history | GET | `/partner/transactions` |
| 217 | Remittance advice | GET | `/partner/settlements/{id}/remittance` |
| 218 | Download transaction history | GET | `/partner/transactions/export` |
| 219 | Create / submit invoice (PDF) | POST | `/partner/invoices` |
| 220 | List invoices (PDF) | GET | `/partner/invoices` |
| 221 | Invoice detail & status | GET | `/partner/invoices/{id}` |

## Step 16 — Reports, Support & Account Settings
| # | Name | Method | Endpoint |
|---|------|--------|----------|
| 222 | Fleet & operational report summary | GET | `/partner/reports/summary` |
| 223 | Trip report | GET | `/partner/reports/trips` |
| 224 | Vehicle utilisation report | GET | `/partner/reports/vehicle-utilisation` |
| 225 | Driver performance report | GET | `/partner/reports/driver-performance` |
| 226 | Earnings report | GET | `/partner/reports/earnings` |
| 227 | Download report (PDF / Excel) | GET | `/partner/reports/download` |
| 228 | Performance overview & job history | GET | `/partner/performance/jobs` |
| 229 | List support tickets | GET | `/partner/support-tickets` |
| 230 | Create support ticket (PDF) | POST | `/partner/support-tickets` |
| 231 | Ticket detail & conversation | GET | `/partner/support-tickets/{id}` |
| 232 | Reply to ticket | POST | `/partner/support-tickets/{id}/replies` |
| 233 | Ticket categories | GET | `/master/ticket-categories` |
| 234 | Support contact info (call / live chat) | GET | `/partner/support/contact` |
| 235 | List conversations (PDF) | GET | `/partner/conversations` |
| 236 | List messages in a conversation | GET | `/partner/conversations/{id}/messages` |
| 237 | Send message / attachment (PDF) | POST | `/partner/conversations/{id}/messages` |
| 238 | Announcements & policy updates | GET | `/partner/announcements` |
| 239 | Knowledge base & FAQs | GET | `/partner/knowledge-base` |
| 240 | Document centre | GET | `/partner/document-centre` |
| 241 | Get notification preferences | GET | `/partner/notification-preferences` |
| 242 | Update notification preferences | PUT | `/partner/notification-preferences` |
| 243 | Get app preferences (language, currency, date/time) | GET | `/partner/preferences` |
| 244 | Update app preferences | PUT | `/partner/preferences` |
| 245 | Upload / change company logo | POST | `/partner/profile/logo` |
| 246 | Team members list | GET | `/partner/team` |
| 247 | Invite team member | POST | `/partner/team/invitations` |
| 248 | Update team member | PUT | `/partner/team/{id}` |
| 249 | Remove team member | DELETE | `/partner/team/{id}` |
| 250 | List roles & permissions | GET | `/partner/roles` |
| 251 | Assign role / permissions | PUT | `/partner/team/{id}/role` |
| 252 | Enable / disable 2FA | PUT | `/auth/2fa` |
| 253 | Set PIN / biometric | PUT | `/auth/pin` |
| 254 | List active sessions & devices | GET | `/auth/sessions` |
| 255 | Revoke session / device | DELETE | `/auth/sessions/{id}` |
| 256 | Logout from all devices | POST | `/auth/logout-all` |
| 257 | Privacy & location permission settings | PUT | `/partner/privacy` |
| 258 | Deactivate account | POST | `/partner/account/deactivate` |
| 259 | Sync offline event queue | POST | `/partner/sync` |
| 260 | Get audit trail of a record | GET | `/partner/audit-logs` |

---
**Total: 260 endpoints** · 16 screen steps · `(PDF)` = named in the specification.
