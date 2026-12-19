'use strict';
/** HR & Employees: additive only. Extends employees/departments, adds hr_* tables. Never drops or truncates data. */
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const ts = S.timestamps();
    const n = (c) => c.nullable();
    await S.addColumns('employees', {
      first_name: n(S.string(80)), last_name: n(S.string(80)), email: n(S.string(150)), phone: n(S.string(40)), dob: n(S.date()), gender: n(S.string(20)),
      address: n(S.string(255)), country: n(S.string(60)), state: n(S.string(60)), city: n(S.string(60)), postal_code: n(S.string(20)),
      emergency_name: n(S.string(120)), emergency_phone: n(S.string(40)), employment_type: n(S.string(30)), designation_id: n(S.bigint()), manager_id: n(S.bigint()),
      work_location: n(S.string(120)), probation_months: n(S.integer()), end_date: n(S.date()), salary_type: n(S.string(30)), pay_frequency: n(S.string(30)),
      salary_amount: n(S.decimal(14, 2)), salary_ref: n(S.string(60)), user_id: n(S.bigint()), photo: n(S.string(255)), approval_status: n(S.string(20)),
    });
    await S.addColumns('departments', { code: n(S.string(20)), head_id: n(S.bigint()), branch: n(S.string(80)), description: n(S.text()) });
    await S.index('employees', 'email'); await S.index('employees', 'manager_id'); await S.index('departments', 'code', { unique: true });
    await S.create('hr_designations', { id: S.id(), name: S.string(120), code: S.string(20).unique(), department_id: S.fk('departments'), job_level: n(S.string(30)), reports_to_id: n(S.bigint()), description: n(S.text()), status: S.string(20).def('Active'), ...ts });
    await S.create('hr_history', { id: S.id(), employee_id: S.fk('employees').index(), kind: S.string(30).index(), from_val: n(S.string(255)), to_val: n(S.string(255)), note: n(S.text()), actor: n(S.string(120)), ...ts });
    await S.create('hr_documents', { id: S.id(), employee_id: S.fk('employees').index(), doc_type: S.string(40), filename: S.string(255), path: S.string(255), mime: n(S.string(100)), size: n(S.integer()), uploaded_by: n(S.string(120)), ...ts });
    await S.create('hr_shifts', { id: S.id(), name: S.string(60).unique(), start_time: S.string(5), end_time: S.string(5), grace_min: S.integer().def(10), break_min: S.integer().def(60), ...ts });
    await S.create('hr_attendance', { id: S.id(), employee_id: S.fk('employees').index(), att_date: S.date().index(), shift_id: n(S.bigint()), check_in: n(S.string(5)), check_out: n(S.string(5)), hours: S.decimal(5, 2).def(0), overtime: S.decimal(5, 2).def(0), status: S.string(20), late_min: S.integer().def(0), early_min: S.integer().def(0), break_min: S.integer().def(0), source: S.string(20).def('Manual'), remarks: n(S.string(255)), ...ts });
    await S.index('hr_attendance', ['employee_id', 'att_date'], { unique: true });
    await S.create('hr_att_corrections', { id: S.id(), attendance_id: S.fk('hr_attendance'), employee_id: S.fk('employees'), new_in: n(S.string(5)), new_out: n(S.string(5)), new_status: n(S.string(20)), reason: S.string(255), status: S.string(20).def('Pending'), requested_by: n(S.string(120)), decided_by: n(S.string(120)), remarks: n(S.string(255)), ...ts });
    await S.create('hr_leave_types', { id: S.id(), name: S.string(60).unique(), code: S.string(10).unique(), days_per_year: S.decimal(5, 1).def(0), paid: S.boolean().def(true), needs_doc: S.boolean().def(false), hr_approval: S.boolean().def(false), status: S.string(20).def('Active'), ...ts });
    await S.create('hr_leave_balances', { id: S.id(), employee_id: S.fk('employees'), leave_type_id: S.fk('hr_leave_types'), year: S.integer(), entitled: S.decimal(5, 1).def(0), used: S.decimal(5, 1).def(0), ...ts });
    await S.index('hr_leave_balances', ['employee_id', 'leave_type_id', 'year'], { unique: true });
    await S.create('hr_holidays', { id: S.id(), name: S.string(120), hol_date: S.date().unique(), ...ts });
    await S.create('hr_leaves', { id: S.id(), employee_id: S.fk('employees').index(), leave_type_id: S.fk('hr_leave_types'), start_date: S.date(), end_date: S.date(), days: S.decimal(5, 1), reason: S.string(500), contact: n(S.string(120)), doc_path: n(S.string(255)), approver_id: n(S.bigint()), status: S.string(20).def('Pending').index(), remarks: n(S.string(255)), ...ts });
    await S.create('hr_approvals', { id: S.id(), entity: S.string(30).index(), entity_id: S.bigint(), level: S.integer().def(1), action: S.string(30), actor: n(S.string(120)), remarks: n(S.string(255)), ...ts });
    await S.index('hr_approvals', ['entity', 'entity_id']);
    await S.create('hr_tasks', { id: S.id(), title: S.string(200), description: n(S.text()), department_id: n(S.bigint()), assignee_id: n(S.bigint()).index(), assigned_by: n(S.string(120)), manager_id: n(S.bigint()), category: S.string(40), priority: S.string(10).def('Medium'), start_date: n(S.date()), due_date: n(S.date()), expected_date: n(S.date()), instructions: n(S.text()), needs_approval: S.boolean().def(true), progress: S.integer().def(0), status: S.string(20).def('Draft').index(), attachment: n(S.string(255)), ...ts });
    await S.create('hr_task_log', { id: S.id(), task_id: S.fk('hr_tasks').index(), kind: S.string(20), body: n(S.text()), from_status: n(S.string(20)), to_status: n(S.string(20)), actor: n(S.string(120)), file_path: n(S.string(255)), ...ts });
    await S.create('hr_targets', { id: S.id(), employee_id: S.fk('employees').index(), period: S.string(20), category: S.string(40), description: S.string(255), measure: S.string(30).def('Number'), target_value: S.decimal(14, 2), actual_value: S.decimal(14, 2).def(0), weight: S.decimal(5, 2).def(1), due_date: n(S.date()), assigned_by: n(S.string(120)), status: S.string(20).def('Assigned'), ...ts });
    await S.create('hr_reviews', { id: S.id(), employee_id: S.fk('employees').index(), reviewer: n(S.string(120)), period: S.string(20), goals: n(S.text()), quality: n(S.integer()), productivity: n(S.integer()), teamwork: n(S.integer()), communication: n(S.integer()), attendance_score: n(S.integer()), target_score: n(S.decimal(5, 1)), overall: n(S.decimal(4, 2)), manager_feedback: n(S.text()), employee_feedback: n(S.text()), improvement_plan: n(S.text()), review_date: n(S.date()), next_review: n(S.date()), status: S.string(20).def('Draft').index(), ...ts });
    await S.create('hr_announcements', { id: S.id(), title: S.string(200), body: S.text(), category: S.string(40), department_id: n(S.bigint()), branch: n(S.string(80)), target_ids: n(S.text()), priority: S.string(10).def('Normal'), publish_at: n(S.timestamp()), expires_at: n(S.date()), attachment: n(S.string(255)), published_by: n(S.string(120)), company_wide: S.boolean().def(false), status: S.string(20).def('Draft').index(), ...ts });
    await S.create('hr_reads', { id: S.id(), announcement_id: S.fk('hr_announcements'), employee_id: S.fk('employees'), read_at: n(S.timestamp()), ack_at: n(S.timestamp()), ...ts });
    await S.index('hr_reads', ['announcement_id', 'employee_id'], { unique: true });
    await S.create('hr_notifications', { id: S.id(), employee_id: n(S.bigint()).index(), type: S.string(40), title: S.string(200), body: n(S.string(255)), link: n(S.string(255)), read_at: n(S.timestamp()), ...ts });
  },
  async down() { /* additive-only migration: never drops HR data */ },
};
