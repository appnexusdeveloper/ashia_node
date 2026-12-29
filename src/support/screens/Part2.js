'use strict';

const B = require('../B');
const Presets = require('./Presets');
// Mock is required lazily (ported by another agent; pure functions only used here).
const Mock = () => require('../Mock');

class Part2 extends Presets {

    static modules()
    {
        return {
            'transporters' : Part2.transporters(),
            'drivers' : Part2.drivers(),
            'fleet' : Part2.fleet(),
            'bookings' : Part2.bookings(),
            'pricing' : Part2.pricing(),
        };
    }

    // ───────────────────────── Step 5
    static transporters()
    {
        const prof = (tab = true) => B.profile({'avatar' : 'SG', 'title' : 'Sahel Transport Group', 'sub' : 'TRN-20140 · Cameroon · Partner since 2021', 'badges' : [['Active', 'green'], ['Gold Tier', 'amber']], 'meta' : [['Fleet', '86 vehicles'], ['Drivers', '102'], ['Rating', '4.7 ★'], ['On-time', '96.2%']], 'actions' : ['Message|message-square', 'Suspend|ban', 'Edit|edit|primary']});
        return Part2.mod('Transporters & Fleet Partners', 'building-2', {
            'transporter-directory' : Part2.lst('Transporter Directory', 'transporters', [
                'Active Transporters|412|+5.1%|building-2|pink', 'Total Vehicles|2,346|+6.8%|truck|purple', 'Avg. Rating|4.5 / 5|+0.1|star|yellow', 'Pending Onboarding|18|+3|user-plus|blue',
            ], {'n' : 12, 'desc' : 'Fleet partners operating on the ASHIA network', 'actions' : ['Export|download', 'Onboard Transporter|plus|primary']}),
            'transporter-onboarding' : Part2.s('Transporter Registration & Onboarding', [
                B.steps('Onboarding Progress', ['Company Details', 'Documents & KYC', 'Fleet Inspection', 'Contract & Commission', 'Activation'], 1),
                B.form('Company Details', [B.f('Company Name *', 'text', 'Equatorial Cargo SA'), B.f('Registration No. (RCCM) *', 'text', 'RC/YAO/2020/B/1182'), B.f('Tax ID *', 'text', 'M052000112233P'), B.f('Country *', 'select', 'Cameroon', 1, ['Cameroon', 'Gabon', 'Chad', 'Congo']), B.f('Business Email *', 'text', 'ops@equatorialcargo.cm'), B.f('Phone *', 'text', '+237 699 100 223'), B.f('Fleet Size', 'number', '34'), B.f('Operating Corridors', 'select', 'Douala – Yaoundé', 1, ['Douala – Yaoundé', 'Douala – N\'Djamena', 'Cross-border']), B.f('Registered Address', 'textarea', 'Akwa, Douala, Cameroon', 2)], 8, {'buttons' : ['Save Draft', 'Continue']}),
                B.docs('Required Documents', B.di('Trade Licence (RCCM)|PDF · 1.2 MB|Valid', 'Tax Certificate|PDF · 0.8 MB|Valid', 'Insurance Certificate|Not uploaded|Pending', 'Fleet List.xlsx|Not uploaded|Pending'), 4),
                B.table('Onboarding Applications', 'onboarding', 12, {'n' : 6}),
            ], 'Register and activate new fleet partners', []),
            'transporter-profile' : Part2.s('Transporter Business Profile', [
                prof(),
                B.tabs(['Overview', 'Fleet', 'Drivers', 'Contract', 'Payments', 'Documents']),
                B.kpis('Completed Trips|3,842|+9%|route|blue', 'Revenue Generated|$412k|+14%|coins|yellow', 'Claims|3|−2|alert-circle|pink', 'Payout Pending|$12,480|+4%|wallet|green'),
                B.info('Business Information', B.pairs({'Legal Name' : 'Sahel Transport Group SARL', 'RCCM' : 'RC/NGE/2016/B/0442', 'Tax ID' : 'M011600044221P', 'HQ' : 'Ngaoundéré, Cameroon', 'Contact' : 'Moussa Bello · +237 677 330 211'}), 6),
                B.info('Banking & Payout', B.pairs({'Bank' : 'Afriland First Bank', 'Account' : '•••• 4421', 'Mobile Money' : 'MTN MoMo · 677 330 211', 'Payout Cycle' : 'Weekly (Fridays)', 'Commission' : '10%'}), 6),
                B.chart('Trips per Month', 'bar', 12, {'series' : ['Trips'], 'labels' : Mock().months(10), 'n' : 10, 'base' : 320, 'var' : 60, 'h' : 200}),
            ], 'Profile of a fleet partner', []),
            'transporter-kyc' : Part2.s('Transporter KYC & Compliance', [
                B.kpis('Fully Compliant|371|+8|shield-check|green', 'Docs Expiring (30d)|29|+5|calendar-clock|yellow', 'Non-compliant|12|−2|shield-x|pink', 'Pending Review|18|+3|clock|blue'),
                B.table('Compliance Register', 'kyc', 8, {'filters' : true}),
                B.docs('Document Checklist – Sahel Transport Group', B.di('Trade Licence (RCCM)|Expires Aug 2027|Valid', 'Tax Clearance Certificate|Expires Dec 2026|Expiring', 'Fleet Insurance Policy|Expires Mar 2027|Valid', 'Cargo Liability Cover|Expired Oct 2026|Expired', 'Director ID|Verified|Valid'), 4),
            ], 'Verify business, fleet and director compliance', ['Request Documents|send|primary']),
            'transporter-fleet' : Part2.s('Transporter Fleet Overview', [
                B.kpis('Vehicles|86|+4|truck|purple', 'On Trip|52|+6|navigation|blue', 'Available|27|−3|circle-check|green', 'In Maintenance|7|+1|wrench|yellow'),
                B.chart('Fleet Composition', 'donut', 4, {'items' : Part2.donut({'Flatbed' : 34, 'Box Truck' : 22, 'Tanker' : 14, 'Reefer' : 10, 'Container' : 6}), 'sub' : '86'}),
                B.table('Fleet Register', 'vehicles', 8, {'n' : 8}),
            ], 'Vehicles and utilisation for a single partner', ['Add Vehicle|plus|primary']),
            'vehicle-directory' : Part2.lst('Vehicle Directory & Vehicle Details', 'vehicles', [
                'Total Vehicles|2,346|+6.8%|truck|purple', 'On Trip|1,402|+4%|navigation|blue', 'Available|803|−2%|circle-check|green', 'Maintenance|141|+9|wrench|yellow',
            ], {'n' : 12, 'desc' : 'Select a vehicle to view full specifications', 'extra' : [B.info('Selected Vehicle · LT-482-KD', B.pairs({'Type' : 'Flatbed 40T', 'Make / Model' : 'Mercedes Actros 2645', 'Year' : '2021', 'Chassis' : 'WDB9634031L•••••', 'Insurance' : 'Valid till Mar 2027', 'Technical Control' : 'Valid till Jan 2027'}), 12)]}),
            'driver-directory' : Part2.lst('Driver Directory & Driver Profiles', 'drivers', [
                'Total Drivers|3,892|+7.5%|user|blue', 'On Trip|2,110|+5%|navigation|sky', 'Available|1,384|+3%|user-check|green', 'Suspended|21|−4|user-x|pink',
            ], {'n' : 12, 'desc' : 'Drivers across all transporters'}),
            'transporter-contracts' : Part2.s('Transporter Contract & Commission Management', [
                B.kpis('Active Contracts|386|+7|file-signature|blue', 'Expiring (60d)|24|+6|calendar-clock|yellow', 'Avg. Commission|9.4%|+0.2%|percent|purple', 'Commission (30d)|$98,420|+11%|coins|green'),
                B.table('Contracts', 'contracts', 8, {'filters' : true}),
                B.form('Commission Structure', [B.f('Base Commission %', 'number', '10'), B.f('Volume Tier 1 (>50 trips)', 'number', '9'), B.f('Volume Tier 2 (>120 trips)', 'number', '8'), B.f('Penalty for Late Delivery', 'number', '2'), B.f('Settlement Cycle', 'select', 'Weekly', 1, ['Weekly', 'Bi-weekly', 'Monthly'])], 4, {'cols' : 1, 'buttons' : ['Reset', 'Update Terms']}),
            ], 'Commercial terms with every fleet partner', ['New Contract|plus|primary']),
            'transporter-performance' : Part2.s('Transporter Performance & Rating', [
                B.kpis('Network Rating|4.5 / 5|+0.1|star|yellow', 'On-time Rate|96.2%|+1.4%|clock|green', 'Claim Rate|0.8%|−0.2%|alert-circle|pink', 'Acceptance Rate|88%|+3%|check-circle|blue'),
                B.chart('Rating Distribution', 'hbar', 5, {'items' : Part2.donut({'5 stars' : 58, '4 stars' : 28, '3 stars' : 9, '2 stars' : 3, '1 star' : 2})}),
                B.chart('On-time Trend', 'line', 7, {'series' : ['Network', 'Top 10%'], 'base' : 93, 'var' : 3}),
                B.table('Leaderboard', 'perf_transporter', 12, {'n' : 8}),
            ], 'Quality scoreboard for fleet partners', ['Export|download|primary']),
        }, 'pink');
    }

