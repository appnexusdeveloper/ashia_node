'use strict';
const B = require('../B');
const Mock = require('../Mock');
const P = require('./Presets');

class Part5 {

    static modules()
    {
        return {
            'users' : Part5.users(),
            'master' : Part5.master(),
            'integrations' : Part5.integrations(),
            'reports' : Part5.reports(),
            'monitoring' : Part5.monitoring(),
        };
    }

    // ───────────────────────── Step 22
    static users()
    {
        return P.mod('Users, Roles & Permissions', 'shield', {
            'system-users' : P.lst('System Users Directory', 'users', [
                'Admin Users|86|+4|users|blue', '2FA Enabled|91%|+3%|shield-check|green', 'Suspended|3|0|user-x|pink', 'Active Sessions|34|+6|monitor|yellow',
            ], {'n' : 10, 'actions' : ['Export|download', 'Add User|plus|primary']}),
            'create-user' : P.s('Create & Edit Admin Users', [
                B.form('User Details', [B.f('Full Name *', 'text', 'Samuel Ateba'), B.f('Email *', 'text', 'samuel.ateba@ashialogistics.com'), B.f('Phone', 'text', '+237 677 220 118'), B.f('Role *', 'select', 'Operations Manager', 1, ['Super Admin', 'Finance Manager', 'Operations Manager', 'Dispatcher', 'Support Lead', 'Sales Executive', 'Marketing Executive', 'Auditor']), B.f('Department', 'select', 'Operations', 1, ['Operations', 'Finance', 'Sales', 'Support']), B.f('Branch Access', 'select', 'Douala (HQ)', 1, ['All Branches', 'Douala (HQ)', 'Yaoundé']), B.f('Temporary Password', 'password', 'Ashia#2026!x'), B.f('Require 2FA', 'select', 'Yes', 1, ['Yes', 'No'])], 8, {'buttons' : ['Cancel', 'Create User']}),
                B.toggles('Account Options', [['Send welcome email', 'Credentials and setup link', true], ['Force password change', 'On first sign-in', true], ['Allow API access', 'Personal access tokens', false]], 4),
            ], 'Add a new administrator or edit an existing one', []),
            'role-management' : P.lst('Role Management', 'roles', [
                'Roles|12|+1|shield|blue', 'Custom Roles|6|+1|wrench|purple', 'Users Assigned|86|+4|users|green', 'Last Change|2 d ago|—|clock|yellow',
            ], {'actions' : ['Create Role|plus|primary']}),
            'permission-matrix' : P.s('Permission Matrix', [B.matrix('Role × Module Permissions')], 'Fine-grained access for each role', ['Reset|rotate-ccw', 'Save Changes|save|primary']),
            'access-control' : P.s('Department & Branch Access Control', [
                B.table('Access Assignments', 'access', 8, {'n' : 8}),
                B.toggles('Data Scope Rules', [['Branch managers see own branch only', 'Applies to bookings, finance, staff', true], ['Finance can see all branches', 'Read-only outside HQ', true], ['Support can view PII', 'Masked by default', false], ['Auditors read-only globally', 'Cannot export', true]], 4),
            ], 'Control what each team can see', ['Add Rule|plus|primary']),
            'login-sessions' : P.s('Login History & Active Sessions', [
                B.kpis('Active Sessions|34|+6|monitor|blue', 'Logins (24h)|412|+9%|log-in|green', 'Failed Attempts|18|+7|shield-alert|pink', 'New Devices|5|+2|smartphone|yellow'),
                B.table('Login History', 'sessions', 12, {'n' : 8, 'filters' : true}),
            ], 'Who is signed in, from where', ['Revoke All Sessions|log-out|primary']),
            'security-audit' : P.s('Security Events & Audit Logs', [
                B.kpis('Events (24h)|1,284|+11%|activity|blue', 'High Severity|6|+2|siren|pink', 'Policy Changes|3|0|settings|yellow', 'Blocked IPs|14|+3|ban|purple'),
                B.table('Audit Log', 'audit_logs', 12, {'n' : 10, 'filters' : true, 'export' : true}),
            ], 'Tamper-evident audit of sensitive actions', ['Export Log|download|primary']),
            'security-policies' : P.s('Security Policies & 2FA Configuration', [
                B.toggles('Authentication', [['Require 2FA for all admins', 'TOTP or e-mail code', true], ['Remember device for 30 days', 'Trusted devices', true], ['Allow Microsoft SSO', 'Azure AD tenant', true], ['Block weak passwords', 'Min. 8 chars, mixed', true]], 6),
                B.form('Session & Password Policy', [B.f('Session Timeout (min)', 'number', '30'), B.f('Max Failed Attempts', 'number', '5'), B.f('Password Expiry (days)', 'number', '90'), B.f('Lockout Duration (min)', 'number', '15'), B.f('IP Allow-list', 'textarea', '196.200.14.0/24\\n41.202.207.0/24', 2)], 6, {'buttons' : ['Reset', 'Save Policy']}),
            ], 'Authentication and session rules', []),
        }, 'blue');
    }

