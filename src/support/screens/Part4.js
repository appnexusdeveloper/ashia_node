'use strict';
const B = require('../B');
const Mock = require('../Mock');
const P = require('./Presets');

class Part4 {

    static modules()
    {
        return {
            'finance' : Part4.finance(),
            'payments' : Part4.payments(),
            'crm' : Part4.crm(),
            'support' : Part4.support(),
            'hr' : Part4.hr(),
        };
    }

    // ───────────────────────── Step 16
    static finance()
    {
        return P.mod('Finance & Accounting', 'landmark', {
            'finance-dashboard' : P.s('Finance Executive Dashboard', [
                B.kpis('Revenue (30d)|$1,284,320|+18.9%|coins|yellow', 'Gross Profit|$438,110|+26.4%|trending-up|green', 'Receivables|$212,480|−3.1%|receipt|pink', 'Payables|$146,920|+2.4%|credit-card|purple', 'Cash Balance|$684,300|+6.2%|landmark|blue'),
                B.chart('Cash Flow', 'line', 8, {'labels' : Mock.months(11), 'series' : ['Inflow', 'Outflow'], 'base' : 95, 'var' : 15, 'n' : 11}),
                B.chart('Revenue by Currency', 'donut', 4, {'items' : P.donut({'XAF' : 62, 'USD' : 24, 'EUR' : 14}), 'sub' : '$1.28M'}),
                B.table('Latest Invoices', 'invoices', 7, {'n' : 6}),
                B.alerts('Finance Alerts', [['12 invoices overdue > 30 days', 'Total $38,420', '1 h ago', 'red', 'alert-triangle'], ['Reconciliation variance', 'MTN MoMo · $212 unmatched', '3 h ago', 'amber', 'scale'], ['Payout run ready', '86 transporter payouts · $212k', 'Today', 'blue', 'wallet']], 5),
            ], 'Cash, receivables, payables and profitability', ['Close Period|lock', 'New Invoice|plus|primary']),
            'revenue-management' : P.s('Revenue Management', [
                B.kpis('Revenue (MTD)|$1,284,320|+18.9%|coins|yellow', 'Target|$1,400,000|—|target|blue', 'Achievement|91.7%|+4%|gauge|green', 'Projected|$1.46M|+6%|trending-up|purple'),
                B.chart('Revenue by Month', 'bar', 8, {'labels' : Mock.months(11), 'series' : ['Revenue'], 'base' : 1050, 'var' : 160, 'n' : 11}),
                B.chart('By Service', 'donut', 4, {'items' : P.donut({'Road Freight' : 42, 'International' : 24, 'Air' : 14, 'Sea' : 12, 'Warehousing' : 8}), 'sub' : '$1.28M'}),
                B.table('Revenue by Stream', 'revenue_lines', 12, {'search' : false}),
            ], 'Track revenue against target', ['Export|download|primary']),
            'customer-invoices' : P.lst('Customer Invoices', 'invoices', [
                'Invoiced (30d)|$1.28M|+18.9%|receipt|blue', 'Paid|$1.07M|+11%|check-circle|green', 'Outstanding|$212k|−3%|clock|yellow', 'Overdue|$38k|−12%|alert-triangle|pink',
            ], {'n' : 12, 'tabs' : ['All', 'Paid', 'Pending', 'Overdue', 'Draft'], 'actions' : ['Export|download', 'Create Invoice|plus|primary']}),
            'transporter-payments' : P.lst('Transporter Payments', 'transporter_pay', [
                'Payable (30d)|$146,920|+2.4%|credit-card|purple', 'Paid|$98,420|+6%|check-circle|green', 'Scheduled|$48,500|+4%|calendar|blue', 'Disputed|$3,120|−1|alert-circle|pink',
            ], {'actions' : ['Run Payout|play|primary']}),
            'driver-payments' : P.lst('Driver Payments & Allowances', 'driver_pay', [
                'Driver Payouts|$86,420|+4%|wallet|blue', 'Allowances|$24,180|+2%|coins|yellow', 'Bonuses|$8,420|+11%|gift|green', 'Pending|$12,300|−6%|clock|pink',
            ], {'actions' : ['Run Payroll|play|primary']}),
            'agent-commission-pay' : P.lst('Agent Commissions', 'commissions', [
                'Owed|$62,410|+9%|coins|yellow', 'Paid|$48,210|+6%|check-circle|green', 'Overdue|$2,180|−10%|alert-triangle|pink', 'Agents|36|+4|handshake|blue',
            ], {'actions' : ['Run Settlement|play|primary']}),
            'expenses' : P.lst('Expense Management', 'expenses', [
                'Expenses (30d)|$412k|+5%|credit-card|pink', 'Pending Approval|$24k|+3|clock|yellow', 'Over Budget|3 depts|+1|alert-triangle|purple', 'Reimbursed|$18k|+2%|check-circle|green',
            ], {'tabs' : ['All', 'Pending', 'Approved', 'Rejected'], 'actions' : ['New Expense|plus|primary'], 'extra' : [B.table('Monthly Budgets by Category', 'expense_budgets', 12, {'n' : 8, 'search' : false})]}),
            'receivables-payables' : P.s('Accounts Receivable & Payable', [
                B.kpis('Receivables|$212,480|−3.1%|arrow-down-left|green', 'Payables|$146,920|+2.4%|arrow-up-right|pink', 'DSO|34 days|−2|timer|yellow', 'DPO|41 days|+1|timer|blue'),
                B.chart('Ageing Buckets', 'bar', 6, {'labels' : ['Current', '1–30', '31–60', '61–90', '90+'], 'series' : ['Receivable', 'Payable'], 'n' : 5, 'base' : 60, 'var' : 40}),
                B.table('Ageing Report', 'arap', 6, {'n' : 6, 'search' : false}),
            ], 'Ageing and collection management', ['Send Reminders|send|primary']),
            'reconciliation' : P.s('Bank & Mobile Money Reconciliation', [
                B.kpis('Reconciled|96.4%|+1.2%|check-circle|green', 'Unmatched|$2,840|−18%|alert-circle|yellow', 'Disputed|$212|0|alert-triangle|pink', 'Sources|6|0|landmark|blue'),
                B.table('Reconciliation Queue', 'recon', 12, {'n' : 8, 'tabs' : ['All', 'Reconciled', 'Pending', 'Disputed']}),
            ], 'Match bank and mobile-money statements to invoices', ['Import Statement|upload', 'Auto-match|wand-2|primary']),
            'profitability' : P.s('Profitability & Financial Statements', [
                B.kpis('Gross Margin|34.1%|+2.1%|percent|green', 'Operating Margin|18.7%|+1.4%|trending-up|blue', 'EBITDA|$241k|+9%|coins|yellow', 'Net Profit|$198k|+7%|banknote|purple'),
                B.chart('Profit by Service', 'bar', 6, {'labels' : ['Road', 'Intl', 'Air', 'Sea', 'WH'], 'series' : ['Profit'], 'n' : 5, 'base' : 80, 'var' : 40}),
                B.tabs(['Income Statement', 'Balance Sheet', 'Cash Flow']),
                B.table('Income Statement – Oct 2026', 'statements', 6, {'search' : false}),
                B.table('Depreciation, Interest & Tax (enter to compute Net Profit)', 'finance_adjustments', 12, {'n' : 8, 'search' : false}),
            ], 'P&L, balance sheet and margin analysis', ['Export|download|primary']),
        }, 'yellow');
    }