    // ───────────────────────── Step 6
    static drivers()
    {
        return Part2.mod('Driver Administration', 'user-cog', {
            'driver-list' : Part2.lst('Driver Directory', 'drivers', [
                'Total Drivers|3,892|+7.5%|users|blue', 'Verified|3,640|+5%|badge-check|green', 'Licences Expiring|74|+9|calendar-clock|yellow', 'Suspended|21|−4|user-x|pink',
            ], {'n' : 12, 'tabs' : ['All', 'On Trip', 'Available', 'On Leave', 'Suspended'], 'actions' : ['Import|upload', 'Add Driver|plus|primary']}),
            'driver-verification' : Part2.s('Partner Driver Verification', [], 'Drivers added by transporters: type, missing documents, Approve or Reject with a reason'),
            'driver-reviews' : Part2.s('Driver Submissions & Reviews', [], 'Approve or reject documents, inspections, requests, payments and incidents submitted from the Driver App'),
            'driver-profile' : Part2.s('Driver Profile & Employment Details', [
                B.profile({'avatar' : 'JM', 'title' : 'Jean Mbarga', 'sub' : 'DRV-30482 · Sahel Transport Group · Class CE', 'badges' : [['On Trip', 'blue'], ['Verified', 'green']], 'meta' : [['Phone', '+237 677 120 455'], ['Experience', '9 years'], ['Rating', '4.8 ★'], ['Trips', '612']], 'actions' : ['Call|phone', 'Message|message-square', 'Edit|edit|primary']}),
                B.tabs(['Overview', 'Employment', 'Documents', 'Trips', 'Safety', 'Payments']),
                B.info('Personal Details', B.pairs({'Full Name' : 'Jean Mbarga', 'Date of Birth' : '14 Mar 1987', 'National ID' : '1042 7731 90', 'Address' : 'Bonabéri, Douala', 'Emergency Contact' : 'Marie Mbarga · +237 655 889 100'}), 4),
                B.info('Employment', B.pairs({'Employer' : 'Sahel Transport Group', 'Contract' : 'Full-time', 'Joined' : 'Feb 2018', 'Assigned Vehicle' : 'LT-482-KD', 'Pay Scheme' : 'Per-trip + bonus'}), 4),
                B.info('Current Job', B.pairs({'Shipment' : 'TRP-78532', 'Route' : 'Douala → Libreville', 'Progress' : '68%', 'Next Rest' : 'Ebolowa · 2h 10m', 'Hours Today' : '6h 40m'}), 4),
                B.table('Recent Trips', 'shipments_recent', 12, {'n' : 5, 'search' : false}),
            ], 'Driver employment and personal records', []),
            'licence-verification' : Part2.lst('Driving Licence Verification', 'licences', [
                'Verified|3,640|+5%|badge-check|green', 'Pending|96|−8|clock|yellow', 'Expired|31|+2|file-x|pink', 'Fraud Flags|4|0|shield-alert|red',
            ], {'desc' : 'Check licences against the national registry', 'actions' : ['Run Batch Check|scan-search|primary']}),
            'driver-documents' : Part2.s('Driver Documents & Certificates', [
                B.kpis('Documents|21,840|+4%|file-text|blue', 'Expiring (30d)|188|+14|calendar-clock|yellow', 'Expired|42|−3|file-x|pink', 'Pending Review|57|+6|clock|purple'),
                B.table('Certificates', 'driver_docs', 8, {'filters' : true}),
                B.docs('Jean Mbarga – Document Pack', B.di('Driving Licence (Class CE)|Valid till Aug 2028|Valid', 'Medical Certificate|Valid till Jun 2027|Valid', 'Hazmat ADR Certificate|Valid till Dec 2026|Expiring', 'Cross-border Permit|Expired Sep 2026|Expired'), 4),
            ], 'Licences, medical and safety certificates', ['Upload|upload|primary']),
            'driver-availability' : Part2.lst('Driver Availability & Assignment', 'assignments', [
                'Available Now|1,384|+3%|user-check|green', 'On Trip|2,110|+5%|navigation|blue', 'Resting|312|−4%|moon|purple', 'On Leave|86|+2|plane|yellow',
            ], {'desc' : 'Who can drive what, and when', 'actions' : ['Assign Job|link|primary']}),
            'driver-safety' : Part2.s('Driver Performance & Safety Records', [
                B.kpis('Avg. Safety Score|88|+2|shield|green', 'Incidents (30d)|14|−5|alert-triangle|pink', 'Harsh Events / 1000 km|1.8|−0.3|gauge|yellow', 'Drivers Below 70|23|−6|user-x|purple'),
                B.chart('Safety Events per Week', 'line', 7, {'series' : ['Events'], 'base' : 5, 'var' : 3}),
                B.chart('Incident Types', 'donut', 5, {'items' : Part2.donut({'Speeding' : 38, 'Harsh braking' : 27, 'Fatigue' : 18, 'Route deviation' : 17}), 'sub' : '14'}),
                B.table('Safety Scoreboard', 'safety', 12, {'n' : 8}),
                B.table('Safety Events (record incidents here)', 'safety_events', 12, {'n' : 8}),
            ], 'Driving behaviour and incident analytics', ['Export|download|primary']),
            'driver-disciplinary' : Part2.s('Driver Suspension & Disciplinary History', [
                B.kpis('Open Cases|9|+2|gavel|yellow', 'Suspended Drivers|21|−4|user-x|pink', 'Retrained (90d)|34|+12|graduation-cap|green'),
                B.table('Disciplinary Cases', 'disciplinary', 8, {'filters' : true}),
                B.form('Record Disciplinary Action', [B.f('Driver', 'select', '', 1, ['Jean Mbarga', 'Amina Diallo', 'Paul Tchamba']), B.f('Offence', 'select', '', 1, ['Late delivery', 'Speeding', 'Unauthorised stop', 'Document lapse']), B.f('Action', 'select', '', 1, ['Warning', 'Suspension 7d', 'Retraining']), B.f('Notes', 'textarea', '', 1)], 4, {'cols' : 1, 'buttons' : ['Cancel', 'Record Action']}),
            ], 'Case management for driver conduct', ['New Case|plus|primary']),
        }, 'sky');
    }

