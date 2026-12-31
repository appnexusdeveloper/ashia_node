'use strict';

const B = require('../B');
const Presets = require('./Presets');
// Mock is required lazily (ported by another agent; pure functions only used here).
const Mock = () => require('../Mock');

class Part3 extends Presets {

    static modules()
    {
        return {
            'marketplace' : Part3.marketplace(),
            'dispatch' : Part3.dispatch(),
            'international' : Part3.international(),
            'warehouse' : Part3.warehouse(),
            'smart-wms' : require('./Wms').module(),
            'branches' : Part3.branches(),
            'agents' : Part3.agents(),
            'vendors' : Part3.vendors(),
        };
    }

    // ───────────────────────── Step 10
    static marketplace()
    {
        // Rendered by views/screens/marketplace.ejs from the database through /admin/marketplace-api (no static blocks).
        return Part3.mod('Load Marketplace', 'store', {
            'marketplace-overview' : Part3.s('Load Marketplace Overview', [], 'Live marketplace statistics, bidding activity and approvals', []),
            'create-load' : Part3.s('Create & Publish Transport Load', [], 'Create, preview and publish a load for transporters to bid on', []),
            'available-loads' : Part3.s('Available Loads Management', [], 'Browse, filter and manage loads open for bidding', []),
            'transporter-bids' : Part3.s('Transporter Bids & Quotations', [], 'Submit, revise and track transporter quotations', []),
            'bid-comparison' : Part3.s('Bid Comparison', [], 'Side-by-side comparison of all valid bids for a load', []),
            'negotiation' : Part3.s('Negotiation & Counteroffers', [], 'Counteroffers between shippers and transporters, with full history', []),
            'load-awards' : Part3.s('Load Awarding & Assignment History', [], 'Award approval, booking linkage and assignment history', []),
        }, 'purple');
    }

    // ───────────────────────── Step 11
    static dispatch()
    {
        const ev = [{'d' : 3, 't' : 'TRP-78532 Douala → Libreville', 'c' : 'blue'}, {'d' : 5, 't' : '2 jobs · Yaoundé', 'c' : 'green'}, {'d' : 9, 't' : 'TRP-78601 Bangui', 'c' : 'amber'}, {'d' : 12, 't' : '5 pickups · Douala', 'c' : 'blue'}, {'d' : 12, 't' : 'Convoy to Kribi', 'c' : 'green'}, {'d' : 17, 't' : 'TRP-78711 N\'Djamena', 'c' : 'red'}, {'d' : 21, 't' : '3 jobs · Garoua', 'c' : 'blue'}, {'d' : 26, 't' : 'Heavy lift – Kribi', 'c' : 'amber'}];
        return Part3.mod('Dispatch & Allocation', 'shuffle', {
            'dispatch-dashboard' : Part3.s('Dispatch Management Dashboard', [], 'Live dispatch command centre', []),
            'pending-dispatch' : Part3.s('Pending Dispatch Requests', [], 'Approved bookings and shipments waiting for dispatch', []),
            'vehicle-allocation' : Part3.s('Vehicle Allocation', [], 'Allocate verified vehicles to dispatch jobs', []),
            'driver-allocation' : Part3.s('Driver Allocation', [], 'Allocate licensed drivers to dispatch jobs', []),
            'transporter-allocation' : Part3.s('Transporter Allocation', [], 'Allocate eligible transporters to dispatch jobs', []),
            'dispatch-calendar' : Part3.s('Dispatch Schedule & Calendar', [], 'Schedule dispatches and detect conflicts', []),
            'dispatch-approval' : Part3.s('Dispatch Approval', [], 'Approve, reject or return dispatches for changes', []),
            'job-reassignment' : Part3.s('Job Reassignment & Cancellation', [], 'Reassign resources and manage cancellations', []),
        }, 'blue');
    }

