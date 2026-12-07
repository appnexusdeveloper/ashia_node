'use strict';

const B = require('../B');
const Presets = require('./Presets');
// Mock is required lazily (ported by another agent; pure functions only used here).
const Mock = () => require('../Mock');

class Part1 extends Presets {

    static modules()
    {
        return {
            'dashboard' : Part1.dashboard(),
            'global-ops' : Part1.globalOps(),
            'shipments' : Part1.shipments(),
            'customers' : Part1.customers(),
        };
    }

    // ───────────────────────── Step 2 – Executive dashboards
    static dashboard()
    {
        const svc = Part1.donut({'Road Freight' : 56, 'International Freight' : 18, 'Air Freight' : 12, 'Sea Freight' : 8, 'Warehousing' : 6});
        return Part1.mod('Executive Dashboard', 'layout-dashboard', {
            'enterprise-overview' : Part1.s('Executive Overview Dashboard', [{'t' : 'executive', 'span' : 12}], 'Real-time business performance and operational summary', []),
            'revenue-financial' : Part1.s('Revenue & Financial Performance', [
                B.kpis('Total Revenue|$1,284,320|+18.9%|coins|yellow', 'Gross Profit|$438,110|+26.4%|trending-up|green', 'Receivables|$212,480|−3.1%|receipt|pink', 'Collections (30d)|$1,071,840|+11.2%|wallet|blue', 'Operating Cost|$846,210|+6.4%|credit-card|purple', 'Net Margin|18.7%|+2.1%|percent|sky'),
                B.chart('Revenue vs Cost (12 months)', 'line', 8, {'labels' : Mock().months(11), 'series' : ['Revenue', 'Cost'], 'base' : 95, 'var' : 18, 'n' : 11}),
                B.chart('Revenue by Service', 'donut', 4, {'items' : svc, 'sub' : '$1.28M'}),
                B.bars('Revenue by Branch (USD)', B.barItems('Douala (HQ)|$486,320|92', 'Yaoundé|$282,150|58', 'Bafoussam|$164,900|34', 'Garoua|$72,140|16', 'Ngaoundéré|$68,760|14'), 5),
                B.table('Recent Invoices', 'invoices', 7, {'n' : 6, 'search' : false}),
            ], 'Revenue, margin, receivables and cash-flow performance', ['Export PDF|download', 'Schedule Report|calendar|primary']),
            'shipment-booking-analytics' : Part1.s('Shipment & Booking Analytics', [
                B.kpis('Total Shipments|8,642|+12.6%|truck|blue', 'Total Bookings|9,128|+14.2%|calendar-check|green', 'Conversion Rate|94.7%|+1.8%|repeat|yellow', 'Avg. Delivery Time|2.4 days|−0.3|timer|purple', 'Cancellation Rate|3.2%|−0.6%|ban|pink'),
                B.chart('Shipment Trend', 'line', 8, {'labels' : Mock().days(8)}),
                B.chart('Shipments by Status', 'donut', 4, {'items' : Part1.donut({'In Transit' : 4762, 'Delivered' : 3612, 'Delayed' : 184, 'At Risk' : 96}), 'sub' : '8,654'}),
                B.chart('Bookings by Service (weekly)', 'bar', 6, {'labels' : ['W1', 'W2', 'W3', 'W4', 'W5', 'W6'], 'series' : ['Road', 'International', 'Air'], 'n' : 6, 'base' : 300, 'var' : 90}),
                B.chart('Top Routes by Volume', 'hbar', 6, {'items' : Part1.donut({'Douala → Yaoundé' : 1840, 'Douala → N\'Djamena' : 1120, 'Yaoundé → Libreville' : 880, 'Douala → Bangui' : 640, 'Kribi → Brazzaville' : 420})}),
            ], 'Volumes, conversion and route-level insights', ['This Month|calendar', 'Export|download|primary']),
            'fleet-performance' : Part1.s('Fleet & Vehicle Performance', [
                B.kpis('Active Vehicles|2,346|+6.8%|truck|purple', 'Utilisation|84.5%|+4.9%|gauge|green', 'In Maintenance|141|+9|wrench|yellow', 'Fuel Cost / km|$0.42|−2.3%|fuel|pink', 'Idle Vehicles|198|−12|pause-circle|sky'),
                B.chart('Fleet Utilisation (%)', 'line', 7, {'series' : ['Utilisation'], 'base' : 82, 'var' : 6}),
                B.chart('Fleet by Type', 'donut', 5, {'items' : Part1.donut({'Flatbed' : 880, 'Reefer' : 310, 'Tanker' : 260, 'Box Truck' : 640, 'Container' : 256}), 'sub' : '2,346'}),
                B.table('Top Utilised Vehicles', 'vehicles', 12, {'n' : 6}),
            ], 'Utilisation, maintenance load and fuel efficiency', ['Fleet Report|download|primary']),
            'driver-transporter-performance' : Part1.s('Driver & Transporter Performance', [
                B.kpis('Active Drivers|3,892|+7.5%|user|blue', 'Active Transporters|412|+5.1%|building-2|pink', 'Avg. Driver Rating|4.6 / 5|+0.1|star|yellow', 'On-time Rate|96.7%|+2.4%|clock|green'),
                B.table('Top Drivers', 'driver_analytics', 6, {'n' : 6, 'search' : false}),
                B.table('Top Transporters', 'perf_transporter', 6, {'n' : 6, 'search' : false}),
                B.chart('On-time Performance Trend', 'line', 12, {'series' : ['Drivers', 'Transporters'], 'base' : 92, 'var' : 4}),
            ], 'Rankings and quality indicators for drivers and fleet partners', ['Export|download|primary']),
            'customer-analytics' : Part1.s('Customer Analytics', [
                B.kpis('Total Customers|12,486|+8.2%|users|blue', 'Corporate Accounts|1,204|+5.6%|building|purple', 'Retention Rate|91.4%|+1.2%|heart|green', 'Avg. Revenue / Customer|$2,860|+7.8%|coins|yellow', 'NPS|62|+4|smile|sky'),
                B.chart('New vs Returning Customers', 'bar', 7, {'labels' : Mock().months(8), 'series' : ['New', 'Returning'], 'n' : 8, 'base' : 420, 'var' : 100}),
                B.chart('Customer Segments', 'donut', 5, {'items' : Part1.donut({'Enterprise' : 22, 'SME' : 44, 'Key Account' : 14, 'Individual' : 20}), 'sub' : '12,486'}),
                B.table('Top Customers by Revenue', 'customer_analytics', 12, {'n' : 6}),
            ], 'Customer growth, segmentation and lifetime value', ['Export|download|primary']),
            'branch-regional' : Part1.s('Branch & Regional Performance', [
                B.kpis('Active Branches|18|+2|map-pin|blue', 'Regions|6|0|globe|purple', 'Top Branch|Douala (HQ)|$486k|trophy|yellow', 'Target Achievement|96.2%|+3.4%|target|green'),
                B.map('Branch Footprint', 7),
                B.bars('Target Achievement', B.barItems('Douala (HQ)|112%|100', 'Yaoundé|104%|92', 'Bafoussam|96%|84', 'Garoua|81%|68', 'Ngaoundéré|74%|60'), 5),
                B.table('Branch Performance (Top 5)', 'branches', 12, {'n' : 5}),
            ], 'Performance across branches and regions', ['Export|download|primary']),
            'business-alerts' : Part1.s('Business Alerts & Executive Notifications', [
                B.kpis('Critical Alerts|7|+2|alert-triangle|pink', 'Warnings|23|−4|alert-circle|yellow', 'Approvals Waiting|18|+3|check-square|blue', 'Resolved Today|41|+9|check-circle|green'),
                B.alerts('Live Alerts', [
                    ['Shipment Delay Alert', 'TRP-78532 (Douala → Libreville) delayed by 4 hours.', '10 mins ago', 'red', 'alert-triangle'],
                    ['Vehicle Maintenance Due', '14 vehicles are due for scheduled maintenance.', '35 mins ago', 'amber', 'wrench'],
                    ['New Transporter Onboarded', 'Equatorial Cargo SA has been approved and activated.', '1 hour ago', 'blue', 'info'],
                    ['Compliance Update', 'Insurance documents for 26 vehicles verified.', '3 hours ago', 'green', 'check-circle'],
                    ['Credit Limit Breach', 'ABC Industries exceeded 96% of credit limit.', '5 hours ago', 'red', 'credit-card'],
                    ['Payment Gateway Degraded', 'Orange Money success rate dropped to 91%.', 'Yesterday', 'amber', 'zap'],
                ], 7),
                B.table('Pending Executive Approvals', 'approvals', 5, {'n' : 6, 'search' : false}),
            ], 'Everything that needs executive attention', ['Mark All Read|check|primary']),
        }, 'blue');
    }

