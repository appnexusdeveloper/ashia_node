import json, re, glob, os, collections
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import SimpleDocTemplate, Paragraph, Preformatted, Spacer, PageBreak
from xml.sax.saxutils import escape

LIB = r'C:\Users\User\Downloads\libbbbb\lib\features'
# screen class -> endpoints it uses ("METHOD /path" relative to /api/v1/driver)
M = {
'SplashScreen': ['GET /app/config'], 'WelcomeScreen': ['GET /app/onboarding-slides'], 'BenefitsScreen': ['GET /app/onboarding-slides'],
'TermsScreen': ['GET /app/legal/{type}', 'POST /app/legal/acknowledge'],
'LanguageScreen': ['GET /master/languages', 'PUT /driver/preferences/language'], 'CountryScreen': ['GET /master/countries', 'PUT /driver/preferences/country'],
'DriverTypeScreen': ['GET /app/config'],
'LoginScreen': ['POST /auth/login', 'POST /auth/pin/login', 'POST /auth/biometric/login'],
'ActivateAccountScreen': ['POST /auth/activate/verify-details', 'POST /auth/activate/set-credentials', 'POST /auth/activate/confirm'],
'OtpScreen': ['POST /auth/otp/send', 'POST /auth/otp/resend', 'POST /auth/otp/verify', 'POST /auth/phone/change'],
'ForgotPasswordScreen': ['POST /auth/password/forgot', 'POST /auth/pin/forgot'], 'ResetPasswordScreen': ['POST /auth/password/reset'],
'IdentityVerificationScreen': ['GET /verification/status', 'POST /verification/documents', 'POST /verification/selfie', 'POST /verification/submit'],
'BiometricScreen': ['POST /auth/biometric/enable'], 'DeviceRegistrationScreen': ['POST /devices/register'],
'PermissionsOnboardingScreen': ['POST /settings/permissions', 'POST /tracking/consent'], 'LoginSuccessScreen': ['GET /dashboard'], 'AccountStateScreen': ['GET /auth/session-status'],
'PersonalInfoScreen': ['GET /profile', 'PUT /profile/personal', 'GET /master/blood-groups'],
'ContactEmergencyScreen': ['PUT /profile/contact', 'PUT /profile/emergency-contact', 'GET /master/relationships'],
'AddressPhotoScreen': ['PUT /profile/address', 'POST /profile/photo', 'GET /master/nationalities'],
'LicenceInfoScreen': ['GET /licence', 'PUT /licence'],
'LicenceCategoryScreen': ['GET /master/licence-categories', 'GET /master/vehicle-types', 'PUT /licence/categories'],
'LicenceUploadScreen': ['POST /licence/documents'], 'DocumentWalletScreen': ['GET /documents', 'POST /documents'],
'DocumentViewerScreen': ['GET /documents/{id}', 'DELETE /documents/{id}', 'POST /documents/{id}/renew'],
'MedicalCertificatesScreen': ['GET /medical-certificates', 'POST /medical-certificates'], 'TrainingRecordsScreen': ['GET /training-records'], 'PermitsScreen': ['GET /permits'],
'ComplianceReviewScreen': ['GET /compliance/status', 'GET /compliance/expiry-alerts', 'PUT /compliance/reminder-preferences'], 'VerificationStatusScreen': ['GET /verification/status'],
'MyVehicleScreen': ['GET /vehicle'], 'VehicleDetailsScreen': ['GET /vehicles/{id}'],
'VehicleDocumentsScreen': ['GET /vehicles/{id}/documents', 'GET /vehicles/{id}/insurance', 'POST /vehicles/{id}/documents'],
'VehicleAssignedScreen': ['GET /vehicle/assignment-confirmation', 'POST /assignments/{id}/vehicle/confirm', 'POST /assignments/{id}/vehicle/mismatch'],
'HomeStatesScreen': ['GET /dashboard'],
'AvailabilityScreen': ['GET /availability', 'PUT /availability/status', 'PUT /availability/auto-accept', 'POST /availability/requests'],
'LeaveRequestScreen': ['POST /availability/requests', 'GET /availability/requests'], 'ScheduleScreen': ['GET /schedule', 'GET /duty-summary'],
'NotificationsScreen': ['GET /notifications', 'GET /notifications/unread-count', 'POST /notifications/{id}/read', 'POST /notifications/read-all'],
'DailyBriefingScreen': ['GET /dashboard/briefing'], 'PerformanceScreen': ['GET /performance', 'GET /performance/details'],
'TripDetailsScreen': ['GET /assignments', 'GET /assignments/{id}', 'GET /assignments/{id}/cargo', 'GET /assignments/{id}/documents'],
'TripLocationsScreen': ['GET /assignments/{id}/locations', 'GET /assignments/{id}/route'],
'TripInstructionsScreen': ['GET /assignments/{id}/instructions', 'POST /assignments/{id}/acknowledge-instructions'],
'TripAcceptRejectScreen': ['GET /assignments/new', 'POST /assignments/{id}/accept', 'POST /assignments/{id}/reject', 'GET /master/rejection-reasons'],
'TripReadinessScreen': ['GET /assignments/{id}/readiness', 'POST /assignments/{id}/readiness-acknowledgement'],
'DispatchReleasedScreen': ['GET /assignments/{id}/dispatch-status'], 'TripHistoryScreen': ['GET /trips/history'],
'InspectionIntroScreen': ['GET /assignments/{id}/inspection-template', 'POST /assignments/{id}/inspections'],
'InspectionChecklistScreen': ['PUT /inspections/{inspId}/checklist'],
'FuelOdometerScreen': ['PUT /inspections/{inspId}/fuel-odometer', 'POST /inspections/{inspId}/fuel-receipt'],
'VehiclePhotosScreen': ['POST /inspections/{inspId}/photos'], 'DefectCaptureScreen': ['POST /inspections/{inspId}/defects'],
'InspectionSubmittedScreen': ['POST /inspections/{inspId}/submit', 'GET /inspections/{inspId}'],
'NavigateToPickupScreen': ['GET /assignments/{id}/pickup', 'POST /assignments/{id}/navigation/start', 'POST /assignments/{id}/navigation/open'],
'PickupArrivalScreen': ['POST /assignments/{id}/arrival', 'POST /assignments/{id}/arrival/photos'],
'CargoVerificationScreen': ['POST /assignments/{id}/loading/start', 'GET /assignments/{id}/loading/checklist', 'POST /assignments/{id}/loading/cargo-verification', 'POST /assignments/{id}/loading/barcode-scan', 'POST /assignments/{id}/loading/discrepancy'],
'SealDetailsScreen': ['POST /assignments/{id}/loading/seal'],
'LoadingPhotosScreen': ['POST /assignments/{id}/loading/photos', 'POST /assignments/{id}/loading/documents'],
'LoadingConfirmationScreen': ['POST /assignments/{id}/loading/complete', 'POST /assignments/{id}/departure-request', 'GET /assignments/{id}/departure-request'],
'ActiveTripScreen': ['GET /assignments/{id}/active-trip', 'POST /assignments/{id}/start-journey', 'POST /assignments/{id}/events'],
'LiveTrackingScreen': ['POST /assignments/{id}/locations', 'POST /assignments/{id}/locations/batch', 'POST /assignments/{id}/events/batch'],
'JourneyProgressScreen': ['GET /assignments/{id}/progress'],
'StopsScreen': ['GET /assignments/{id}/stops', 'POST /assignments/{id}/stops', 'PUT /assignments/{id}/stops/{stopId}/end'],
'TripStatusScreen': ['GET /assignments/{id}/timeline'], 'EtaDelayScreen': ['POST /assignments/{id}/eta-update'],
'RouteDeviationScreen': ['POST /assignments/{id}/route-deviation', 'GET /assignments/{id}/route-deviation/{reqId}'],
'LocationSharingScreen': ['POST /assignments/{id}/location-sharing', 'GET /assignments/{id}/location-sharing', 'POST /tracking/consent'],
'CheckpointArrivalScreen': ['GET /assignments/{id}/checkpoints', 'POST /assignments/{id}/checkpoints/{cpId}/arrival', 'POST /assignments/{id}/checkpoints/{cpId}/departure'],
'BorderInfoScreen': ['GET /assignments/{id}/border', 'POST /assignments/{id}/border/arrival'],
'CustomsUploadScreen': ['POST /assignments/{id}/border/documents', 'GET /assignments/{id}/border/documents', 'POST /assignments/{id}/border/exception'],
'CustomsStatusScreen': ['GET /assignments/{id}/border/clearance-status'], 'BorderExitScreen': ['POST /assignments/{id}/border/exit'],
'AddExpenseScreen': ['GET /assignments/{id}/expenses', 'POST /assignments/{id}/expenses', 'PUT /expenses/{expenseId}', 'DELETE /expenses/{expenseId}', 'GET /master/expense-types'],
'ExpenseReceiptScreen': ['POST /expenses/{expenseId}/receipts'],
'SafetyCentreScreen': ['GET /safety/centre', 'GET /emergency/contacts', 'POST /emergency/sos'],
'ReportIncidentScreen': ['POST /assignments/{id}/incidents', 'GET /master/incident-categories', 'POST /incidents/drafts/sync'],
'IncidentEvidenceScreen': ['POST /incidents/{incId}/evidence', 'POST /incidents/{incId}/support-request'],
'IncidentSubmittedScreen': ['GET /incidents/{incId}', 'GET /incidents'],
'NavigateToDeliveryScreen': ['GET /assignments/{id}/delivery'],
'DeliveryArrivalScreen': ['POST /assignments/{id}/delivery/arrival', 'POST /assignments/{id}/delivery/arrival-photos'],
'UnloadingScreen': ['POST /assignments/{id}/delivery/unloading', 'POST /assignments/{id}/delivery/returnables'],
'ReceiverPodScreen': ['POST /assignments/{id}/delivery/receiver', 'POST /assignments/{id}/delivery/otp/send', 'POST /assignments/{id}/delivery/otp/verify', 'POST /assignments/{id}/delivery/signature', 'POST /assignments/{id}/delivery/photos'],
'DeliveryOutcomeScreen': ['POST /assignments/{id}/delivery/outcome'],
'PodSubmitScreen': ['POST /assignments/{id}/pod', 'GET /assignments/{id}/pod', 'POST /assignments/{id}/pod/additional-evidence'],
'DeliveryCompletedScreen': ['GET /assignments/{id}/pod', 'GET /assignments/{id}/pod/pdf'],
'PostTripInspectionScreen': ['POST /assignments/{id}/post-trip-inspection', 'POST /assignments/{id}/return-condition', 'POST /assignments/{id}/maintenance-report'],
'CloseOutScreen': ['POST /assignments/{id}/close-out', 'GET /assignments/{id}/close-out-status'],
'TripCompletionScreen': ['GET /assignments/{id}/completion-summary'], 'DeliveredPodScreen': ['GET /assignments/{id}/delivered-cargo'], 'DriverRatingScreen': ['GET /assignments/{id}/rating'],
'TripAllowancesScreen': ['GET /earnings/summary', 'GET /earnings/trips', 'GET /earnings/trips/{assignmentId}', 'GET /allowances'],
'AdvanceRequestScreen': ['POST /advances', 'GET /advances', 'POST /reimbursements', 'POST /settlements/request'],
'PaymentHistoryScreen': ['GET /payments/pending', 'GET /payments/history', 'GET /payments/{id}'],
'MessagesScreen': ['GET /conversations'],
'ChatScreen': ['GET /conversations/{id}/messages', 'POST /conversations/{id}/messages', 'POST /conversations/{id}/attachments', 'POST /conversations/{id}/read'],
'AnnouncementsScreen': ['GET /announcements', 'GET /announcements/{id}'],
'SupportScreen': ['GET /support/contacts'], 'SupportTicketsScreen': ['GET /support/tickets'],
'NewTicketScreen': ['POST /support/tickets', 'GET /master/ticket-categories', 'POST /support/tickets/{id}/attachments'],
'TicketDetailScreen': ['GET /support/tickets/{id}', 'POST /support/tickets/{id}/replies'],
'HelpCentreScreen': ['GET /help/articles', 'GET /help/videos', 'GET /help/about'], 'FaqScreen': ['GET /help/faqs'],
'SettingsScreen': ['GET /settings', 'PUT /settings', 'GET /app/version'], 'LanguageSettingsScreen': ['PUT /settings', 'PUT /driver/preferences/language'],
'NotificationPrefsScreen': ['GET /notifications/preferences', 'PUT /notifications/preferences'],
'SecuritySettingsScreen': ['PUT /security/password', 'PUT /security/pin', 'PUT /security/biometric', 'PUT /security/2fa', 'GET /sessions', 'DELETE /sessions/{id}'],
'AppPermissionsScreen': ['GET /settings/permissions', 'POST /settings/permissions'], 'PrivacyTrackingScreen': ['GET /settings/privacy', 'POST /tracking/consent'],
'TrustedDevicesScreen': ['GET /devices', 'DELETE /devices/{deviceId}', 'PUT /devices/fcm-token'],
'DiagnosticsScreen': ['GET /sync/status', 'POST /sync/retry', 'POST /diagnostics/logs'],
'LogoutScreen': ['POST /auth/logout', 'POST /account/deactivation-request'],
}
R = {(r['method'], r['path']): r for r in json.load(open('storage/tmp_docs/driver_api.json'))}
screens = collections.OrderedDict()
for d in sorted(os.listdir(LIB)):
    for f in sorted(glob.glob(os.path.join(LIB, d, '**', '*.dart'), recursive=True)):
        for c in re.findall(r'^class (\w+(?:Screen|Page))\b', open(f, encoding='utf8').read(), re.M):
            screens[c] = d