    // ───────────────────────── Step 17
    static payments()
    {
        return P.mod('Payments & Wallets', 'wallet', {
            'gateway-config' : P.s('Payment Gateway Configuration', [
                B.cards('Connected Providers', B.ci('smartphone|Orange Money|Mobile money · Cameroon|Connected|99.1%', 'smartphone|MTN Mobile Money|Mobile money · Cameroon|Connected|98.7%', 'credit-card|Stripe|Cards · Global|Connected|99.4%', 'landmark|Flutterwave|Cards & transfers|Connected|97.9%', 'landmark|Afriland Bank API|Bank transfers|Degraded|91.0%'), 12, 3),
                B.form('Orange Money – Credentials', [B.f('Merchant ID', 'text', 'OM-ASHIA-4481'), B.f('API Key', 'password', 'sk_live_xxxxxxxxx'), B.f('Callback URL', 'text', 'https://api.ashialogistics.com/pay/om'), B.f('Mode', 'select', 'Live', 1, ['Live', 'Sandbox'])], 8, {'buttons' : ['Test Connection', 'Save']}),
                B.toggles('Options', [['Enable partial payments', 'Customers can pay in instalments', true], ['Auto-reconcile', 'Match payments automatically', true], ['Fee pass-through', 'Customer pays gateway fee', false]], 4),
            ], 'Connect and configure payment providers', []),
            'transactions' : P.lst('Payment Transaction Management', 'transactions', [
                'Transactions (30d)|18,420|+9%|credit-card|blue', 'Volume|$1.07M|+11%|coins|green', 'Failed|2.1%|−0.4%|x-circle|pink', 'Avg. Value|$58|+2%|receipt|yellow',
            ], {'n' : 12, 'tabs' : ['All', 'Success', 'Pending', 'Failed'], 'actions' : ['Export|download']}),
            'verification' : P.s('Payment Verification & Reconciliation', [
                B.kpis('Awaiting Verification|42|+6|clock|yellow', 'Verified Today|318|+9%|check-circle|green', 'Mismatches|7|−2|alert-triangle|pink'),
                B.table('Manual Verification Queue', 'transactions', 8, {'n' : 8, 'select' : true}),
                B.docs('Proof of Payment – TXN-48900', B.di('Bank slip.jpg|Uploaded by customer|Pending', 'SMS confirmation.png|Auto-attached|Valid'), 4),
            ], 'Confirm manual and bank-transfer payments', ['Verify Selected|check|primary']),
            'refunds-disputes' : P.lst('Refund & Dispute Management', 'refunds', [
                'Open Cases|48|+6|alert-circle|pink', 'Refunded (30d)|$12,480|+4%|undo|yellow', 'Disputes Won|71%|+3%|trophy|green', 'Avg. Resolution|3.2 d|−0.4|timer|blue',
            ], {'tabs' : ['All', 'Refund', 'Dispute', 'Chargeback'], 'actions' : ['New Refund|plus|primary']}),
            'wallets' : P.s('Wallets – Customers & Partners', [], 'Balances, ledger, add or deduct money (test money while not live)', []),
            'marketplace-finance' : P.s('Commission, Earnings & Withdrawals', [], 'ASHIA commission, transporter liabilities, refunds and payout requests', []),
            'wallet-admin' : P.lst('Customer Wallet Administration', 'wallets', [
                'Active Wallets|4,820|+210|wallet|blue', 'Total Balance|$412k|+8%|coins|green', 'Top-ups (30d)|$186k|+12%|plus-circle|yellow', 'Frozen|9|+1|snowflake|pink',
            ], {'actions' : ['Adjust Balance|sliders-horizontal|primary']}),
            'provider-management' : P.lst('Payment Provider Management', 'gateways', [
                'Providers|5|0|plug|blue', 'Avg. Success|97.2%|+0.4%|check-circle|green', 'Avg. Fee|1.7%|−0.1%|percent|yellow', 'Volume (30d)|$1.07M|+11%|coins|purple',
            ], {'actions' : ['Add Provider|plus|primary']}),
            'settlement-reports' : P.s('Settlement & Transaction Reports', [
                B.chart('Settlement Volume', 'bar', 7, {'series' : ['Gross', 'Net'], 'n' : 8, 'base' : 120, 'var' : 30}),
                B.chart('By Provider', 'donut', 5, {'items' : P.donut({'Orange Money' : 38, 'MTN MoMo' : 31, 'Stripe' : 16, 'Flutterwave' : 10, 'Bank' : 5}), 'sub' : '$1.07M'}),
                B.table('Settlements', 'settlements', 12, {'n' : 8}),
            ], 'Provider settlements and fees', ['Export|download|primary']),
        }, 'yellow');
    }