    // ───────────────────────── Step 3 – Global operations
    static globalOps()
    {
        return Part1.mod('Global Operations', 'globe', {
            'global-overview' : Part1.s('Global Shipment Overview', [
                B.kpis('In Transit|4,762|+9.1%|truck|blue', 'Delivered|3,612|+14.2%|check-circle|green', 'Delayed|184|−8.0%|alert-triangle|pink', 'At Risk|96|+4|clock|yellow', 'Countries Active|9|0|globe|purple'),
                B.map('Live Operations Map', 8),
                B.chart('Shipments by Country', 'hbar', 4, {'items' : Part1.donut({'Cameroon' : 5210, 'Gabon' : 1120, 'Chad' : 880, 'CAR' : 620, 'Congo' : 540}), 'h' : 330}),
                B.table('Active Shipments', 'shipments', 12, {'n' : 8}),
            ], 'Worldwide view of every shipment in motion', ['Refresh|refresh-cw', 'Export|download|primary']),
            'live-tracking' : Part1.s('Live Shipment Tracking Map', [
                B.map('Live Fleet Map', 9, {'h' : 560, 'live' : true}),
                B.alerts('Shipments Near You', [
                    ['TRP-78532', 'Douala → Libreville · 68% · ETA 14:20', 'Live', 'blue', 'truck'],
                    ['TRP-78501', 'Yaoundé → N\'Djamena · border queue', '12 min', 'amber', 'truck'],
                    ['TRP-78476', 'Douala → Bangui · on schedule', '3 min', 'green', 'truck'],
                    ['TRP-78455', 'Douala → Bafoussam · delayed 4h', '1 min', 'red', 'truck'],
                    ['TRP-78441', 'Kribi → Brazzaville · loading', '9 min', 'blue', 'truck'],
                ], 3),
            ], 'Real-time vehicle and shipment positions', ['Filters|filter', 'Full Screen|maximize|primary']),
            'delayed-at-risk' : Part1.lst('Delayed & At-Risk Shipments', 'delayed', [
                'Delayed|184|−8.0%|alert-triangle|pink', 'At Risk|96|+4|clock|yellow', 'Avg. Delay|5h 40m|−22m|timer|purple', 'Penalty Exposure|$18,420|+6%|coins|blue',
            ], {'desc' : 'Shipments that need intervention to meet their ETA', 'actions' : ['Notify Customers|bell', 'Reassign|shuffle|primary']}),
            'exceptions' : Part1.lst('Shipment Exception Management', 'exceptions', [
                'Open Exceptions|47|+5|alert-circle|pink', 'Critical|9|+2|siren|red', 'Resolved (7d)|132|+18|check-circle|green', 'Avg. Resolution|6.2 h|−0.8h|timer|blue',
            ], {'desc' : 'Damage, route deviation, missing documents and other incidents', 'actions' : ['Export|download', 'Log Exception|plus|primary']}),
        });
    }

