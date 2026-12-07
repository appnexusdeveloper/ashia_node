import json, os, re, glob, collections
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import SimpleDocTemplate, Paragraph, Preformatted, Spacer, PageBreak
from xml.sax.saxutils import escape

LIB = r'C:\Users\User\Downloads\ashiatransport\ashiatransport\lib\features'
R = json.load(open('storage/tmp_docs/partner_api.json'))
BY = {(r['method'], r['path']): r for r in R}
CAP = [json.loads(l) for l in open('storage/tmp_docs/partner_capture.jsonl', encoding='utf8') if l.strip()] if os.path.exists('storage/tmp_docs/partner_capture.jsonl') else []

# screen class -> endpoints ("METHOD /path" exactly as in docs/Transporter_App_API_Endpoints.md)
M = {
# onboarding
'SplashScreen': ['GET /app/config'],
'WelcomeScreen': ['GET /app/onboarding-slides', 'GET /app/languages'],
'LanguageScreen': ['GET /app/languages', 'GET /app/translations/{locale}'],
'CountryScreen': ['GET /master/countries', 'GET /master/countries/{id}/regions'],
# auth
'LoginScreen': ['POST /auth/login', 'POST /auth/social/google', 'POST /auth/social/apple'],
'RegisterScreen': ['POST /auth/register', 'GET /legal/{type}', 'POST /auth/accept-terms'],
'OtpScreen': ['POST /auth/otp/send', 'POST /auth/otp/verify', 'POST /auth/otp/resend', 'PUT /auth/mobile'],
'EmailVerifyScreen': ['POST /auth/email/send-verification', 'POST /auth/email/verify', 'POST /auth/email/resend'],
'ForgotPasswordScreen': ['POST /auth/forgot-password'],
'ResetPasswordScreen': ['POST /auth/reset-password'],
# compliance / registration
'RegistrationSubmittedScreen': ['POST /partner/onboarding/submit', 'GET /partner/onboarding/progress'],
'ComplianceHubScreen': ['GET /partner/compliance', 'GET /partner/onboarding/progress', 'GET /partner/dashboard/readiness'],
'ComplianceDocsScreen': ['GET /master/document-types', 'GET /partner/documents', 'GET /partner/documents/{id}', 'DELETE /partner/documents/{id}'],
'DocumentUploadScreen': ['POST /media/uploads', 'POST /media/uploads/{id}/complete', 'POST /partner/documents', 'PUT /partner/documents/{id}'],
'PayoutAccountScreen': ['GET /master/banks', 'GET /master/mobile-money-providers', 'GET /master/currencies', 'POST /partner/payout-accounts/bank', 'POST /partner/payout-accounts/mobile-money', 'GET /partner/payout-accounts', 'PUT /partner/payout-accounts/{id}', 'DELETE /partner/payout-accounts/{id}', 'GET /partner/payment-preferences', 'PUT /partner/payment-preferences'],
'CoverageScreen': ['GET /master/service-types', 'PUT /partner/onboarding/services', 'GET /master/countries/{id}/cities'],
'CorridorsScreen': ['GET /partner/coverage/routes', 'PUT /partner/coverage/routes'],
'ComplianceChecklistScreen': ['GET /partner/compliance', 'PUT /partner/kyc/representative', 'POST /partner/kyc/submit'],
'ReviewNotesScreen': ['GET /partner/review-notes', 'POST /partner/kyc/resubmit'],
'RegistrationReviewScreen': ['GET /partner/review-status', 'GET /partner/support/contact'],
'KycStatusScreen': ['GET /partner/review-status', 'GET /partner/review-notes'],
'BankStatusScreen': ['GET /partner/payout-accounts', 'GET /partner/payout-accounts/{id}/verification'],
# dashboard
'ScorecardScreen': ['GET /partner/performance', 'GET /partner/performance/jobs'],
'AlertsScreen': ['GET /partner/alerts', 'GET /partner/notifications', 'PUT /partner/notifications/{id}/read', 'PUT /partner/notifications/read-all', 'POST /partner/devices', 'DELETE /partner/devices/{id}'],
'NotificationsScreen': ['GET /partner/notifications', 'PUT /partner/notifications/{id}/read', 'PUT /partner/notifications/read-all', 'GET /partner/alerts'],
'EarningsPerformanceScreen': ['GET /partner/earnings/summary', 'GET /partner/earnings/trend', 'GET /partner/performance'],
# fleet
'FleetOverviewScreen': ['GET /partner/fleet/summary', 'GET /partner/vehicles', 'GET /partner/dashboard/fleet'],
'VehicleDetailScreen': ['GET /master/vehicle-types', 'POST /partner/vehicles', 'GET /partner/vehicles/{id}', 'PUT /partner/vehicles/{id}', 'DELETE /partner/vehicles/{id}'],
'VehicleDocsScreen': ['POST /partner/vehicles/{id}/documents', 'GET /partner/vehicles/{id}/documents', 'DELETE /partner/vehicles/{id}/documents/{docId}', 'POST /partner/vehicles/{id}/photos'],
'VehicleStatusScreen': ['PUT /partner/vehicles/{id}/status', 'GET /partner/vehicles/{id}/history'],
'TrailerScreen': ['GET /partner/trailers', 'POST /partner/trailers', 'PUT /partner/trailers/{id}'],
'AvailabilityScreen': ['POST /partner/vehicles/{id}/availability', 'GET /partner/vehicles/{id}/availability', 'PUT /partner/drivers/{id}/availability', 'GET /partner/drivers/{id}/availability'],
'MaintenanceScreen': ['GET /partner/vehicles/{id}/maintenance', 'POST /partner/vehicles/{id}/maintenance'],
'VehicleUnavailableScreen': ['PUT /partner/vehicles/{id}/status', 'POST /partner/vehicles/{id}/availability'],
'DriversScreen': ['GET /partner/drivers/summary', 'GET /partner/drivers', 'GET /partner/dashboard/drivers'],
'DriverManagementScreen': ['GET /partner/drivers/summary', 'GET /partner/drivers', 'POST /partner/drivers'],
'DriverDetailScreen': ['GET /partner/drivers/{id}', 'PUT /partner/drivers/{id}', 'DELETE /partner/drivers/{id}', 'POST /partner/drivers/{id}/documents', 'GET /partner/drivers/{id}/documents', 'DELETE /partner/drivers/{id}/documents/{docId}', 'PUT /partner/drivers/{id}/vehicle', 'PUT /partner/drivers/{id}/status', 'GET /partner/drivers/{id}/performance', 'GET /partner/drivers/{id}/jobs'],
'DriverInviteScreen': ['POST /partner/drivers/{id}/invite', 'DELETE /partner/drivers/{id}/access'],
# load board
'LoadFiltersScreen': ['GET /master/cargo-types', 'POST /partner/saved-searches', 'GET /partner/saved-searches', 'DELETE /partner/saved-searches/{id}', 'GET /partner/load-preferences', 'PUT /partner/load-preferences'],
'LoadSearchScreen': ['GET /partner/opportunities/summary', 'GET /partner/opportunities', 'GET /master/cargo-types'],
'LoadListScreen': ['GET /partner/opportunities?scope=domestic', 'GET /partner/opportunities?scope=international', 'GET /partner/opportunities/map'],
'LoadRecommendedScreen': ['GET /partner/opportunities/recommended', 'GET /partner/dashboard/opportunities'],
'OpportunityDetailScreen': ['GET /partner/opportunities/{id}', 'POST /partner/opportunities/{id}/watch', 'DELETE /partner/opportunities/{id}/watch', 'POST /partner/opportunities/{id}/accept', 'POST /partner/opportunities/{id}/clarifications'],
'LoadDetailsScreen': ['GET /partner/opportunities/{id}', 'GET /partner/opportunities/{id}/documents'],
'LoadCargoScreen': ['GET /partner/opportunities/{id}/requirements', 'GET /partner/opportunities/{id}/eligible-vehicles'],
'LoadRouteScreen': ['GET /partner/opportunities/{id}/route'],
'WatchlistScreen': ['GET /partner/watchlist', 'DELETE /partner/opportunities/{id}/watch'],
'DeclineScreen': ['POST /partner/opportunities/{id}/decline'],
'QuoteSubmitScreen': ['POST /partner/opportunities/{id}/quotes', 'GET /partner/quotes'],
'BidStatusScreen': ['GET /partner/quotes/{id}', 'PUT /partner/quotes/{id}/revision', 'POST /partner/quotes/{id}/withdraw', 'GET /partner/quotes/{id}/messages', 'POST /partner/quotes/{id}/messages', 'POST /partner/quotes/{id}/accept-offer'],
'BidStatusRefScreen': ['GET /partner/quotes', 'GET /partner/quotes/{id}'],
'AwardResultScreen': ['GET /partner/quotes/{id}/result', 'GET /partner/awards'],
# jobs
'AwardedJobsScreen': ['GET /partner/awards', 'GET /partner/jobs'],
'AwardedJobScreen': ['GET /partner/jobs/{id}', 'GET /partner/jobs/{id}/documents'],
'JobAcceptanceScreen': ['POST /partner/jobs/{id}/accept', 'POST /partner/jobs/{id}/reject'],
'AllocationScreen': ['GET /partner/jobs/{id}/available-resources'],
'AssignResourcesScreen': ['POST /partner/jobs/{id}/resources', 'PUT /partner/jobs/{id}/resources'],
'DispatchChecklistScreen': ['GET /partner/jobs/{id}/readiness'],
'PreTripScreen': ['GET /partner/jobs/{id}/pre-trip-checklist', 'POST /partner/jobs/{id}/pre-trip-checklist'],
'SafetyAckScreen': ['POST /partner/jobs/{id}/acknowledge-instructions'],
'DispatchInfoScreen': ['GET /partner/jobs/{id}/dispatch'],
'DispatchReleasedScreen': ['GET /partner/jobs/{id}/dispatch', 'POST /partner/jobs/{id}/start-trip'],
'ActiveTripsScreen': ['GET /partner/trips'],
'TripDetailsScreen': ['GET /partner/trips/{id}', 'GET /partner/jobs/{id}/timeline'],
'JobControlScreen': ['GET /partner/trips/{id}', 'GET /partner/jobs/{id}/requests', 'GET /partner/trips/{id}/driver-contact'],
'LiveLocationScreen': ['GET /partner/trips/{id}/live-location', 'POST /partner/trips/{id}/share-location', 'POST /partner/jobs/{id}/locations', 'POST /partner/jobs/{id}/locations/batch'],
'CheckpointsScreen': ['GET /partner/jobs/{id}/checkpoints', 'POST /partner/jobs/{id}/checkpoints'],
'EtaDelayScreen': ['GET /partner/trips/{id}/eta', 'POST /partner/jobs/{id}/delays', 'GET /master/delay-reasons'],
'PickupArrivalScreen': ['POST /partner/jobs/{id}/arrive-pickup', 'GET /partner/jobs/{id}/pickup'],
'PickupConfirmScreen': ['GET /partner/jobs/{id}/pickup', 'POST /partner/jobs/{id}/pickup', 'PUT /partner/jobs/{id}/pickup-time'],
'LoadingScreen': ['POST /partner/jobs/{id}/loading-details', 'POST /partner/jobs/{id}/loading-evidence'],
'LoadingEvidenceScreen': ['POST /partner/jobs/{id}/loading-evidence', 'POST /partner/jobs/{id}/depart'],
'StartTripScreen': ['POST /partner/jobs/{id}/start-trip'],
'MilestoneScreen': ['POST /partner/jobs/{id}/events'],
'BorderEventScreen': ['POST /partner/jobs/{id}/checkpoints', 'POST /partner/jobs/{id}/events'],
'DelayReportScreen': ['POST /partner/jobs/{id}/delays', 'GET /master/delay-reasons'],
'JobTimelineScreen': ['GET /partner/jobs/{id}/timeline'],
'IncidentCategoryScreen': ['GET /master/incident-categories'],
'IncidentFormScreen': ['POST /partner/jobs/{id}/exceptions', 'POST /partner/exceptions/{id}/evidence'],
'IncidentReportScreen': ['POST /partner/jobs/{id}/exceptions', 'POST /partner/jobs/{id}/breakdown', 'GET /master/incident-categories'],
'EmergencyScreen': ['GET /partner/emergency-contacts', 'POST /partner/jobs/{id}/breakdown'],
'IncidentStatusScreen': ['GET /partner/exceptions', 'GET /partner/exceptions/{id}'],
'DeliveryArrivalScreen': ['GET /partner/jobs/{id}/delivery', 'POST /partner/jobs/{id}/arrive-delivery'],
'PodScreen': ['POST /partner/jobs/{id}/delivery-evidence', 'POST /partner/jobs/{id}/pod', 'POST /partner/jobs/{id}/delivery-exception'],
'DeliveryPodScreen': ['GET /partner/jobs/{id}/pod', 'POST /partner/jobs/{id}/deliver'],
'PodSubmittedScreen': ['GET /partner/jobs/{id}/pod'],
'CloseoutScreen': ['POST /partner/jobs/{id}/deliver', 'GET /partner/jobs/{id}/completion'],
'JobCompletedScreen': ['GET /partner/jobs/{id}/completion', 'GET /partner/jobs/{id}/report'],
# finance
'JobEarningsListScreen': ['GET /partner/earnings', 'GET /partner/earnings/jobs', 'GET /partner/earnings/report'],
'JobEarningScreen': ['GET /partner/earnings/jobs/{id}'],
'DeductionsScreen': ['GET /partner/earnings/jobs/{id}/deductions'],
'CommissionScreen': ['GET /partner/commission-policy', 'GET /partner/earnings/jobs/{id}/deductions'],
'SettlementRequestScreen': ['GET /partner/settlements/balance', 'POST /partner/settlements/requests'],
'SettlementScreen': ['GET /partner/settlements', 'GET /partner/settlements/{id}', 'GET /partner/settlements/{id}/remittance'],
'DisputeScreen': ['POST /partner/settlements/{id}/disputes'],
'TransactionHistoryScreen': ['GET /partner/transactions', 'GET /partner/transactions/export'],
'PayoutHistoryScreen': ['GET /partner/transactions', 'GET /partner/settlements'],
'InvoiceCreateScreen': ['POST /partner/invoices'],
'InvoicesScreen': ['GET /partner/invoices'],
'InvoiceDetailScreen': ['GET /partner/invoices/{id}'],
# reports / support / messaging
'ReportsScreen': ['GET /partner/reports/summary', 'GET /partner/reports/trips', 'GET /partner/reports/vehicle-utilisation', 'GET /partner/reports/driver-performance', 'GET /partner/reports/earnings', 'GET /partner/reports/download'],
'PerformanceScreen': ['GET /partner/performance', 'GET /partner/performance/jobs'],
'SupportScreen': ['GET /partner/support/contact', 'GET /partner/support-tickets'],
'SupportTicketsScreen': ['GET /partner/support-tickets', 'GET /master/ticket-categories'],
'TicketNewScreen': ['POST /partner/support-tickets', 'GET /master/ticket-categories'],
'TicketScreen': ['GET /partner/support-tickets/{id}', 'POST /partner/support-tickets/{id}/replies'],
'MessagesScreen': ['GET /partner/conversations'],
'ChatScreen': ['GET /partner/conversations/{id}/messages', 'POST /partner/conversations/{id}/messages'],
'AnnouncementsScreen': ['GET /partner/announcements'],
'KnowledgeBaseScreen': ['GET /partner/knowledge-base'],
'DocumentCentreScreen': ['GET /partner/document-centre'],
'NotificationPrefsScreen': ['GET /partner/notification-preferences', 'PUT /partner/notification-preferences'],
'NotificationPrefsRefScreen': ['GET /partner/notification-preferences', 'PUT /partner/notification-preferences'],
# settings
'SettingsScreen': ['GET /partner/profile', 'PUT /partner/profile', 'POST /partner/profile/logo', 'POST /auth/logout', 'POST /auth/refresh'],
'OrganisationScreen': ['GET /partner/profile', 'PUT /partner/onboarding/company', 'PUT /partner/onboarding/address', 'PUT /partner/onboarding/type', 'GET /master/partner-types', 'GET /master/business-types', 'GET /partner/branches', 'POST /partner/branches', 'PUT /partner/branches/{id}', 'DELETE /partner/branches/{id}'],
'TeamScreen': ['GET /partner/team', 'POST /partner/team/invitations', 'PUT /partner/team/{id}', 'DELETE /partner/team/{id}'],
'RoleScreen': ['GET /partner/roles', 'PUT /partner/team/{id}/role'],
'PreferencesScreen': ['GET /partner/preferences', 'PUT /partner/preferences'],
'SecurityScreen': ['PUT /auth/password', 'PUT /auth/2fa', 'PUT /auth/pin'],
'SessionsScreen': ['GET /auth/sessions', 'DELETE /auth/sessions/{id}', 'POST /auth/logout-all'],
'PrivacyScreen': ['PUT /partner/privacy', 'POST /partner/account/deactivate', 'GET /partner/audit-logs'],
'StatesScreen': ['POST /partner/sync', 'GET /partner/onboarding/progress'],
}

