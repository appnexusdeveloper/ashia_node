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
            'revenue-financial' : Part1.s('Revenue & Financial Performance', [{'t' : 'analytics', 'src' : 'revenue', 'span' : 12}], 'Booked revenue, invoices, collections and receivables from live data', []),
            'shipment-booking-analytics' : Part1.s('Shipment & Booking Analytics', [{'t' : 'analytics', 'src' : 'bookings', 'span' : 12}], 'Volumes, status mix and top routes from live data', []),
            'fleet-performance' : Part1.s('Fleet & Vehicle Performance', [{'t' : 'analytics', 'src' : 'fleet', 'span' : 12}], 'Fleet status, type and utilisation from live data', []),
            'driver-transporter-performance' : Part1.s('Driver & Transporter Performance', [{'t' : 'analytics', 'src' : 'people', 'span' : 12}], 'Driver and transporter counts, status and ratings from live data', []),
            'customer-analytics' : Part1.s('Customer Analytics', [{'t' : 'analytics', 'src' : 'customers', 'span' : 12}], 'Customer growth, KYC status and top customers from live data', []),
            'branch-regional' : Part1.s('Branch & Regional Performance', [{'t' : 'analytics', 'src' : 'branches', 'span' : 12}], 'Branches by country from live data', []),
            'business-alerts' : Part1.s('Business Alerts & Executive Notifications', [{'t' : 'notiflist', 'span' : 12}, {'t' : 'analytics', 'src' : 'alerts', 'span' : 12}], 'Everything that needs attention, counted from live data', []),
        }, 'blue');
    }

    // ───────────────────────── Step 3 – Global operations
    static globalOps()
    {
        return Part1.mod('Global Operations', 'globe', {
            'global-overview' : Part1.s('Global Shipment Overview', [
                {'t' : 'globalboard', 'span' : 12},
            ], 'Live view of every shipment in motion, from the shipments and vehicle tracking data', []),
            'live-tracking' : Part1.s('Live Shipment Tracking Map', [
                B.map('Live Fleet Map', 9, {'h' : 560, 'live' : true}),
                Object.assign(B.alerts('Vehicles on the Road', [], 3), { live_list: true }),
            ], 'Real-time vehicle and shipment positions', ['Filters|filter', 'Full Screen|maximize|primary']),
            // Rendered by views/screens/active-trips.ejs (/admin/smart-alert-api/trip-control): move any active road trip stage by stage; every app follows.
            'active-trips' : Part1.s('Active Trips', [], 'Move any active road trip to its next stage, hold or resume it, set the vehicle position and handle the proof of delivery', []),
            // Rendered by views/screens/shared-trips.ejs (/admin/smart-alert-api/shared-trips): monitoring only.
            'shared-trips' : Part1.s('Shared Trips', [], 'Trips carrying several customer bookings: stops, space used and timeline', []),
            'delayed-at-risk' : Part1.s('Delayed & At-Risk Shipments', [
                {'t' : 'delayboard', 'title' : 'Shipments Needing Attention', 'span' : 12},
            ], 'Live from shipments on the road: past their expected delivery date, due soon, on hold or with a tracking exception'),
            'exceptions' : Part1.s('Shipment Exception Management', [
                {'t' : 'exboard', 'title' : 'Trip Exceptions', 'span' : 12},
            ], 'Live trip exceptions from vehicle tracking: off route, stopped too long, GPS lost, late and missed checkpoints'),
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
            'parcel-express' : Part1.s('Parcel & Express', [], 'Parcel queue, hubs and rules'),   // rendered by routes/parcelAdmin.js (screens/parcel.ejs)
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