    static shipments()
    {
        // Rendered by views/screens/shipments.ejs from the database (/admin/shipments-api); no sample blocks here.
        return Part1.mod('Shipments Management', 'package', {
            'all-shipments' : Part1.s('All Shipments Management', [], 'Search, filter and manage every shipment'),
            'shipment-details' : Part1.s('Shipment Details & Lifecycle', [], 'Complete lifecycle of a single shipment'),
            'cancelled-failed' : Part1.s('Cancelled & Failed Shipments', [], 'Analyse why shipments were cancelled or failed'),
            'activity-audit' : Part1.s('Shipment Activity & Audit Timeline', [], 'Full audit trail of every action on every shipment'),
        });
    }

    // ───────────────────────── Step 4 – Customers
    static customers()
    {
        return Part1.mod('Customers & Corporate', 'users', {
            'customer-app-requests' : Part1.s('Customer App Requests', [], 'Contacts, data requests, service requests, route requests, delivery issues and corporate users saved from the Customer App'),
            'customer-directory' : Part1.lst('Customer Directory', 'customers', [
                'Total Customers|12,486|+8.2%|users|blue', 'Active|11,204|+6.1%|user-check|green', 'New (30d)|482|+14%|user-plus|yellow', 'KYC Pending|126|−9|shield-alert|pink',
            ], {'n' : 12, 'tabs' : ['All', 'Individual', 'Corporate', 'Suspended'], 'desc' : 'Individual and business customers', 'actions' : ['Import|upload', 'Add Customer|plus|primary']}),
            'customer-profile' : Part1.s('Individual Customer Profile', [
                B.profile({'avatar' : 'AN', 'title' : 'Amina Nkomo', 'sub' : 'CUS-10482 · Individual · Joined Mar 2025', 'badges' : [['Active', 'green'], ['KYC Verified', 'blue']], 'meta' : [['Phone', '+237 677 220 118'], ['Email', 'amina.nkomo@mail.cm'], ['City', 'Douala'], ['Total Spend', '$8,420']], 'actions' : ['Message|message-square', 'Suspend|ban', 'Edit|edit|primary']}),
                B.tabs(['Overview', 'Shipments', 'Payments', 'Documents', 'Activity']),
                B.kpis('Shipments|42|+6|truck|blue', 'Total Spend|$8,420|+12%|coins|yellow', 'Avg. Order|$200|+4%|receipt|purple', 'Rating Given|4.7|+0.1|star|green'),
                B.info('Contact & Address', B.pairs({'Address' : 'Rue Joss, Bonanjo, Douala', 'Preferred Language' : 'Français', 'Alt. Phone' : '+237 655 441 902', 'Notification' : 'SMS + Push'}), 4),
                B.info('Account', B.pairs({'Customer ID' : 'CUS-10482', 'Wallet Balance' : '$120.00', 'Payment Terms' : 'Prepaid', 'Credit Limit' : '—'}), 4),
                B.timeline('Recent Activity', B.tl('Booked shipment BKG-92128|Douala → Yaoundé · Road Freight|Today|blue', 'Payment received|$212.00 via Orange Money|Yesterday|green', 'Shipment delivered|TRP-78120|Nov 04|green', 'Profile updated|Address changed|Oct 28|amber'), 4),
                B.table('Recent Shipments', 'shipments_recent', 12, {'n' : 5, 'search' : false}),
            ], 'Individual customer account view', []),
            'corporate-directory' : Part1.lst('Corporate Customer Directory', 'corporates', [
                'Corporate Accounts|1,204|+5.6%|building|purple', 'Credit Exposure|$3.2M|+4%|credit-card|yellow', 'Overdue Accounts|38|−6|alert-circle|pink', 'Key Accounts|64|+3|star|blue',
            ], {'n' : 10, 'desc' : 'Business accounts, credit and account managers', 'actions' : ['Export|download', 'New Corporate Account|plus|primary']}),
            'corporate-details' : Part1.s('Corporate Account Details', [
                B.profile({'avatar' : 'DT', 'title' : 'Douala Trading Ltd.', 'sub' : 'CRP-30090 · Manufacturing · Douala, Cameroon', 'badges' : [['Active', 'green'], ['Key Account', 'blue']], 'meta' : [['Account Manager', 'Linda Ngono'], ['Credit Limit', '$250,000'], ['Payment Terms', 'Net 30'], ['Since', 'Jan 2023']], 'actions' : ['Statement|file-text', 'Contract|file-signature', 'Edit|edit|primary']}),
                B.tabs(['Overview', 'Contacts', 'Contracts', 'Shipments', 'Invoices', 'Documents']),
                B.kpis('Shipments (YTD)|1,284|+18%|truck|blue', 'Revenue (YTD)|$482,100|+22%|coins|yellow', 'Outstanding|$34,200|−8%|receipt|pink', 'On-time Rate|97.2%|+1.1%|clock|green'),
                B.chart('Monthly Shipments', 'bar', 7, {'series' : ['Shipments'], 'labels' : Mock().months(10), 'n' : 10, 'base' : 120, 'var' : 30}),
                B.info('Company Details', B.pairs({'Legal Name' : 'Douala Trading Ltd.', 'RCCM' : 'RC/DLA/2019/B/2231', 'Tax ID' : 'M041900012345R', 'Industry' : 'Manufacturing', 'Billing Email' : 'accounts@doualatrading.cm'}), 5),
                B.table('Contacts', 'customers', 12, {'n' : 4, 'search' : false}),
            ], 'Full business account view', []),
            'kyc-verification' : Part1.lst('Customer KYC & Verification', 'cust_kyc', [
                'Pending Review|126|−9|clock|yellow', 'Verified (30d)|482|+14%|shield-check|green', 'Rejected|18|+2|shield-x|pink', 'Avg. Review Time|4.2 h|−0.6h|timer|blue',
            ], {'desc' : 'Review identity and business documents', 'actions' : ['Bulk Verify|check-check', 'Review Queue|list-checks|primary']}),
            'documents-compliance' : Part1.s('Customer Documents & Compliance', [
                B.kpis('Documents|18,420|+6%|file-text|blue', 'Expiring (30d)|214|+12|calendar-clock|yellow', 'Expired|58|−4|file-x|pink', 'Compliance Rate|96.8%|+0.9%|shield-check|green'),
                B.docs('Pending Verification', B.di('Trade Licence – Afrimart SA|Uploaded 2h ago|Pending', 'Tax Certificate – ABC Industries|Uploaded 5h ago|Pending', 'ID Card – Amina Nkomo|Uploaded yesterday|Valid', 'Customs Importer Card – Sonara|Uploaded 2d ago|Expiring'), 5),
                B.table('Customer Documents', 'cust_documents', 7, {'filters' : true}),
            ], 'Track document validity and compliance obligations', ['Upload Document|upload|primary']),
            'credit-limits' : Part1.lst('Customer Credit Limits & Payment Terms', 'credit', [
                'Total Credit Extended|$6.8M|+5%|credit-card|blue', 'Utilised|$3.2M|+4%|gauge|yellow', 'Over 90% Utilised|17|+3|alert-triangle|pink', 'Under Review|0|0|inbox|purple',
            ], {'desc' : 'Manage exposure, limits and terms', 'actions' : ['Adjust Limit|sliders-horizontal|primary']}),
            'suspension-history' : Part1.s('Customer Suspension & Account History', [
                B.kpis('Suspended Accounts|23|+3|user-x|pink', 'Reactivated (30d)|11|+4|user-check|green', 'Avg. Suspension|9 days|−2d|timer|yellow'),
                B.table('Account History', 'cust_history', 8, {'n' : 8, 'filters' : true}),
                B.form('Suspend an Account', [B.f('Customer', 'select', '', 1, ['Douala Trading Ltd.', 'ABC Industries', 'Afrimart SA']), B.f('Reason', 'select', '', 1, ['Overdue invoices', 'KYC failure', 'Fraud suspicion', 'Customer request']), B.f('Effective From', 'date', '2026-11-10'), B.f('Notify Customer', 'select', '', 1, ['Email + SMS', 'Email only', 'None']), B.f('Internal Notes', 'textarea', '', 2)], 4, {'buttons' : ['Cancel', 'Suspend Account'], 'cols' : 1}),
            ], 'Suspension events and complete account audit trail', []),
        });
    }
}

module.exports = Part1;