    // ───────────────────────── Step 12
    static international()
    {
        return Part3.mod('International Freight', 'plane', {
            'cross-border-road' : Part3.s('Cross-Border Road Freight', [], 'Corridors, border board, customs desk, extra charges and alerts', []),
            'air-freight' : Part3.s('Air Freight Control Tower', [], 'Air bookings, sourcing, carriage, customs, delivery, exceptions and settlement', []),
            'intl-overview' : Part3.s('International Freight Overview', [
                B.kpis('Intl. Shipments|1,642|+18%|globe|blue', 'In Customs|126|+14|stamp|yellow', 'Active Corridors|42|+3|route|purple', 'Avg. Transit|7.4 days|−0.6|timer|green', 'Revenue (30d)|$308k|+24%|coins|pink'),
                B.map('Corridor Map', 8),
                B.chart('By Mode', 'donut', 4, {'items' : Part3.donut({'Road' : 68, 'Air' : 19, 'Sea' : 13}), 'sub' : '1,642'}),
                B.table('Active International Shipments', 'customs', 12, {'n' : 6}),
            ], 'Cross-border, air and sea freight control', ['New Intl. Booking|plus|primary']),
            'country-management' : Part3.lst('Country Management', 'countries', [
                'Countries|9|+1|flag|blue', 'Corridors|42|+3|route|purple', 'Agents|36|+4|handshake|yellow', 'Open Shipments|1,642|+18%|package|green',
            ], {'actions' : ['Add Country|plus|primary']}),
            'routes-corridors' : Part3.lst('International Routes & Corridors', 'corridors', [
                'Corridors|42|+3|route|blue', 'High-risk|6|+1|alert-triangle|pink', 'Avg. Transit|7.4 days|−0.6|timer|green', 'Volume (30d)|1,642|+18%|package|purple',
            ], {'actions' : ['Add Corridor|plus|primary']}),
            'multi-leg' : Part3.s('Multi-Leg Route Configuration', [
                B.steps('Route: Douala → N\'Djamena → Abéché', ['Douala', 'Garoua-Boulaï', 'Ngaoundéré', 'N\'Djamena', 'Abéché'], 2),
                B.table('Route Legs', 'legs', 8, {'n' : 5, 'search' : false}),
                B.form('Add Leg', [B.f('From', 'select', 'Ngaoundéré', 1, ['Douala', 'Ngaoundéré', 'N\'Djamena']), B.f('To', 'select', 'N\'Djamena', 1, ['N\'Djamena', 'Abéché']), B.f('Mode', 'select', 'Road', 1, ['Road', 'Rail', 'Air', 'Sea']), B.f('Partner', 'select', 'Sahel Transport Group', 1, ['Sahel Transport Group', 'Atlantic Freight SARL']), B.f('Est. Cost (USD)', 'number', '1240')], 4, {'cols' : 1, 'buttons' : ['Cancel', 'Add Leg']}),
                B.map('Route Preview', 12, {'h' : 280}),
            ], 'Design routes made of several transport legs', ['Save Route|save|primary']),
            'border-crossings' : Part3.lst('Border Crossing Management', 'borders', [
                'Border Posts|18|+1|fence|blue', 'Avg. Wait|9 h|−1.4h|timer|yellow', 'Congested|3|+1|alert-triangle|pink', 'Crossings Today|212|+14|arrow-left-right|green',
            ], {'actions' : ['Add Border Post|plus|primary']}),
            'customs-clearance' : Part3.lst('Customs & Clearance Tracking', 'customs', [
                'In Clearance|126|+14|stamp|yellow', 'Cleared Today|88|+9|check-circle|green', 'On Hold|11|+2|pause-circle|pink', 'Duties Paid (30d)|$412k|+7%|coins|blue',
            ], {'tabs' : ['All', 'In Clearance', 'Cleared', 'On Hold'], 'actions' : ['Submit Declaration|file-up|primary']}),
            'shipping-partners' : Part3.lst('International Shipping Partners', 'partners', [
                'Partners|64|+4|handshake|blue', 'Forwarders|28|+2|ship|purple', 'Brokers|21|+1|stamp|yellow', 'Avg. Rating|4.4|+0.1|star|green',
            ], {'actions' : ['Add Partner|plus|primary']}),
            'air-carriers' : Part3.lst('Air Cargo Carrier Management', 'carriers', [
                'Carriers|14|+1|plane|sky', 'Weekly Capacity|1,420 t|+6%|weight|blue', 'On-time|91%|+2%|clock|green', 'Spend (30d)|$286k|+9%|coins|yellow',
            ], {'actions' : ['Add Carrier|plus|primary']}),
            'sea-ports' : Part3.s('Sea Freight & Port Coordination', [
                B.kpis('Vessels in Port|42|+6|ship|blue', 'Avg. Dwell|5.8 days|−0.7|timer|yellow', 'Containers (30d)|3,210|+12%|container|purple', 'Port Fees (30d)|$148k|+4%|coins|green'),
                B.table('Ports', 'ports', 7, {'search' : false}),
                B.chart('Containers by Port', 'hbar', 5, {'items' : Part3.donut({'Douala' : 1620, 'Kribi' : 910, 'Pointe-Noire' : 420, 'Libreville' : 260})}),
                B.table('Port Partners', 'partners', 12, {'n' : 5, 'search' : false}),
            ], 'Port congestion, vessel schedules and partners', []),
        }, 'sky');
    }