screens = collections.OrderedDict()
for d in sorted(os.listdir(LIB)):
    for f in sorted(glob.glob(os.path.join(LIB, d, '**', '*.dart'), recursive=True)):
        for c in re.findall(r'^class (\w+(?:Screen|Page))\b', open(f, encoding='utf8').read(), re.M):
            screens[c] = d
missing = [c for c in screens if c not in M]
extra = [c for c in M if c not in screens]
bad = [(c, e) for c in M for e in M[c] if tuple(e.split(' ', 1)) not in BY]
used = {tuple(e.split(' ', 1)) for c in screens for e in M.get(c, [])}
unused = [k for k in BY if k not in used]
print('screens', len(screens), 'unmapped', missing, 'mapped-but-absent', extra, 'unknown endpoints', bad, 'endpoints no screen uses', [(k, BY[k]['n']) for k in unused])


def find_capture(m, p):
    rx = re.compile('^' + re.sub(r'\\\{\w+\\\}', '[^/]+', re.escape(p.split('?')[0])) + '$')
    h = [c for c in CAP if c['method'] == m and rx.match(c['path'])]
    return h[-1] if h else None


def dump(v, n):
    t = json.dumps(v, indent=1, ensure_ascii=False)
    return t[:n] + ('\n ... (truncated)' if len(t) > n else '')