    // ───────────────────────── Step 23
    static master()
    {
        return P.mod('Master Data & Configuration', 'settings-2', {
            'service-categories' : P.lst('Service Category Configuration', 'services', [
                'Services|8|0|layers|blue', 'Active|7|0|check-circle|green', 'Mobile Enabled|6|0|smartphone|purple', 'Tax Rules|3|0|percent|yellow',
            ], {'actions' : ['Add Service|plus|primary']}),
            'cargo-types' : P.lst('Cargo Type & Classification', 'cargo', [
                'Cargo Types|24|+2|package|blue', 'Hazardous|5|0|flame|pink', 'Temperature-controlled|4|0|snowflake|sky', 'Special Permit|6|0|file-check|yellow',
            ], {'actions' : ['Add Cargo Type|plus|primary']}),
            'vehicle-types' : P.lst('Vehicle Type & Capacity Configuration', 'vehicle_types', [
                'Vehicle Types|14|+1|truck|blue', 'Max Payload|45 t|—|weight|purple', 'Avg. Base Rate|$3.2 / km|+2%|coins|yellow', 'Active|13|0|check-circle|green',
            ], {'actions' : ['Add Vehicle Type|plus|primary']}),
            'geography' : P.lst('Country, State & City Management', 'geo', [
                'Countries|9|+1|flag|blue', 'Regions|42|+3|map|purple', 'Cities|486|+12|map-pin|yellow', 'Hubs|28|+2|warehouse|green',
            ], {'n' : 10, 'actions' : ['Add Location|plus|primary']}),
            'currencies' : P.s('Currency & Exchange Rate Management', [
                B.kpis('Base Currency|XAF|—|coins|yellow', 'Active Currencies|5|0|banknote|blue', 'Last Rate Update|3 h ago|—|refresh-cw|green', 'Auto-update|On|—|zap|purple'),
                B.table('Currencies', 'currencies', 8, {'search' : false}),
                B.chart('XAF / USD (30 days)', 'line', 4, {'series' : ['XAF per USD'], 'base' : 606, 'var' : 5, 'h' : 200}),
            ], 'Multi-currency settings and daily rates', ['Update Rates|refresh-cw|primary']),
            'partner-options' : P.s('Partner Options by Country', [], 'Business types and KYC document types per country'),
            'country-partners' : P.s('Country Partner Availability', [], 'Which partners are available in each country, for which services and modes'),
            'tax-vat' : P.lst('Tax & VAT Configuration', 'taxes', [
                'Tax Rules|6|0|percent|blue', 'Default VAT|19.25%|—|receipt|yellow', 'Exempt Services|2|0|badge-check|green', 'Jurisdictions|4|0|globe|purple',
            ], {'actions' : ['Add Tax Rule|plus|primary']}),
            'document-rules' : P.lst('Document Type & Compliance Rules', 'doctypes', [
                'Document Types|18|+1|file-text|blue', 'Mandatory|12|0|asterisk|pink', 'Expiry-tracked|14|0|calendar-clock|yellow', 'Reminders|3|0|bell|green',
            ], {'actions' : ['Add Document Type|plus|primary']}),
            'notification-config' : P.s('Notification & Email Configuration', [
                B.toggles('Events', [['Shipment status change', 'Email + Push', true], ['Invoice issued', 'Email', true], ['Payment received', 'Email + SMS', true], ['Document expiring', 'Email', true], ['Driver assigned', 'Push', false], ['Daily executive digest', 'Email · 07:00', true]], 6),
                B.form('Email Settings', [B.f('From Name', 'text', 'ASHIA Logistics'), B.f('From Email', 'text', 'no-reply@ashialogistics.com'), B.f('Reply-to', 'text', 'support@ashialogistics.com'), B.f('Footer', 'textarea', '© 2026 ASHIA Logistics. All rights reserved.', 1)], 6, {'cols' : 1, 'buttons' : ['Send Test', 'Save']}),
            ], 'Control what notifications are sent and how', []),
            'push-notifications' : P.s('Push Notifications (FCM)', [], 'Connect Firebase Cloud Messaging, see registered app devices and send a test push', []),
            'language-translation' : P.s('Language & Translation Management', [
                B.table('Languages', 'languages', 12, {'search' : false}),
                B.form('Edit Translation', [B.f('Key', 'text', 'shipment.status.in_transit'), B.f('English', 'text', 'In Transit'), B.f('Français', 'text', 'En transit'), B.f('العربية (RTL)', 'text', 'قيد النقل')], 7, {'cols' : 2, 'buttons' : ['Import CSV', 'Save']}),
                B.toggles('RTL', [['Enable Arabic RTL layout', 'Mirror navigation and tables', true], ['Auto-detect browser language', '', true]], 5),
            ], 'English, French and Arabic (RTL)', ['Add Language|plus|primary']),
            'system-settings' : P.s('System General Settings & Business Rules', [
                B.form('General', [B.f('Company Name', 'text', 'ASHIA Logistics'), B.f('Default Currency', 'select', 'XAF', 1, ['XAF', 'USD', 'EUR']), B.f('Time Zone', 'select', 'Africa/Douala (WAT)', 1, ['Africa/Douala (WAT)', 'UTC']), B.f('Date Format', 'select', 'DD/MM/YYYY', 1, ['DD/MM/YYYY', 'MM/DD/YYYY']), B.f('Default Language', 'select', 'English', 1, ['English', 'Français', 'العربية']), B.f('Fiscal Year Start', 'select', 'January', 1, ['January', 'July'])], 7, {'buttons' : ['Reset', 'Save Settings']}),
                B.toggles('Business Rules', [['Auto-approve bookings under $1,000', 'For verified customers', true], ['Require POD for invoicing', '', true], ['Allow partial payments', '', true], ['Auto-assign nearest driver', 'Experimental', false]], 5),
            ], 'Global platform configuration', []),
        }, 'purple');
    }