    // ───────────────────────── Step 18
    static crm()
    {
        return P.mod('CRM & Marketing', 'megaphone', {
            'crm-dashboard' : P.s('CRM Dashboard', [
                B.kpis('Open Leads|486|+42|target|blue', 'Pipeline Value|$2.4M|+14%|coins|yellow', 'Win Rate|34%|+3%|trophy|green', 'Avg. Deal|$18.4k|+6%|receipt|purple'),
                B.chart('Pipeline by Stage', 'hbar', 5, {'items' : P.donut({'New' : 142, 'Contacted' : 118, 'Qualified' : 94, 'Proposal' : 62, 'Won' : 70})}),
                B.chart('Leads vs Won', 'line', 7, {'series' : ['Leads', 'Won'], 'base' : 60, 'var' : 15}),
                B.table('Hot Leads', 'leads', 12, {'n' : 5}),
            ], 'Sales and relationship overview', ['New Lead|plus|primary']),
            'leads' : P.lst('Customer Leads & Enquiries', 'leads', [
                'Leads|486|+42|target|blue', 'New (7d)|88|+14|sparkles|yellow', 'Qualified|94|+9|check-circle|green', 'Lost|31|−4|x-circle|pink',
            ], {'n' : 12, 'tabs' : ['All', 'New', 'Contacted', 'Qualified', 'Proposal'], 'actions' : ['Import|upload', 'Add Lead|plus|primary']}),
            'sales-pipeline' : P.s('Sales Pipeline', [
                B.board('Pipeline', {
                    'New' : [['Cement Co. Ltd', '$24k', 'Website'], ['Pan-African Retail', '$62k', 'Referral'], ['Nord Cotton Union', '$18k', 'Trade fair']],
                    'Contacted' : [['Congo Mining Corp', '$88k', 'LinkedIn'], ['Kribi Port Services', '$34k', 'Cold call']],
                    'Qualified' : [['Bangui Agro Export', '$41k', 'Referral'], ['Equatorial Cargo SA', '$27k', 'Website']],
                    'Proposal' : [['Savana Cement Ltd.', '$120k', 'Referral'], ['Gabon Timber Co.', '$76k', 'Trade fair']],
                    'Won' : [['Cameroon Breweries', '$210k', 'Referral']],
                }),
            ], 'Drag deals through the stages', ['Add Deal|plus|primary']),
            'corporate-relationships' : P.s('Corporate Relationship Management', [
                B.kpis('Key Accounts|64|+3|star|yellow', 'Reviews Due|11|+2|calendar-clock|blue', 'At-risk Accounts|7|−1|alert-triangle|pink', 'Satisfaction|4.7|+0.1|smile|green'),
                B.table('Key Accounts', 'corporates', 8, {'n' : 8}),
                B.timeline('Recent Interactions', B.tl('QBR with Douala Trading|Renewal discussed · +12% volume|Today|green', 'Call – Afrimart SA|Complaint about delays|Yesterday|amber', 'Contract signed – Sonara|2-year agreement|Nov 05|blue'), 4),
            ], 'Account plans, meetings and health', []),
            'campaigns' : P.lst('Marketing Campaign Management', 'campaigns', [
                'Live Campaigns|6|+1|megaphone|blue', 'Reach (30d)|48.2k|+12%|users|purple', 'Avg. Open Rate|42%|+3%|mail-open|green', 'Conversions|486|+18%|target|yellow',
            ], {'actions' : ['New Campaign|plus|primary']}),
            'offers' : P.lst('Promotional Offers & Discount Codes', 'offers', [
                'Active Codes|8|+2|ticket|blue', 'Redemptions (30d)|1,240|+22%|check-circle|green', 'Discount Cost|$14.8k|+9%|coins|pink', 'Avg. Uplift|+11%|+2%|trending-up|yellow',
            ], {'actions' : ['Create Code|plus|primary']}),
            'channels' : P.s('Email, SMS & Push Campaigns', [
                B.kpis('Emails Sent|28,420|+9%|mail|blue', 'SMS Sent|12,880|+14%|message-square|green', 'Push Sent|44,210|+21%|bell|purple', 'Delivery Rate|98.2%|+0.4%|check-circle|yellow'),
                B.form('Compose Campaign', [B.f('Campaign Name', 'text', 'Harmattan Season Promo'), B.f('Channel', 'select', 'Email + SMS', 1, ['Email', 'SMS', 'Push', 'Email + SMS']), B.f('Audience', 'select', 'Corporate customers', 1, ['All customers', 'Corporate customers', 'Inactive 90d']), B.f('Schedule', 'date', '2026-11-15'), B.f('Message', 'textarea', 'Ship before Dec 1 and enjoy 10% off all road freight bookings.', 2)], 7, {'buttons' : ['Save Draft', 'Schedule']}),
                B.chart('Engagement', 'donut', 5, {'items' : P.donut({'Opened' : 42, 'Clicked' : 14, 'Unread' : 38, 'Bounced' : 6}), 'sub' : '28.4k'}),
            ], 'Compose and send campaigns', []),
            'templates' : P.s('Communication Templates & History', [
                B.table('Templates', 'templates', 6, {'n' : 6}),
                B.table('Send History', 'comm_history', 6, {'n' : 8}),
            ], 'Reusable messages and delivery history', ['New Template|plus|primary']),
        }, 'pink');
    }

