import json, os, re
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import SimpleDocTemplate, Paragraph, Preformatted, Spacer
from xml.sax.saxutils import escape

R = json.load(open('storage/tmp_docs/partner_api.json'))
BY = {(r['method'], r['path']): r for r in R}
CAP = []
cap_file = os.environ.get('CAPTURE_FILE', 'storage/tmp_docs/partner_capture.jsonl')
if os.path.exists(cap_file):
    CAP = [json.loads(l) for l in open(cap_file, encoding='utf8') if l.strip()]

# Step -> [(screen, [endpoints])]   (screens are the 71 screens of the Transporter App design, steps 1-16)
G = lambda p: 'GET ' + p
PO = lambda p: 'POST ' + p
PU = lambda p: 'PUT ' + p
D = lambda p: 'DELETE ' + p
SCREENS = [
 ('Step 1 - Splash & Welcome', [
  ('Splash (Transporter App - Fleet Partner Portal)', [G('/app/config')]),
  ('Welcome to ASHIA Logistics Transporter App', [G('/app/languages'), G('/app/translations/{locale}')]),
  ('Why Partner with ASHIA Logistics? (slides)', [G('/app/onboarding-slides')])]),
 ('Step 2 - Language, Country & Authentication', [
  ('Choose Your Language', [G('/app/languages'), G('/app/translations/{locale}')]),
  ('Select Your Country', [G('/master/countries')]),
  ('Transporter Login', [PO('/auth/login'), PO('/auth/social/google'), PO('/auth/social/apple')]),
  ('Register as Transporter', [PO('/auth/register'), G('/legal/{type}'), PO('/auth/accept-terms')])]),
 ('Step 3 - Account Security', [
  ('Verify Mobile Number', [PO('/auth/otp/send'), PO('/auth/otp/verify'), PO('/auth/otp/resend'), PU('/auth/mobile')]),
  ('Verify Email Address', [PO('/auth/email/send-verification'), PO('/auth/email/verify'), PO('/auth/email/resend')]),
  ('Forgot Password?', [PO('/auth/forgot-password')]),
  ('Reset Password', [PO('/auth/reset-password')])]),
 ('Step 4 - Transporter Company Profile', [
  ('Select Transporter Type', [G('/master/partner-types'), PU('/partner/onboarding/type'), G('/partner/onboarding/progress')]),
  ('Company Information', [G('/master/business-types'), PU('/partner/onboarding/company')]),
  ('Business Address & Contact', [G('/master/countries'), G('/master/countries/{id}/cities'), G('/master/countries/{id}/regions'), PU('/partner/onboarding/address')]),
  ('Services & Operational Coverage', [G('/master/service-types'), PU('/partner/onboarding/services'), PU('/partner/coverage/routes'), PO('/partner/onboarding/submit')])]),
 ('Step 5 - Business Registration & KYC', [
  ('Business Registration Documents', [G('/master/document-types'), PO('/media/uploads'), PO('/media/uploads/{id}/complete'), PO('/partner/documents'), G('/partner/documents'), D('/partner/documents/{id}')]),
  ('Tax & Legal Documents', [PO('/partner/documents'), PU('/partner/documents/{id}'), G('/partner/documents/{id}'), G('/partner/compliance')]),
  ('Authorized Representative KYC', [PU('/partner/kyc/representative'), PO('/partner/kyc/submit')]),
  ('Verification Status', [G('/partner/review-status'), G('/partner/review-notes'), PO('/partner/kyc/resubmit'), G('/partner/support/contact')])]),
 ('Step 6 - Bank Account & Payment Setup', [
  ('Bank Account Details', [G('/master/banks'), G('/master/currencies'), PO('/partner/payout-accounts/bank')]),
  ('Mobile Money Account Setup', [G('/master/mobile-money-providers'), PO('/partner/payout-accounts/mobile-money')]),
  ('Payment & Settlement Preferences', [G('/partner/payment-preferences'), PU('/partner/payment-preferences')]),
  ('Account Verification Status', [G('/partner/payout-accounts'), G('/partner/payout-accounts/{id}/verification'), PU('/partner/payout-accounts/{id}'), D('/partner/payout-accounts/{id}')])]),
 ('Step 7 - Transporter Dashboard', [
  ('Home dashboard', [G('/partner/dashboard'), G('/partner/dashboard/readiness'), G('/partner/dashboard/opportunities'), G('/partner/dashboard/active-jobs'), G('/partner/dashboard/fleet'), G('/partner/dashboard/drivers')]),
  ('Earnings & Performance', [G('/partner/earnings/summary'), G('/partner/earnings/trend'), G('/partner/performance')]),
  ('My Jobs', [G('/partner/jobs')]),
  ('Notifications', [G('/partner/notifications'), PU('/partner/notifications/{id}/read'), PU('/partner/notifications/read-all'), G('/partner/alerts'), PO('/partner/devices'), D('/partner/devices/{id}')])]),
 ('Step 8 - Fleet & Vehicle Management', [
  ('Fleet Overview', [G('/partner/fleet/summary'), G('/partner/vehicles')]),
  ('Add New Vehicle', [G('/master/vehicle-types'), PO('/partner/vehicles')]),
  ('Vehicle Specifications', [PU('/partner/vehicles/{id}'), G('/partner/vehicles/{id}')]),
  ('Registration & Insurance', [PO('/partner/vehicles/{id}/documents'), G('/partner/vehicles/{id}/documents'), D('/partner/vehicles/{id}/documents/{docId}'), PO('/partner/vehicles/{id}/photos')]),
  ('Vehicle Status & Maintenance', [PU('/partner/vehicles/{id}/status'), PO('/partner/vehicles/{id}/availability'), G('/partner/vehicles/{id}/availability'), G('/partner/vehicles/{id}/maintenance'), PO('/partner/vehicles/{id}/maintenance'), G('/partner/vehicles/{id}/history'), D('/partner/vehicles/{id}'), G('/partner/trailers'), PO('/partner/trailers'), PU('/partner/trailers/{id}')])]),
 ('Step 9 - Driver Management', [
  ('Driver Management', [G('/partner/drivers/summary'), G('/partner/drivers')]),
  ('Add New Driver (basic info)', [PO('/partner/drivers')]),
  ('Personal & Contact Information', [PU('/partner/drivers/{id}'), G('/partner/drivers/{id}')]),
  ('Driving Licence & Documents', [PO('/partner/drivers/{id}/documents'), G('/partner/drivers/{id}/documents'), D('/partner/drivers/{id}/documents/{docId}')]),
  ('Assignment & Availability', [PU('/partner/drivers/{id}/vehicle'), PU('/partner/drivers/{id}/status'), PU('/partner/drivers/{id}/availability'), G('/partner/drivers/{id}/availability'), PO('/partner/drivers/{id}/invite'), D('/partner/drivers/{id}/access'), G('/partner/drivers/{id}/performance'), G('/partner/drivers/{id}/jobs'), D('/partner/drivers/{id}')])]),
 ('Step 10 - Load Marketplace', [
  ('Load Marketplace (home)', [G('/partner/opportunities/summary'), G('/partner/dashboard/opportunities')]),
  ('Search & Filter Loads', [G('/partner/opportunities'), G('/master/cargo-types'), PO('/partner/saved-searches'), G('/partner/saved-searches'), D('/partner/saved-searches/{id}')]),
  ('Domestic Shipments', [G('/partner/opportunities?scope=domestic')]),
  ('International Shipments', [G('/partner/opportunities?scope=international'), G('/partner/opportunities/map')]),
  ('Recommended Loads', [G('/partner/opportunities/recommended'), G('/partner/load-preferences'), PU('/partner/load-preferences')])]),
 ('Step 11 - Load Details & Bidding', [
  ('Load Details', [G('/partner/opportunities/{id}'), PO('/partner/opportunities/{id}/watch'), D('/partner/opportunities/{id}/watch'), G('/partner/watchlist')]),
  ('Cargo & Vehicle Requirements', [G('/partner/opportunities/{id}/requirements'), G('/partner/opportunities/{id}/eligible-vehicles')]),
  ('Pickup, Delivery & Route', [G('/partner/opportunities/{id}/route'), G('/partner/opportunities/{id}/documents')]),
  ('Submit Your Quotation', [PO('/partner/opportunities/{id}/quotes'), PO('/partner/opportunities/{id}/accept'), PO('/partner/opportunities/{id}/decline'), PO('/partner/opportunities/{id}/clarifications')]),
  ('Bid Status & Negotiation', [G('/partner/quotes'), G('/partner/quotes/{id}'), PU('/partner/quotes/{id}/revision'), PO('/partner/quotes/{id}/withdraw'), G('/partner/quotes/{id}/messages'), PO('/partner/quotes/{id}/messages'), PO('/partner/quotes/{id}/accept-offer'), G('/partner/quotes/{id}/result')])]),
 ('Step 12 - Awarded Jobs & Dispatch', [
  ('Awarded Jobs', [G('/partner/awards'), G('/partner/jobs')]),
  ('Job Acceptance & Confirmation', [G('/partner/jobs/{id}'), PO('/partner/jobs/{id}/accept'), PO('/partner/jobs/{id}/reject')]),
  ('Vehicle & Driver Allocation', [G('/partner/jobs/{id}/available-resources'), PO('/partner/jobs/{id}/resources'), PU('/partner/jobs/{id}/resources'), G('/partner/jobs/{id}/readiness'), G('/partner/jobs/{id}/pre-trip-checklist'), PO('/partner/jobs/{id}/pre-trip-checklist')]),
  ('Dispatch Instructions', [G('/partner/jobs/{id}/dispatch'), G('/partner/jobs/{id}/documents'), PO('/partner/jobs/{id}/acknowledge-instructions')])]),
 ('Step 13 - Trip & Shipment Monitoring', [
  ('Active Trips', [G('/partner/trips')]),
  ('Trip Details & Route', [G('/partner/trips/{id}'), G('/partner/jobs/{id}/timeline')]),
  ('Driver & Vehicle Live Location', [PO('/partner/jobs/{id}/start-trip'), G('/partner/trips/{id}/live-location'), PO('/partner/jobs/{id}/locations'), PO('/partner/jobs/{id}/locations/batch'), PO('/partner/trips/{id}/share-location'), G('/partner/trips/{id}/driver-contact')]),
  ('Checkpoints & Transit Updates', [G('/partner/jobs/{id}/checkpoints'), PO('/partner/jobs/{id}/checkpoints'), PO('/partner/jobs/{id}/events'), G('/partner/jobs/{id}/requests')]),
  ('Estimated Arrival & Delay', [G('/partner/trips/{id}/eta'), PO('/partner/jobs/{id}/delays'), G('/master/delay-reasons')])]),
 ('Step 14 - Delivery, POD & Incident Management', [
  ('Pickup Confirmation', [G('/partner/jobs/{id}/pickup'), PO('/partner/jobs/{id}/arrive-pickup'), PO('/partner/jobs/{id}/pickup'), PU('/partner/jobs/{id}/pickup-time')]),
  ('Loading Evidence & Cargo Photos', [PO('/partner/jobs/{id}/loading-evidence'), PO('/partner/jobs/{id}/loading-details'), PO('/partner/jobs/{id}/depart')]),
  ('Delivery Confirmation & POD', [G('/partner/jobs/{id}/delivery'), PO('/partner/jobs/{id}/arrive-delivery'), PO('/partner/jobs/{id}/delivery-evidence'), PO('/partner/jobs/{id}/pod'), G('/partner/jobs/{id}/pod'), PO('/partner/jobs/{id}/delivery-exception'), PO('/partner/jobs/{id}/deliver')]),
  ('Incident, Damage & Delay Reporting', [G('/master/incident-categories'), PO('/partner/jobs/{id}/exceptions'), PO('/partner/exceptions/{id}/evidence'), PO('/partner/jobs/{id}/breakdown'), G('/partner/exceptions'), G('/partner/exceptions/{id}'), G('/partner/emergency-contacts')]),
  ('Completed Job & Acknowledgement', [G('/partner/jobs/{id}/completion'), G('/partner/jobs/{id}/report')])]),
 ('Step 15 - Earnings & Settlements', [
  ('Earnings Dashboard', [G('/partner/earnings'), G('/partner/earnings/trend')]),
  ('Job-wise Earning Details', [G('/partner/earnings/jobs'), G('/partner/earnings/jobs/{id}'), G('/partner/earnings/report')]),
  ('Commission & Deductions', [G('/partner/earnings/jobs/{id}/deductions'), G('/partner/commission-policy')]),
  ('Settlement Requests', [G('/partner/settlements/balance'), PO('/partner/settlements/requests'), G('/partner/settlements'), G('/partner/settlements/{id}'), PO('/partner/settlements/{id}/disputes'), G('/partner/settlements/{id}/remittance')]),
  ('Transaction & Payout History', [G('/partner/transactions'), G('/partner/transactions/export'), PO('/partner/invoices'), G('/partner/invoices'), G('/partner/invoices/{id}')])]),
 ('Step 16 - Reports, Support & Account Settings', [
  ('Fleet & Operational Reports', [G('/partner/reports/summary'), G('/partner/reports/trips'), G('/partner/reports/vehicle-utilisation'), G('/partner/reports/driver-performance'), G('/partner/reports/earnings'), G('/partner/reports/download')]),
  ('Performance & Job History', [G('/partner/performance'), G('/partner/performance/jobs')]),
  ('Support Tickets & Complaints', [G('/partner/support-tickets'), PO('/partner/support-tickets'), G('/partner/support-tickets/{id}'), PO('/partner/support-tickets/{id}/replies'), G('/master/ticket-categories'), G('/partner/support/contact'), G('/partner/conversations'), G('/partner/conversations/{id}/messages'), PO('/partner/conversations/{id}/messages')]),
  ('Notifications & Preferences', [G('/partner/notifications'), G('/partner/announcements'), G('/partner/notification-preferences'), PU('/partner/notification-preferences')]),
  ('Profile & Account Settings', [G('/partner/profile'), PU('/partner/profile'), PO('/partner/profile/logo'), G('/partner/branches'), PO('/partner/branches'), PU('/partner/branches/{id}'), D('/partner/branches/{id}'), G('/partner/coverage/routes'), G('/partner/document-centre'), G('/partner/team'), PO('/partner/team/invitations'), PU('/partner/team/{id}'), D('/partner/team/{id}'), G('/partner/roles'), PU('/partner/team/{id}/role'), PU('/auth/password'), PU('/auth/2fa'), PU('/auth/pin'), G('/auth/sessions'), D('/auth/sessions/{id}'), PO('/auth/logout-all'), G('/partner/preferences'), PU('/partner/preferences'), PU('/partner/privacy'), G('/partner/knowledge-base'), PO('/partner/sync'), G('/partner/audit-logs'), PO('/partner/account/deactivate'), PO('/auth/logout'), PO('/auth/refresh')])]),
]