    // ───────────────────────── Step 24
    static integrations()
    {
        return P.mod('Integrations & API', 'plug', {
            'integration-overview' : P.s('Integration Overview Dashboard', [
                B.kpis('Connected|14|+1|plug|green', 'Degraded|1|0|alert-triangle|yellow', 'API Calls (24h)|1.8M|+9%|activity|blue', 'Error Rate|0.4%|−0.1%|bug|pink'),
                B.cards('Integrations', B.ci('map|Google Maps|Maps & geocoding|Connected|120 ms', 'satellite|Traccar GPS|Vehicle tracking|Connected|86 ms', 'smartphone|Orange Money|Payments|Connected|240 ms', 'message-square|Twilio SMS|SMS gateway|Degraded|610 ms', 'mail|SendGrid|Email delivery|Connected|140 ms', 'bell|Firebase Push|Mobile push|Connected|95 ms', 'package|DHL API|External carrier|Connected|310 ms', 'ship|Maersk API|External carrier|Connected|280 ms'), 12, 4),
                B.table('Health', 'integrations_list', 12, {'n' : 8, 'search' : false}),
            ], 'Status of every connected service', ['Add Integration|plus|primary']),
            'maps-gps' : P.s('Maps & GPS Provider Configuration', [
                B.form('Provider Settings', [B.f('Maps Provider', 'select', 'Google Maps', 1, ['Google Maps', 'Mapbox', 'OpenStreetMap']), B.f('API Key', 'password', 'AIzaSyXXXXXXXXXXXX'), B.f('GPS Provider', 'select', 'Traccar', 1, ['Traccar', 'Teltonika', 'Wialon']), B.f('Update Interval (s)', 'number', '30'), B.f('Geofence Radius (m)', 'number', '250')], 7, {'buttons' : ['Test Connection', 'Save']}),
                B.chart('Requests (24h)', 'line', 5, {'series' : ['Maps', 'GPS'], 'base' : 900, 'var' : 200}),
            ], 'Maps, geocoding and GPS tracking sources', []),
            'payment-integration' : P.lst('Payment Gateway Integration', 'gateways', [
                'Providers|5|0|plug|blue', 'Success|97.2%|+0.4%|check-circle|green', 'Webhooks|Healthy|—|zap|yellow', 'Sandbox|2|0|flask-conical|purple',
            ], {'actions' : ['Add Provider|plus|primary']}),
            'messaging-integration' : P.s('SMS, Email & Push Provider Integration', [
                B.cards('Providers', B.ci('message-square|Twilio SMS|Primary SMS|Degraded|98.1%', 'message-square|Orange SMS API|Fallback SMS|Connected|99.0%', 'mail|SendGrid|Primary email|Connected|99.6%', 'bell|Firebase Cloud Messaging|Push|Connected|99.2%'), 12, 4),
                B.form('Twilio SMS', [B.f('Account SID', 'text', 'ACxxxxxxxxxxxxxxxx'), B.f('Auth Token', 'password', 'xxxxxxxxxx'), B.f('Sender ID', 'text', 'ASHIA'), B.f('Fallback Provider', 'select', 'Orange SMS API', 1, ['None', 'Orange SMS API'])], 12, {'buttons' : ['Send Test SMS', 'Save']}),
            ], 'Messaging channels and fallbacks', []),
            'carrier-api' : P.s('External Carrier & Logistics API Integration', [
                B.cards('Carrier APIs', B.ci('package|DHL Express|Rates & tracking|Connected|310 ms', 'ship|Maersk|Booking & tracking|Connected|280 ms', 'plane|Ethiopian Cargo|Air waybills|Connected|420 ms', 'truck|Bolloré Logistics|Customs docs|Pending|—'), 12, 4),
                B.table('Recent API Calls', 'webhooks', 12, {'n' : 6}),
            ], 'Connect to external carriers for rates and tracking', ['Add Carrier|plus|primary']),
            'api-keys' : P.lst('API Keys & Developer Access', 'apikeys', [
                'Active Keys|12|+1|key|blue', 'Calls (24h)|1.8M|+9%|activity|green', 'Rate-limited|3|+1|gauge|yellow', 'Revoked|2|0|ban|pink',
            ], {'actions' : ['Generate Key|plus|primary']}),
            'webhooks' : P.s('Webhooks & Event Monitoring', [
                B.kpis('Endpoints|18|+2|webhook|blue', 'Delivered (24h)|48,210|+8%|check-circle|green', 'Failed|112|+14|x-circle|pink', 'Avg. Latency|180 ms|−12|timer|yellow'),
                B.table('Webhook Endpoints', 'webhooks', 12, {'n' : 8}),
            ], 'Outgoing events and delivery health', ['Add Endpoint|plus|primary']),
        }, 'purple');
    }