    // ───────────────────────── Step 19
    static support()
    {
        return P.mod('Support & Claims', 'headset', {
            'support-dashboard' : P.s('Support Dashboard', [
                B.kpis('Open Tickets|184|+12|inbox|blue', 'Avg. First Response|18 min|−4|timer|green', 'SLA Breached|9|+2|alert-triangle|pink', 'CSAT|4.6 / 5|+0.1|smile|yellow', 'Resolved Today|212|+26|check-circle|purple'),
                B.chart('Tickets by Channel', 'donut', 4, {'items' : P.donut({'App' : 42, 'Phone' : 28, 'Email' : 18, 'WhatsApp' : 12}), 'sub' : '184'}),
                B.chart('Ticket Volume', 'line', 8, {'series' : ['Opened', 'Resolved'], 'base' : 120, 'var' : 30}),
                B.table('Needs Attention', 'tickets', 12, {'n' : 6}),
            ], 'Customer, transporter and driver support', ['New Ticket|plus|primary']),
            'customer-tickets' : P.lst('Customer Support Tickets', 'tickets', [
                'Open|184|+12|inbox|blue', 'Unassigned|23|+4|user-x|yellow', 'SLA at Risk|14|+3|timer|pink', 'Resolved (24h)|212|+26|check-circle|green',
            ], {'n' : 12, 'tabs' : ['All', 'Open', 'In Progress', 'Escalated', 'Resolved'], 'actions' : ['New Ticket|plus|primary']}),
            'transporter-tickets' : P.lst('Transporter Support Tickets', 'tickets', [
                'Open|48|+5|inbox|pink', 'Payment Queries|19|+3|wallet|yellow', 'Contract Queries|8|−1|file-text|blue', 'Avg. Resolution|5.2 h|−0.6h|timer|green',
            ], {'actions' : ['New Ticket|plus|primary']}),
            'driver-tickets' : P.lst('Driver Support Tickets', 'tickets', [
                'Open|62|+8|inbox|sky', 'Urgent (on trip)|7|+2|siren|pink', 'App Issues|21|+4|smartphone|yellow', 'Avg. Resolution|2.4 h|−0.3h|timer|green',
            ], {'actions' : ['New Ticket|plus|primary']}),
            'complaints' : P.lst('Shipment Complaints', 'complaints', [
                'Open|64|+5|message-square-warning|pink', 'Delay Complaints|31|+3|clock|yellow', 'Damage|14|−2|package-x|purple', 'Resolution Rate|92%|+2%|check-circle|green',
            ], {'actions' : ['Log Complaint|plus|primary']}),
            'claims' : P.lst('Damage & Loss Claims', 'claims', [
                'Open Claims|42|+4|shield-alert|pink', 'Claimed|$84,200|+6%|coins|yellow', 'Approved|$51,300|+3%|check-circle|green', 'Avg. Settlement|9 d|−1|timer|blue',
            ], {'tabs' : ['All', 'Under Review', 'Approved', 'Rejected'], 'actions' : ['New Claim|plus|primary']}),
            'refund-compensation' : P.s('Refund & Compensation Approval', [
                B.kpis('Awaiting Approval|26|+4|check-square|yellow', 'Approved (30d)|$18,420|+5%|check-circle|green', 'Rejected|8|0|x-circle|pink'),
                B.table('Approval Queue', 'refunds', 7, {'n' : 8, 'select' : true}),
                B.form('Decision', [B.f('Case', 'select', 'RFD-10090', 1, ['RFD-10090', 'RFD-10077']), B.f('Compensation Type', 'select', 'Full refund', 1, ['Full refund', 'Partial refund', 'Wallet credit', 'Voucher']), B.f('Amount (USD)', 'number', '212'), B.f('Comment', 'textarea', '', 1)], 5, {'cols' : 1, 'buttons' : ['Reject', 'Approve']}),
            ], 'Authorise refunds and compensation', []),
            'escalations' : P.lst('Escalation & Resolution Management', 'escalations', [
                'Escalated|17|+3|siren|pink', 'Resolved (7d)|42|+8|check-circle|green', 'Avg. Age|1.4 d|−0.2|timer|yellow', 'Legal Risk|2|0|scale|purple',
            ], {'actions' : ['Escalate Case|arrow-up-right|primary']}),
        }, 'blue');
    }