ss = getSampleStyleSheet()
code = ParagraphStyle('c', fontName='Courier', fontSize=6.5, leading=8, backColor='#f3f6fb')
lab = ParagraphStyle('l', parent=ss['Normal'], fontSize=7, textColor='#555555')
sm = ParagraphStyle('s', parent=ss['Normal'], fontSize=8, leading=10)
S = [Paragraph('ASHIA Logistics - Transporter App: Screens, APIs and Responses', ss['Title']),
     Paragraph('Base URL: /api/v1. Auth: Bearer token (except Public). Envelope: {success, message, data} or {success:false, error:{code, message, field_errors}}. '
               'Every one of the %d screens of the Flutter Transporter App is followed by the endpoints it calls, each with its name and the real request and response recorded from the test run '
               '(or the response captured against a demo transporter when no success example exists). A response is shown in full once, under the first screen that uses the endpoint. '
               'A job id is the awarded marketplace load id; the same id is used for /partner/trips/{id}. Postman collection: docs/ASHIA_Transporter_App.postman_collection.json.' % len(screens), ss['Normal']), Spacer(1, 8)]
shown = {}


def emit(name, eps):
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


cur = None
for c, d in screens.items():
    if d != cur:
        cur = d
        S.append(Paragraph(d.upper().replace('_', ' '), ss['Heading2']))
    emit(c, M.get(c, []))
if unused:
    S.append(Paragraph('ADDITIONAL ENDPOINTS (not tied to a single screen)', ss['Heading2']))
    emit('Other', ['%s %s' % k for k in unused])
SimpleDocTemplate('ASHIA_Transporter_App_API.pdf', pagesize=A4, leftMargin=30, rightMargin=30, topMargin=30, bottomMargin=30).build(S)
print('with success example:', sum(1 for n in shown if find_capture(*[(r['method'], r['path']) for r in R if r['n'] == n][0])), 'of', len(shown))