    // ───────────────────────── Step 20
    static reports()
    {
        return P.mod('Reports & Analytics', 'bar-chart-3', {
            'analytics-dashboard' : P.s('Enterprise Analytics Dashboard', [
                B.kpis('Shipments|8,642|+12.6%|truck|blue', 'Revenue|$1.28M|+18.9%|coins|yellow', 'On-time|96.7%|+2.4%|clock|green', 'Gross Margin|34.1%|+2.1%|percent|purple', 'CSAT|4.7|+0.2|smile|pink'),
                B.chart('Performance Overview', 'line', 8, {'series' : ['Shipments', 'Bookings'], 'labels' : Mock.days(8)}),
                B.chart('Revenue Mix', 'donut', 4, {'items' : P.donut({'Road' : 42, 'International' : 24, 'Air' : 14, 'Sea' : 12, 'WH' : 8}), 'sub' : '$1.28M'}),
                B.table('Scheduled Reports', 'reports', 12, {'n' : 6}),
            ], 'Cross-functional business intelligence', ['Export|download|primary']),
            'shipment-reports' : P.s('Shipment & Delivery Reports', [
                B.kpis('Delivered|3,612|+14%|check-circle|green', 'On-time %|96.7%|+2.4%|clock|blue', 'Avg. Transit|2.4 d|−0.3|timer|yellow', 'Failed Deliveries|43|−9%|x-circle|pink'),
                B.chart('Deliveries by Day', 'bar', 7, {'labels' : Mock.days(8), 'series' : ['Delivered', 'Delayed'], 'n' : 8, 'base' : 120, 'var' : 40}),
                B.chart('Delay Reasons', 'donut', 5, {'items' : P.donut({'Border queue' : 34, 'Vehicle issue' : 24, 'Road closure' : 18, 'Customs' : 14, 'Other' : 10}), 'sub' : '184'}),
                B.table('Delivery Report', 'shipments', 12, {'n' : 8, 'export' : true}),
            ], 'Delivery performance by period, route and branch', ['Export|download|primary']),
            'revenue-reports' : P.s('Revenue & Profit Reports', [
                B.kpis('Revenue|$1.28M|+18.9%|coins|yellow', 'Cost of Service|$846k|+6%|credit-card|pink', 'Gross Profit|$438k|+26.4%|trending-up|green', 'Margin|34.1%|+2.1%|percent|blue'),
                B.chart('Revenue vs Profit', 'bar', 8, {'labels' : Mock.months(11), 'series' : ['Revenue', 'Profit'], 'n' : 11, 'base' : 100, 'var' : 20}),
                B.table('By Service', 'revenue_lines', 4, {'search' : false}),
            ], 'Profitability across services and customers', ['Export|download|primary']),
            'customer-reports' : P.s('Customer Analytics Report', [
                B.kpis('Customers|12,486|+8.2%|users|blue', 'Retention|91.4%|+1.2%|heart|green', 'Churn|3.1%|−0.4%|user-minus|pink', 'LTV|$12.4k|+6%|coins|yellow'),
                B.chart('Cohort Retention', 'line', 12, {'series' : ['Cohort A', 'Cohort B', 'Cohort C'], 'base' : 90, 'var' : 5, 'n' : 8}),
                B.table('Top Customers', 'customer_analytics', 12, {'n' : 8}),
            ], 'Segmentation, retention and value', ['Export|download|primary']),
            'driver-transporter-analytics' : P.s('Transporter & Driver Analytics', [
                B.table('Drivers', 'driver_analytics', 6, {'n' : 8}),
                B.table('Transporters', 'perf_transporter', 6, {'n' : 8}),
            ], 'Utilisation, quality and cost by partner', ['Export|download|primary']),
            'fleet-reports' : P.s('Fleet Utilization Reports', [
                B.kpis('Utilisation|84.5%|+4.9%|gauge|green', 'Idle|11.2%|−1.8%|pause|yellow', 'Downtime|4.3%|−0.4%|wrench|pink', 'Cost / km|$0.42|−2.3%|coins|blue'),
                B.chart('Utilisation by Type', 'bar', 7, {'labels' : ['Flatbed', 'Reefer', 'Tanker', 'Box', 'Container'], 'series' : ['Utilisation %'], 'n' : 5, 'base' : 82, 'var' : 8}),
                B.table('Vehicle Report', 'vehicles', 5, {'n' : 6, 'search' : false}),
            ], 'How efficiently vehicles are used', ['Export|download|primary']),
            'branch-reports' : P.s('Branch Performance Reports', [
                B.chart('Revenue by Branch', 'hbar', 5, {'items' : P.donut({'Douala' : 486, 'Yaoundé' : 282, 'Bafoussam' : 165, 'Garoua' : 72, 'Ngaoundéré' : 69})}),
                B.table('Branch Scorecard', 'targets', 7, {'n' : 7}),
            ], 'Scorecard comparing branches', ['Export|download|primary']),
            'tax-reports' : P.s('Financial & Tax Reports', [
                B.cards('Report Library', B.ci('file-text|VAT Return|Monthly · Cameroon|Ready|PDF', 'file-text|Withholding Tax|Monthly|Ready|PDF', 'file-text|Income Statement|Quarterly|Ready|XLSX', 'file-text|Balance Sheet|Quarterly|Ready|XLSX', 'file-text|Customs Duties|Monthly|Pending|PDF', 'file-text|Audit Pack|Annual|Draft|ZIP'), 12, 3),
                B.table('Generated Reports', 'reports', 12, {'n' : 6}),
            ], 'Statutory and management reports', ['Generate|plus|primary']),
            'report-builder' : P.s('Custom Report Builder & Export', [B.builder('Build a Report')], 'Pick fields, filters and format', ['Save Template|save', 'Run Report|play|primary']),
        }, 'blue');
    }