    // ───────────────────────── Step 21
    static hr()
    {
        const ev = [{'d' : 4, 't' : 'Fatou – Annual leave', 'c' : 'blue'}, {'d' : 11, 't' : 'Public holiday', 'c' : 'red'}, {'d' : 17, 't' : 'Safety training', 'c' : 'green'}, {'d' : 18, 't' : 'Eric – Sick leave', 'c' : 'amber'}, {'d' : 24, 't' : 'Q4 review', 'c' : 'blue'}];
        return P.mod('HR & Employees', 'users-round', {
            'hr-dashboard' : P.s('Employee Management Dashboard', [
                B.kpis('Employees|612|+14|users|blue', 'Present Today|562|+8|user-check|green', 'On Leave|34|−3|plane|yellow', 'Open Positions|23|+4|user-plus|purple', 'Attrition (12m)|6.2%|−0.8%|trending-down|pink'),
                B.chart('Headcount by Department', 'hbar', 6, {'items' : P.donut({'Operations' : 214, 'Dispatch' : 96, 'Finance' : 58, 'Sales' : 74, 'Support' : 88, 'IT' : 32})}),
                B.chart('Hires vs Exits', 'bar', 6, {'labels' : Mock.months(8), 'series' : ['Hires', 'Exits'], 'n' : 8, 'base' : 10, 'var' : 5}),
                B.table('New Joiners', 'employees', 12, {'n' : 5}),
            ], 'People overview', ['Add Employee|plus|primary']),
            'employee-directory' : P.lst('Employee Directory', 'employees', [
                'Employees|612|+14|users|blue', 'Departments|8|0|network|purple', 'Branches|18|+2|map-pin|yellow', 'Avg. Tenure|3.8 yrs|+0.2|clock|green',
            ], {'n' : 12, 'actions' : ['Import|upload', 'Add Employee|plus|primary']}),
            'employee-profile' : P.s('Employee Profile', [
                B.profile({'avatar' : 'LN', 'title' : 'Linda Ngono', 'sub' : 'EMP-10112 · Dispatch Manager · Douala (HQ)', 'badges' : [['Active', 'green']], 'meta' : [['Department', 'Dispatch'], ['Joined', 'Mar 2019'], ['Manager', 'Gyan Jaiswal'], ['Phone', '+237 677 220 090']], 'actions' : ['Message|message-square', 'Edit|edit|primary']}),
                B.tabs(['Overview', 'Employment', 'Leave', 'Performance', 'Documents']),
                B.info('Personal', B.pairs({'Full Name' : 'Linda Ngono', 'Email' : 'linda.ngono@ashialogistics.com', 'DOB' : '22 Aug 1990', 'Emergency Contact' : 'Paul Ngono · +237 655 000 118'}), 4),
                B.info('Employment', B.pairs({'Designation' : 'Dispatch Manager', 'Contract' : 'Permanent', 'Salary Band' : 'M3', 'Probation' : 'Completed'}), 4),
                B.info('Leave Balance', B.pairs({'Annual' : '14 days', 'Sick' : '9 days', 'Taken (YTD)' : '8 days', 'Pending' : '0'}), 4),
            ], 'Employee record', []),
            'departments' : P.lst('Department & Designation Management', 'departments', [
                'Departments|8|0|network|blue', 'Designations|54|+3|badge|purple', 'Largest|Operations|214|users|yellow', 'Vacancies|23|+4|user-plus|green',
            ], {'actions' : ['Add Department|plus|primary']}),
            'attendance-leave' : P.s('Attendance & Leave Management', [
                B.kpis('Present|562|+8|user-check|green', 'Absent|16|−2|user-x|pink', 'On Leave|34|−3|plane|yellow', 'Late Arrivals|27|+4|clock|blue'),
                B.table('Today\'s Attendance', 'attendance', 7, {'n' : 8}),
                B.calendar('Leave Calendar', 5, ev),
                B.table('Leave Requests', 'leave', 12, {'n' : 6, 'tabs' : ['Pending', 'Approved', 'Rejected']}),
            ], 'Daily attendance and leave approvals', ['Approve Selected|check|primary']),
            'internal-tasks' : P.s('Internal Task & Approval Management', [
                B.board('Task Board', {
                    'To Do' : [['Review driver KYC batch', 'Due Nov 12', 'High'], ['Update SOP document', 'Due Nov 15', 'Low']],
                    'In Progress' : [['Approve Q4 tariff update', 'Due Nov 11', 'High'], ['Audit Kribi warehouse', 'Due Nov 14', 'Medium']],
                    'Review' : [['Sign Equatorial Cargo contract', 'Due Nov 10', 'High']],
                    'Done' : [['Close October books', 'Done Nov 08', 'Medium']],
                }),
                B.table('My Tasks', 'tasks', 12, {'n' : 6}),
            ], 'Assign and approve internal work', ['New Task|plus|primary']),
            'employee-performance' : P.lst('Employee Performance & Targets', 'emp_perf', [
                'Avg. Rating|4.2|+0.1|star|yellow', 'Targets Met|68%|+4%|target|green', 'Reviews Due|42|+6|calendar-clock|blue', 'Top Performers|58|+5|trophy|purple',
            ], {'actions' : ['Start Review Cycle|play|primary']}),
            'announcements' : P.s('Internal Communication & Announcements', [
                B.form('New Announcement', [B.f('Title', 'text', 'Public holiday schedule – December'), B.f('Audience', 'select', 'All Staff', 1, ['All Staff', 'Operations', 'Finance', 'Branches']), B.f('Pin to dashboard', 'select', 'Yes', 1, ['Yes', 'No']), B.f('Message', 'textarea', 'Please note the office closures between Dec 24 and Jan 2.', 2)], 5, {'buttons' : ['Save Draft', 'Publish']}),
                B.table('Announcements', 'announcements', 7, {'n' : 6}),
            ], 'Company-wide communication', []),
        }, 'blue');
    }
}

module.exports = Part4;