    // ───────────────────────── Step 7
    static fleet()
    {
        return Part2.mod('Fleet & Vehicles', 'truck', {
            'fleet-dashboard' : Part2.s('Complete Fleet Dashboard', [
                B.kpis('Total Vehicles|2,346|+6.8%|truck|purple', 'On Trip|1,402|+4%|navigation|blue', 'Available|803|−2%|circle-check|green', 'Maintenance|141|+9|wrench|yellow', 'Utilisation|84.5%|+4.9%|gauge|sky'),
                B.map('Live Fleet Positions', 7),
                B.chart('Fleet Status', 'donut', 5, {'items' : Part2.donut({'On Trip' : 1402, 'Available' : 803, 'Maintenance' : 141}), 'sub' : '2,346'}),
                B.table('Vehicles Needing Attention', 'maintenance', 12, {'n' : 5}),
            ], 'Single view of every vehicle in the network', ['Add Vehicle|plus|primary']),
            'all-vehicles' : Part2.lst('All Vehicles', 'vehicles', [
                'Total|2,346|+6.8%|truck|purple', 'On Trip|1,402|+4%|navigation|blue', 'Available|803|−2%|check-circle|green', 'Maintenance|141|+9|wrench|yellow',
            ], {'n' : 12, 'tabs' : ['All', 'On Trip', 'Available', 'Maintenance'], 'actions' : ['Export|download', 'Add Vehicle|plus|primary']}),
            'vehicle-registration' : Part2.s('Vehicle Registration & Specifications', [
                B.form('Vehicle Registration', [B.f('Plate Number *', 'text', 'LT-482-KD'), B.f('Vehicle Type *', 'select', 'Flatbed 40T', 1, ['Flatbed 40T', 'Reefer 20T', 'Tanker', 'Box Truck']), B.f('Make', 'text', 'Mercedes-Benz'), B.f('Model', 'text', 'Actros 2645'), B.f('Year', 'number', '2021'), B.f('Chassis No.', 'text', 'WDB9634031L912345'), B.f('Payload (t)', 'number', '40'), B.f('Volume (m³)', 'number', '82'), B.f('Fuel Type', 'select', 'Diesel', 1, ['Diesel', 'Petrol', 'Electric']), B.f('GPS Device ID', 'text', 'GPS-88-2210'), B.f('Notes', 'textarea', '', 2)], 8, {'buttons' : ['Cancel', 'Register Vehicle']}),
                B.docs('Vehicle Documents', B.di('Carte Grise|PDF · 0.6 MB|Valid', 'Technical Control|Valid till Jan 2027|Valid', 'Insurance Certificate|Upload required|Pending', 'Vehicle Photos (4)|JPG · 6.2 MB|Valid'), 4),
            ], 'Add a new vehicle with full specifications', []),
            'vehicle-ownership' : Part2.lst('Vehicle Ownership & Assignment', 'vehicles', [
                'Company-owned|412|+6|building|blue', 'Partner-owned|1,934|+38|handshake|pink', 'Unassigned|57|−4|unlink|yellow', 'Assigned Today|1,402|+4%|link|green',
            ], {'desc' : 'Who owns each vehicle and who drives it', 'actions' : ['Reassign|shuffle|primary']}),
            'vehicle-insurance' : Part2.lst('Vehicle Insurance & Compliance', 'insurance', [
                'Insured|2,288|+6%|shield-check|green', 'Expiring (30d)|96|+12|calendar-clock|yellow', 'Expired|22|−3|shield-x|pink', 'Annual Premium|$412k|+4%|coins|blue',
            ], {'desc' : 'Insurance, technical control and permits', 'actions' : ['Renew Policies|refresh-cw|primary']}),
            'vehicle-maintenance' : Part2.lst('Vehicle Maintenance Management', 'maintenance', [
                'Scheduled|86|+4|calendar|blue', 'In Workshop|141|+9|wrench|yellow', 'Overdue|18|−2|alert-triangle|pink', 'Cost (30d)|$48,260|+6%|coins|purple',
            ], {'desc' : 'Preventive and corrective maintenance work orders', 'actions' : ['Schedule Service|calendar-plus|primary']}),
            'fuel-expenses' : Part2.s('Fuel Consumption & Fleet Expenses', [
                B.kpis('Fuel Cost (30d)|$186,420|+5%|fuel|yellow', 'Avg. Consumption|32 L/100km|−1.4|gauge|green', 'Tolls & Permits|$24,180|+3%|ticket|purple', 'Anomalies|11|+2|alert-circle|pink'),
                B.chart('Fuel Spend', 'bar', 7, {'series' : ['Fuel', 'Maintenance'], 'n' : 8, 'base' : 42000, 'var' : 9000}),
                B.chart('Expense Mix', 'donut', 5, {'items' : Part2.donut({'Fuel' : 58, 'Maintenance' : 22, 'Tolls' : 8, 'Insurance' : 12}), 'sub' : '$320k'}),
                B.table('Fuel Log', 'fuel', 12, {'filters' : true}),
            ], 'Fuel and running costs across the fleet', ['Export|download|primary']),
            'vehicle-analytics' : Part2.s('Vehicle Utilization & Performance Analytics', [
                B.kpis('Utilisation|84.5%|+4.9%|gauge|green', 'Idle Time|11.2%|−1.8%|pause|yellow', 'Avg. km / day|312|+14|route|blue', 'Revenue / Vehicle|$1,210|+6%|coins|purple'),
                B.chart('Utilisation by Vehicle Type', 'bar', 7, {'labels' : ['Flatbed', 'Reefer', 'Tanker', 'Box', 'Container'], 'series' : ['Utilisation %'], 'n' : 5, 'base' : 82, 'var' : 8}),
                B.chart('Revenue by Type', 'donut', 5, {'items' : Part2.donut({'Flatbed' : 34, 'Container' : 24, 'Tanker' : 18, 'Reefer' : 14, 'Box' : 10}), 'sub' : '$2.8M'}),
                B.table('Vehicle Performance', 'vehicles', 12, {'n' : 8}),
            ], 'Efficiency and profitability per vehicle', ['Export|download|primary']),
        }, 'purple');
    }