    static monitoring()
    {
        return P.mod('System Monitoring', 'activity', {
            'system-health' : P.s('System Health, Server & Background Jobs', [
                B.kpis('Uptime (30d)|99.98%|+0.01%|server|green', 'CPU|42%|+6%|cpu|blue', 'Memory|61%|+3%|memory-stick|purple', 'Queue Backlog|128|−34|list|yellow', 'Failed Jobs|3|+1|bug|pink'),
                B.chart('Server Load', 'line', 7, {'series' : ['CPU %', 'Memory %'], 'base' : 50, 'var' : 12}),
                B.chart('Requests / min', 'bar', 5, {'series' : ['Requests'], 'n' : 8, 'base' : 900, 'var' : 200}),
                B.table('Background Jobs', 'jobs', 12, {'n' : 8}),
            ], 'Infrastructure and queue health', ['Refresh|refresh-cw|primary']),
            'backup-maintenance' : P.s('Backup, Recovery & Maintenance Management', [
                B.kpis('Last Backup|2 h ago|—|database-backup|green', 'Backups Retained|30|0|archive|blue', 'Restore Test|Passed|—|check-circle|purple'),
                B.table('Backups', 'backups', 8, {'n' : 8}),
                B.toggles('Maintenance', [['Maintenance mode', 'Show banner to users', false], ['Nightly backup · 02:00', 'Full + incremental', true], ['Off-site replication', 'AWS S3 af-south-1', true]], 4),
            ], 'Protect data and plan downtime', ['Run Backup Now|database-backup|primary']),
            'ui-states' : P.s('UI States Library', [B.states()], 'Empty, loading, error and permission-denied patterns used across the portal', []),
        }, 'purple');
    }
}

module.exports = Part5;
