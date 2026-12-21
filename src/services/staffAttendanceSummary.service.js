// End-of-month staff attendance summary (Tech Team Change Request §1.6):
// total days present per panel staff member for a calendar month. A day
// counts as present when the person has a check-in that day.
const pad = (n) => String(n).padStart(2, '0');

async function monthSummary(ym) {
  const { StaffAttendance, User } = require('../models');
  const { Op } = require('sequelize');
  const rbac = require('./rbac.service');
  const [y, m] = ym.split('-').map(Number);
  const from = `${ym}-01`;
  const to = `${ym}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
  const rows = await StaffAttendance.findAll({ where: { work_date: { [Op.gte]: from, [Op.lte]: to } } });
  const users = await User.findAll({ where: { is_active: true, role: rbac.STAFF_ROLES }, attributes: ['id', 'name', 'role'], order: [['name', 'ASC']] });
  const per = new Map(users.map((u) => [u.id, { user_id: u.id, name: u.name, role: u.role, days_present: 0, hours: 0 }]));
  for (const r of rows) {
    if (!r.check_in) continue;
    if (!per.has(r.user_id)) per.set(r.user_id, { user_id: r.user_id, name: r.user_name, role: r.user_role, days_present: 0, hours: 0 });
    const p = per.get(r.user_id);
    p.days_present += 1;
    if (r.check_out) p.hours += Math.max(0, (new Date(r.check_out) - new Date(r.check_in)) / 3600000);
  }
  const people = [...per.values()].map((p) => ({ ...p, hours: Math.round(p.hours * 10) / 10 }))
    .sort((a, b) => b.days_present - a.days_present || String(a.name).localeCompare(String(b.name)));
  return { month: ym, from, to, people };
}

async function notifyLastMonth() {
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const ym = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  const s = await monthSummary(ym);
  const label = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  await require('./notification.service').notifyAdmins({
    title: `Staff attendance · ${label}`,
    body: s.people.map((p) => `${p.name || '#' + p.user_id}: ${p.days_present} day${p.days_present === 1 ? '' : 's'}`).join(', ') || 'No staff accounts.',
    type: 'info',
    data: { type: 'staff_attendance_summary', month: ym, link: '/staff-attendance' },
  });
  return { month: ym, people: s.people.length };
}

module.exports = { monthSummary, notifyLastMonth };