    // ───────────────────────── Step 13
    static warehouse()
    {
        return Part3.mod('Warehousing & Inventory', 'warehouse', {
            'warehouse-overview' : Part3.s('Warehouse Overview', [
                B.kpis('Warehouses|12|+1|warehouse|blue', 'Total Capacity|38,400 pallets|+4%|boxes|purple', 'Utilisation|74.2%|+3.1%|gauge|green', 'Inbound Today|86|+9|arrow-down-to-line|yellow', 'Outbound Today|112|+14|arrow-up-from-line|pink'),
                B.chart('Utilisation by Warehouse', 'bar', 7, {'labels' : ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Kribi', 'Libreville'], 'series' : ['Utilisation %'], 'n' : 6, 'base' : 72, 'var' : 18}),
                B.chart('Stock by Category', 'donut', 5, {'items' : Part3.donut({'Building materials' : 34, 'FMCG' : 28, 'Agri' : 18, 'Pharma' : 12, 'Other' : 8}), 'sub' : '28.4k'}),
                B.table('Warehouses', 'warehouses', 12, {'n' : 6}),
            ], 'Capacity, throughput and stock at a glance', ['Add Warehouse|plus|primary']),
            'warehouse-directory' : Part3.lst('Warehouse Directory', 'warehouses', [
                'Warehouses|12|+1|warehouse|blue', 'Cold Chain|3|0|snowflake|sky', 'Bonded|2|0|lock|purple', 'Under Maintenance|1|0|wrench|yellow',
            ], {'n' : 10, 'actions' : ['Add Warehouse|plus|primary']}),
            'warehouse-details' : Part3.s('Warehouse Details & Capacity', [
                B.profile({'avatar' : 'WH', 'title' : 'Douala Bonabéri DC', 'sub' : 'Ambient · 6,400 pallets · Manager: Eric Fouda', 'badges' : [['Operational', 'green']], 'meta' : [['Utilisation', '78%'], ['Docks', '8'], ['Staff', '64'], ['Temp.', 'Ambient']], 'actions' : ['Floor Plan|map|', 'Edit|edit|primary']}),
                B.bars('Zone Capacity', B.barItems('Zone A – Racking|1,820 / 2,400|76', 'Zone B – Floor|900 / 1,600|56', 'Zone C – Bonded|640 / 800|80', 'Zone D – Overflow|210 / 600|35'), 5),
                B.chart('Inbound vs Outbound (7 days)', 'bar', 7, {'labels' : Mock().days(7), 'series' : ['Inbound', 'Outbound'], 'n' : 7, 'base' : 90, 'var' : 25}),
                B.info('Facility', B.pairs({'Address' : 'Zone Industrielle Bonabéri, Douala', 'Opening Hours' : '06:00 – 20:00', 'Certifications' : 'ISO 9001, Bonded', 'Fire Safety' : 'Inspected Sep 2026'}), 12),
            ], 'Capacity, zones and facility information', []),
            'inbound-goods' : Part3.lst('Inbound Goods Management', 'inbound', [
                'Receipts Today|86|+9|arrow-down-to-line|green', 'Scheduled|42|+6|calendar|blue', 'Delayed|7|+1|alert-triangle|pink', 'Avg. Dock Time|42 min|−6|timer|yellow',
            ], {'actions' : ['New Receipt|plus|primary']}),
            'outbound-goods' : Part3.lst('Outbound Goods Management', 'outbound', [
                'Dispatches Today|112|+14|arrow-up-from-line|pink', 'Loading|18|+3|loader|blue', 'Pending Pick|34|−4|hand|yellow', 'On-time Dispatch|96%|+1%|check-circle|green',
            ], {'actions' : ['New Dispatch Note|plus|primary']}),
            'inventory' : Part3.lst('Inventory & Stock Tracking', 'inventory', [
                'SKUs|4,820|+120|barcode|blue', 'Pallets in Stock|28,420|+3%|boxes|purple', 'Low Stock|36|+4|alert-triangle|yellow', 'Stock Value|$12.4M|+5%|coins|green',
            ], {'n' : 12, 'actions' : ['Stock Count|clipboard-check', 'Adjust Stock|plus|primary']}),
            'storage-billing' : Part3.lst('Storage Charges & Billing', 'storage_billing', [
                'Billed (30d)|$142k|+8%|receipt|green', 'Outstanding|$28k|−4%|clock|yellow', 'Pallet-days|184k|+6%|calendar|blue', 'Avg. Rate|XAF 480|+2%|coins|purple',
            ], {'actions' : ['Generate Invoices|file-plus|primary']}),
            'warehouse-reports' : Part3.s('Warehouse Reports & Utilization', [
                B.kpis('Utilisation|74.2%|+3.1%|gauge|green', 'Stock Turnover|6.8×|+0.4|repeat|blue', 'Pick Accuracy|99.2%|+0.2%|target|purple', 'Dwell Time|11 days|−1.2|timer|yellow'),
                B.chart('Utilisation Trend', 'line', 8, {'series' : ['Utilisation %'], 'base' : 72, 'var' : 5}),
                B.cards('Available Reports', B.ci('file-bar-chart|Stock Ageing|Items by dwell time|Ready|PDF', 'file-bar-chart|Throughput|In/out by day|Ready|XLSX', 'file-bar-chart|Storage Revenue|By customer|Ready|PDF', 'file-bar-chart|Damages & Shrinkage|Losses by cause|Ready|PDF'), 12, 4),
            ], 'Operational performance of the warehouse network', ['Export|download|primary']),
        }, 'purple');
    }

    // ───────────────────────── Step 14
    static branches()
    {
        return Part3.mod('Branches & Regions', 'map-pin', {
            'branch-dashboard' : Part3.s('Branch Management Dashboard', [
                B.kpis('Branches|18|+2|map-pin|blue', 'Total Staff|612|+14|users|purple', 'Revenue (30d)|$1.28M|+18.9%|coins|yellow', 'Targets Met|11 / 18|+2|target|green'),
                B.map('Branch Network', 7),
                B.bars('Revenue by Branch', B.barItems('Douala (HQ)|$486k|92', 'Yaoundé|$282k|58', 'Bafoussam|$165k|34', 'Garoua|$72k|16', 'Ngaoundéré|$69k|14'), 5),
                B.table('Branch Performance', 'branches', 12, {'n' : 5}),
            ], 'Performance of every branch', ['New Branch|plus|primary']),
            'branch-directory' : Part3.lst('Branch Directory', 'branches', [
                'Branches|18|+2|map-pin|blue', 'Countries|4|0|globe|purple', 'Staff|612|+14|users|yellow', 'Active|17|0|check-circle|green',
            ], {'n' : 10, 'actions' : ['New Branch|plus|primary']}),
            'create-branch' : Part3.s('Create New Branch', [
                B.form('Branch Information', [B.f('Branch Name *', 'text', 'Ebolowa Branch'), B.f('Branch Code *', 'text', 'BR-021'), B.f('Country *', 'select', 'Cameroon', 1, ['Cameroon', 'Gabon', 'Chad']), B.f('Region *', 'select', 'South', 1, ['Littoral', 'Centre', 'South', 'West']), B.f('City *', 'text', 'Ebolowa'), B.f('Manager', 'select', 'Samuel Ateba', 1, ['Samuel Ateba', 'Esther Njoya']), B.f('Phone', 'text', '+237 699 110 080'), B.f('Email', 'text', 'ebolowa@ashialogistics.com'), B.f('Address', 'textarea', '', 2)], 8, {'buttons' : ['Cancel', 'Create Branch']}),
                B.toggles('Services Enabled', [['Road Freight', 'Bookings & dispatch', true], ['Warehousing', 'Local storage', false], ['Cash Collection', 'Accept cash payments', true], ['International Desk', 'Cross-border handling', false]], 4),
            ], 'Open a new branch', []),
            'branch-details' : Part3.s('Branch Details & Configuration', [
                B.profile({'avatar' : 'DL', 'title' : 'Douala (HQ)', 'sub' : 'BR-001 · Littoral Region · Cameroon', 'badges' : [['Active', 'green'], ['Headquarters', 'blue']], 'meta' : [['Manager', 'Gyan Jaiswal'], ['Staff', '140'], ['Revenue (30d)', '$486k'], ['Target', '112%']], 'actions' : ['Reports|bar-chart-3', 'Edit|edit|primary']}),
                B.toggles('Branch Configuration', [['Allow local booking approval', 'Up to $5,000 without HQ', true], ['Local pricing overrides', 'Within ±5% of tariff', false], ['Cash payments', 'Receipt printing enabled', true], ['Customer onboarding', 'KYC by branch staff', true]], 6),
                B.info('Operating Details', B.pairs({'Address' : 'Rue Joss, Bonanjo, Douala', 'Hours' : 'Mon–Sat · 07:30 – 18:30', 'Warehouses' : '2', 'Vehicles Based' : '312', 'Cost Centre' : 'CC-0010'}), 6),
            ], 'Configuration and operating rules for a branch', []),
            'regional-management' : Part3.lst('Regional Management', 'regions', [
                'Regions|6|0|globe|blue', 'Best Region|Littoral|+22%|trophy|yellow', 'Revenue|$1.28M|+18.9%|coins|green', 'Shipments|8,642|+12.6%|truck|purple',
            ], {'actions' : ['Add Region|plus|primary']}),
            'branch-employees' : Part3.lst('Branch Employees & Department Assignment', 'branch_staff', [
                'Employees|612|+14|users|blue', 'Departments|8|0|network|purple', 'Vacancies|23|+4|user-plus|yellow', 'On Leave|18|−3|plane|pink',
            ], {'n' : 10, 'actions' : ['Assign|user-cog|primary']}),
            'branch-targets' : Part3.lst('Branch Targets & Performance', 'targets', [
                'Targets Met|11 / 18|+2|target|green', 'At Risk|4|+1|alert-triangle|yellow', 'Total Target|$1.4M|+6%|flag|blue', 'Achieved|$1.28M|+18.9%|coins|purple',
            ], {'charts' : [B.chart('Achievement by Branch', 'bar', 12, {'labels' : ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Ngaoundéré', 'Libreville', 'Kribi'], 'series' : ['Achievement %'], 'n' : 7, 'base' : 94, 'var' : 22, 'h' : 220})], 'actions' : ['Set Targets|target|primary']}),
            'branch-reports' : Part3.s('Branch Financial & Operational Reports', [
                B.cards('Reports', B.ci('file-bar-chart|Branch P&L|Monthly profit & loss|Ready|PDF', 'file-bar-chart|Branch Shipments|Volume by service|Ready|XLSX', 'file-bar-chart|Cash Collection|Daily cash report|Ready|PDF', 'file-bar-chart|Branch Expenses|By category|Ready|XLSX', 'file-bar-chart|Staff Productivity|Per employee|Ready|PDF', 'file-bar-chart|Targets vs Actual|By quarter|Ready|PDF'), 12, 3),
                B.table('Report Schedule', 'reports', 12, {'n' : 6}),
            ], 'Financial and operational reports per branch', ['Generate Report|plus|primary']),
        }, 'blue');
    }

    // ───────────────────────── Step 15
    static agents()
    {
        return Part3.mod('International Agents', 'handshake', {
            'agent-directory' : Part3.lst('International Agent Directory', 'agents', [
                'Agents|36|+4|handshake|blue', 'Countries|9|+1|globe|purple', 'Avg. Commission|4.1%|+0.1%|percent|yellow', 'Pending Onboarding|5|+1|user-plus|pink',
            ], {'actions' : ['Add Agent|plus|primary']}),
            'agent-onboarding' : Part3.s('Agent Onboarding & Verification', [
                B.steps('Onboarding Pipeline', ['Application', 'Due Diligence', 'Contract', 'Training', 'Go-live'], 1),
                B.table('Applications', 'agent_onboarding', 8, {'n' : 6}),
                B.docs('Due-diligence Checklist', B.di('Business Registration|Verified|Valid', 'Anti-money-laundering Declaration|Pending|Pending', 'Bank Reference|Verified|Valid', 'Local Licence|Expired|Expired'), 4),
            ], 'Vet and activate new international agents', ['New Application|plus|primary']),
            'agent-profile' : Part3.s('Agent Company Profile', [
                B.profile({'avatar' : 'AF', 'title' : 'Atlantic Freight SARL', 'sub' : 'AGT-10080 · Gabon · Agent since 2022', 'badges' : [['Active', 'green']], 'meta' : [['Routes', '12'], ['Commission', '4%'], ['Rating', '4.6 ★'], ['Shipments YTD', '318']], 'actions' : ['Contract|file-signature', 'Edit|edit|primary']}),
                B.info('Company', B.pairs({'Registered Name' : 'Atlantic Freight SARL', 'Reg. No.' : 'GA-LBV-2019-B-0452', 'HQ' : 'Libreville, Gabon', 'Contact' : 'Brigitte Essomba', 'Email' : 'ops@atlanticfreight.ga'}), 6),
                B.info('Commercial Terms', B.pairs({'Commission' : '4% on freight', 'Settlement' : 'Monthly, net 15', 'Currency' : 'XAF / USD', 'Contract Ends' : 'Dec 2027'}), 6),
                B.chart('Shipments by Month', 'bar', 12, {'series' : ['Shipments'], 'labels' : Mock().months(10), 'n' : 10, 'base' : 30, 'var' : 10, 'h' : 200}),
            ], 'Agent details and commercial terms', []),
            'agent-coverage' : Part3.s('Agent Country & Route Coverage', [
                B.map('Coverage Map', 7),
                B.chart('Coverage by Mode', 'donut', 5, {'items' : Part3.donut({'Road' : 54, 'Air' : 26, 'Sea' : 20}), 'sub' : '36'}),
                B.table('Coverage Matrix', 'coverage', 12, {'n' : 8}),
            ], 'Where each agent can deliver', ['Add Coverage|plus|primary']),
            'agent-commissions' : Part3.lst('Agent Commission & Settlement', 'commissions', [
                'Commission (30d)|$62,410|+9%|coins|green', 'Pending|$14,200|+3%|clock|yellow', 'Overdue|$2,180|−10%|alert-triangle|pink', 'Statements|36|+4|file-text|blue',
            ], {'actions' : ['Run Settlement|play|primary']}),
        }, 'pink');
    }

    static vendors()
    {
        return Part3.mod('Vendors & Service Providers', 'package-check', {
            'vendor-directory' : Part3.lst('Vendor & Service Provider Directory', 'vendors', [
                'Vendors|248|+12|package-check|blue', 'Active|231|+9|check-circle|green', 'Spend YTD|$2.8M|+6%|coins|yellow', 'Pending Approval|9|+2|clock|purple',
            ], {'n' : 10, 'actions' : ['Add Vendor|plus|primary']}),
            'agent-contracts' : Part3.s('Agent Performance & Contract Management', [
                B.kpis('On-time Delivery|93.1%|+1.4%|clock|green', 'Disputes|11|−3|alert-circle|pink', 'Contracts Expiring|7|+2|calendar-clock|yellow', 'Avg. Rating|4.5|+0.1|star|blue'),
                B.table('Agent Performance', 'agent_perf', 12, {'n' : 8}),
                B.table('Contracts', 'contracts', 12, {'n' : 6, 'search' : false}),
            ], 'Quality and contract status for agents and vendors', ['Renew Contracts|refresh-cw|primary']),
        }, 'pink');
    }
}

module.exports = Part3;