    // ───────────────────────── Step 8
    static bookings()
    {
        // The booking interface is database-backed; these registry entries carry labels only.
        return Part2.mod('Bookings & Requests', 'calendar-check', {
            'all-bookings' : Part2.s('All Booking Requests', [], 'Database-backed booking dashboard and request queue', []),
            'create-booking' : Part2.s('Create Manual Booking', [], 'Create a booking on behalf of a customer', []),
            'booking-details' : Part2.s('Booking Details & Review', [], 'Review booking information and history', []),
            'booking-approval' : Part2.s('Booking Approval & Rejection', [], 'Approve or reject validated booking requests', []),
            'domestic-freight' : Part2.s('Domestic Freight Booking', [], 'Manage domestic freight requests', []),
            'international-booking' : Part2.s('International Freight Booking', [], 'Manage cross-border freight requests and documents', []),
            'special-cargo' : Part2.s('Special Cargo & Heavy Transport Booking', [], 'Review special cargo, permits and equipment requirements', []),
            'booking-modification' : Part2.s('Booking Modification & Cancellation', [], 'Process booking changes and cancellation requests', []),
        }, 'green');
    }

    static pricing()
    {
        return Part2.mod('Pricing, Tariffs & Quotations', 'tags', {
            'pricing-dashboard' : Part2.s('Pricing Management Dashboard', [
                B.kpis('Active Tariffs|1,284|+42|tags|blue', 'Avg. Margin|24.6%|+1.2%|percent|green', 'Quotes Pending|38|+6|file-clock|yellow', 'Win Rate|41%|+3%|trophy|purple'),
                B.chart('Margin Trend', 'line', 7, {'series' : ['Road', 'International', 'Air'], 'base' : 24, 'var' : 4}),
                B.chart('Quote Outcomes', 'donut', 5, {'items' : Part2.donut({'Won' : 41, 'Pending' : 22, 'Lost' : 29, 'Expired' : 8}), 'sub' : '1,210'}),
                B.table('Quotes Awaiting Approval', 'quotations', 12, {'n' : 6}),
            ], 'Overview of tariffs, margins and quotations', ['New Tariff|plus|primary']),
            'domestic-tariffs' : Part2.lst('Domestic Freight Tariffs', 'tariffs', [
                'Active Routes|612|+18|route|blue', 'Avg. Rate / km|XAF 640|+3%|coins|yellow', 'Pending Changes|9|+2|edit|purple', 'Expired|0|0|calendar-x|pink',
            ], {'actions' : ['Import Tariffs|upload', 'Add Tariff|plus|primary']}),
            'intl-pricing' : Part2.lst('International Route Pricing', 'intl_pricing', [
                'Corridors|86|+4|globe|blue', 'Avg. Rate|$3,240|+4%|coins|yellow', 'Avg. Transit|7.4 days|−0.6|timer|green', 'Pending|6|+1|clock|purple',
            ], {'actions' : ['Add Corridor Rate|plus|primary']}),
            'ftl-ltl' : Part2.lst('FTL & LTL Pricing', 'ftl_ltl', [
                'FTL Routes|342|+12|truck|blue', 'LTL Routes|270|+8|package|purple', 'Avg. FTL|$1,840|+2%|coins|yellow', 'Avg. LTL / t|$62|+1%|scale|green',
            ], {'actions' : ['Add Rate|plus|primary']}),
            'air-pricing' : Part2.lst('Air Freight Pricing', 'air_pricing', [
                'Airlines|14|+1|plane|sky', 'Lanes|96|+6|route|blue', 'Avg. Rate / kg|$4.8|+3%|coins|yellow', 'Avg. Min. Charge|0|0|coins|pink',
            ], {'actions' : ['Add Air Rate|plus|primary']}),
            'sea-pricing' : Part2.lst('Sea Freight Pricing', 'sea_pricing', [
                'Port Pairs|48|+3|anchor|blue', 'Avg. 20ft|$1,420|+2%|container|purple', 'Avg. 40ft|$2,380|+3%|container|yellow', 'Transit|24 days|−1|timer|green',
            ], {'actions' : ['Add Sea Rate|plus|primary']}),
            'heavy-pricing' : Part2.lst('Heavy & Specialized Cargo Pricing', 'heavy_pricing', [
                'Categories|18|+2|weight|blue', 'Avg. Base|$6,420|+4%|coins|yellow', 'Permits Needed|64%|+3%|file-check|purple', 'Escort Required|38%|+1%|shield|pink',
            ], {'actions' : ['Add Category|plus|primary']}),
            'contract-rates' : Part2.lst('Customer Contract Rates & Discounts', 'contract_rates', [
                'Contract Customers|386|+12|handshake|blue', 'Avg. Discount|9.2%|+0.4%|percent|green', 'Expiring (60d)|31|+6|calendar-clock|yellow', 'Pending Approval|0|0|clock|pink',
            ], {'actions' : ['New Contract Rate|plus|primary']}),
            'road-setup' : Part2.s('Road Pricing Setup', [], 'Vehicle classes, rate cards, fuel, toll, levies, insurance, facilities and surcharges for road freight'),   // rendered by routes/pricing.js (screens/road-setup.ejs)
            'household-setup' : Part2.s('Household Setup', [], 'Household item catalogue, estimate values and service zones'),
            'quotation-approval' : Part2.s('Quotation Approval', [
                B.kpis('Pending Quotes|38|+6|file-clock|yellow', 'Approved Today|24|+5|check-circle|green', 'Rejected|4|0|x-circle|pink', 'Avg. Margin|24.6%|+1.2%|percent|blue'),
                {'t' : 'quote_pricing', 'title' : 'Quote Requests - price & send', 'span' : 12},
                B.table('Quotations', 'quotations', 7, {'n' : 8, 'tabs' : ['Pending', 'Under Review', 'Approved', 'Accepted', 'Declined', 'Rejected'], 'filters' : true}),
                B.table('Current Tariffs', 'tariffs', 5, {'n' : 7, 'search' : false}),
            ], 'Review margins before quotes go to customers', []),
        }, 'yellow');
    }
}

module.exports = Part2;