def find_capture(method, path):
    rx = re.compile('^' + re.sub(r'\\\{\w+\\\}', '[^/]+', re.escape(path.split('?')[0])) + '$')
    hits = [c for c in CAP if c['method'] == method and rx.match(c['path'])]
    return hits[-1] if hits else None


def dump(v, n):
    t = json.dumps(v, indent=1, ensure_ascii=False)
    return t[:n] + ('\n ... (truncated)' if len(t) > n else '')


screens = sum(len(s) for _, s in SCREENS)
unknown = [e for _, scr in SCREENS for _, eps in scr for e in eps if tuple(e.split(' ', 1)) not in BY]
used = {tuple(e.split(' ', 1)) for _, scr in SCREENS for _, eps in scr for e in eps}
unused = [k for k in BY if k not in used]
print('screens', screens, 'unknown endpoints', unknown, 'spec endpoints not used by any screen', len(unused))

ss = getSampleStyleSheet()
code = ParagraphStyle('c', fontName='Courier', fontSize=6.5, leading=8, backColor='#f3f6fb')
lab = ParagraphStyle('l', parent=ss['Normal'], fontSize=7, textColor='#555555')
sm = ParagraphStyle('s', parent=ss['Normal'], fontSize=8, leading=10)
S = [Paragraph('ASHIA Logistics - Transporter App: Screens, APIs and Responses', ss['Title']),
     Paragraph('Base URL: /api/v1. Auth: Bearer token (except Public). Envelope: {success, message, data} or {success:false, error:{code, message, field_errors}}. '
               'Each of the %d screens of the Transporter App (steps 1-16) is followed by the endpoints it calls, with the name, a real successful request and response recorded from the test run '
               '(or the response captured against a demo transporter when no success example exists). A response is shown in full once, under the first screen that uses the endpoint. '
               'A job id is the awarded marketplace load id; the same id is used for /partner/trips/{id}. A Postman collection is in docs/ASHIA_Transporter_App.postman_collection.json.' % screens, ss['Normal']), Spacer(1, 8)]