missing = [c for c in screens if c not in M]
bad = [(c, e) for c in M for e in M[c] if tuple(e.split(' ', 1)) not in R]
print('screens', len(screens), 'unmapped', missing, 'unknown endpoints', bad)

ss = getSampleStyleSheet()
code = ParagraphStyle('c', fontName='Courier', fontSize=6.5, leading=8, backColor='#f3f6fb')
sm = ParagraphStyle('s', parent=ss['Normal'], fontSize=8, leading=10)
S = [Paragraph('ASHIA Logistics - Driver App: Screens, APIs and Responses', ss['Title']),
     Paragraph('Base URL: /api/v1/driver. Auth: Bearer token (except Public). Envelope: {success, message, data} or {success:false, error:{code, message, field_errors}}. '
               'Each screen of the Flutter app (%d screens) is followed by the endpoints it calls, with name and the response captured from the running API '
               '(empty-body writes return 422 field errors; steps that need an earlier trip state return 409).' % len(screens), ss['Normal']),
     Spacer(1, 8), Paragraph('Screens, their APIs and responses', ss['Heading1'])]
cur = None; shown = {}
for c, d in screens.items():
    if d != cur:
        cur = d
        S.append(Paragraph(d.upper(), ss['Heading3']))
    S.append(Paragraph('<b>%s</b>' % c, ss['Heading4']))
    for e in M.get(c, []):
        r = R.get(tuple(e.split(' ', 1)))
        S.append(Paragraph('<b>#%d %s</b> %s &nbsp; <font color="#1765C0">[HTTP %s]</font>%s<br/>%s' % (r['n'], r['method'], escape(r['path']), r['status'], ' <font color="#888">Public</font>' if r['pub'] else '', escape(r['name'])), ss['Normal']))
        if r['n'] in shown:
            S.append(Paragraph('<i>Response: same as shown under %s</i>' % shown[r['n']], sm))
        else:
            shown[r['n']] = c
            b = json.dumps(r['body'], indent=1, ensure_ascii=False) if r['body'] is not None else '(not called - destructive)'
            S.append(Preformatted(b if len(b) < 800 else b[:800] + '\n ... (truncated)', code))
        S.append(Spacer(1, 4))
SimpleDocTemplate('ASHIA_Driver_App_API.pdf', pagesize=A4, leftMargin=30, rightMargin=30, topMargin=30, bottomMargin=30).build(S)
