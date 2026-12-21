'use strict';

/** Role → portal module access. '*' = every module. Dashboard is open to all signed-in users. */
class Access {
  static canWrite(u) {
    if (!(u && u.is_active)) return false;
    const dbw = u.role === 'super_admin' ? null : Access.iam().canWriteRole(u.role);   // DB-defined roles (IAM) decide when known
    if (dbw !== null && dbw !== undefined) return dbw;
    return !Access.READ_ONLY.includes(u.role);
  }

  static can(u, module) {
    if (!u || !u.is_active) {
      return false;
    }
    if (module === 'dashboard') {
      return true;
    }
    if (u.role !== 'super_admin') { const dbv = Access.iam().moduleAllowed(u.role, module); if (dbv !== null && dbv !== undefined) return dbv; }
    const role = (u.role !== undefined && u.role !== null) ? u.role : 'super_admin';
    const def = Object.prototype.hasOwnProperty.call(Access.ROLES, role) ? Access.ROLES[role] : null;
    const mods = (def && def.modules !== undefined && def.modules !== null) ? def.modules : [];
    return mods === '*' || mods.includes(module);
  }
}

Access.iam = () => { try { return require('../services/Iam'); } catch (_) { return { moduleAllowed: () => null, canWriteRole: () => null }; } };

Access.ROLES = {
  super_admin: { label: 'Super Admin', modules: '*' },
  operations_manager: { label: 'Operations Manager', modules: ['trade', 'business', 'global-ops', 'shipments', 'bookings', 'pricing', 'dispatch', 'marketplace', 'international', 'warehouse', 'smart-wms', 'customers', 'transporters', 'drivers', 'fleet', 'branches', 'agents', 'vendors', 'support', 'reports'] },
  dispatcher: { label: 'Dispatcher', modules: ['business', 'global-ops', 'shipments', 'bookings', 'dispatch', 'drivers', 'fleet'] },
  finance_manager: { label: 'Finance Manager', modules: ['support', 'business', 'smart-wms', 'finance', 'payments', 'pricing', 'customers', 'branches', 'agents', 'vendors', 'reports'] },
  viewer: { label: 'Viewer', modules: ['global-ops', 'shipments', 'reports', 'vendors'] },
  auditor: { label: 'Auditor', modules: ['support', 'reports', 'finance', 'users', 'monitoring', 'branches', 'agents', 'vendors'] },
  support_lead: { label: 'Support Lead', modules: ['support', 'customers', 'shipments', 'crm'] },
  support_agent: { label: 'Support Agent', modules: ['support', 'customers', 'shipments'] },
  sales_executive: { label: 'Sales Executive', modules: ['crm', 'customers', 'pricing'] },
  marketing_executive: { label: 'Marketing Executive', modules: ['crm'] },
  hr_manager: { label: 'HR Manager', modules: ['hr', 'drivers', 'branches'] },
  hr_executive: { label: 'HR Executive', modules: ['hr'] },
  department_manager: { label: 'Department Manager', modules: ['hr'] },
  employee: { label: 'Employee', modules: ['hr'] },
  branch_manager: { label: 'Branch Manager', modules: ['global-ops', 'shipments', 'bookings', 'customers', 'branches', 'warehouse', 'smart-wms', 'reports'] },
  warehouse_admin: { label: 'Warehouse Administrator', modules: ['smart-wms', 'warehouse', 'reports'] },
  warehouse_manager: { label: 'Warehouse Manager', modules: ['smart-wms', 'warehouse', 'reports'] },
  inventory_manager: { label: 'Inventory Manager', modules: ['smart-wms', 'warehouse'] },
  warehouse_operator: { label: 'Warehouse Operator', modules: ['smart-wms'] },
  receiving_staff: { label: 'Receiving Staff', modules: ['smart-wms'] },
  dispatch_staff: { label: 'Dispatch Staff', modules: ['smart-wms'] },
  security_personnel: { label: 'Security Personnel', modules: ['smart-wms'] },
  finance_billing: { label: 'Finance/Billing Staff', modules: ['smart-wms', 'finance', 'payments'] },
  customs_documentation_officer: { label: 'Customs & Documentation Officer', modules: ['international', 'trade', 'shipments', 'bookings', 'reports'] },
  border_operations_coordinator: { label: 'Border Operations Coordinator', modules: ['international', 'global-ops', 'shipments', 'dispatch', 'reports'] },
  pricing_procurement: { label: 'Pricing & Procurement', modules: ['international', 'pricing', 'bookings', 'marketplace', 'reports'] },
  shipper: { label: 'Shipper (Customer)', modules: ['marketplace'] },
  transporter: { label: 'Transporter Partner', modules: ['marketplace'] },
};

/** Roles that may only view; every create/edit/delete is refused. */
Access.READ_ONLY = ['viewer', 'auditor'];

module.exports = Access;