shown = {}
for step, scr in SCREENS:
    S.append(Paragraph(escape(step), ss['Heading2']))
    for name, eps in scr:
        S.append(Paragraph('<b>%s</b>' % escape(name), ss['Heading4']))
        for e in eps:
            m, p = e.split(' ', 1)
            r = BY[(m, p)]
            S.append(Paragraph('<b>#%d %s</b> %s%s<br/>%s' % (r['n'], m, escape(p), ' <font color="#888">Public</font>' if r['pub'] else '', escape(r['name'])), sm))
            if r['n'] in shown:
                S.append(Paragraph('<i>Request/response: as shown under "%s"</i>' % escape(shown[r['n']]), lab))
            else:
                shown[r['n']] = name
                c = find_capture(m, p)
                if c:
                    if c.get('request') is not None:
                        S.append(Paragraph('Example request', lab))
                        S.append(Preformatted(dump(c['request'], 450), code))
                    S.append(Paragraph('Success response [HTTP %s]' % c['status'], lab))
                    S.append(Preformatted(dump(c['response'], 650), code))
                else:
                    S.append(Paragraph('Response [HTTP %s]' % r['status'], lab))
                    S.append(Preformatted(dump(r['body'], 550) if r['body'] is not None else '(not called - destructive)', code))
            S.append(Spacer(1, 3))
SimpleDocTemplate('ASHIA_Transporter_App_API.pdf', pagesize=A4, leftMargin=30, rightMargin=30, topMargin=30, bottomMargin=30).build(S)
print('with success example:', sum(1 for k in shown if find_capture(*[(r['method'], r['path']) for r in R if r['n'] == k][0])), 'of', len(shown))
