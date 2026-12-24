// ─────────────────────────────────────────────────────────────────────────────
// Demo gardener accounts, one per engagement model (founder request, 16 Dec
// 2026). They log in to the gardener app with the fixed test OTP (see
// auth.controller isTestPhone; TEST_LOGIN_DISABLED=true switches all test
// logins off, these included).
//
// Created once at boot if the phone is unused. An existing account is never
// touched, so admin edits stick.
//
// Safety: a demo login is public knowledge, so these gardeners must never get
// real customer jobs (an accepted job reveals the customer's phone). Job offers
// are paused on creation. An admin can clear the pause for a supervised demo
// (Dispatch → Cancellations → paused gardeners) and should pause it again after.
// ─────────────────────────────────────────────────────────────────────────────

const DEMO_GARDENERS = [
  { phone: '9333333301', name: 'Demo Gardener Salaried', model: 'SALARIED' },
  { phone: '9333333302', name: 'Demo Gardener Commission', model: 'COMMISSION' },
  { phone: '9333333303', name: 'Demo Gardener Day Based', model: 'DAY_BASED' },
];
const DEMO_PHONES = DEMO_GARDENERS.map((d) => d.phone);
const PAUSE_REASON = 'Demo account: no real customer jobs';

// Demo CUSTOMER login (23 Dec 2026; number changed to 9999999999 on 24 Dec) —
// for app-store review and walkthroughs. Signs in to the customer app and
// website with the same fixed test OTP; no SMS is sent. The login is public
// knowledge, so anyone using it sees this account's own addresses and bookings
// — keep real data off it.
const DEMO_CUSTOMERS = [
  { phone: '9999999999', name: 'Demo Customer' },
];
const DEMO_CUSTOMER_PHONES = DEMO_CUSTOMERS.map((d) => d.phone);

async function ensureDemoCustomers() {
  const { User } = require('../models');
  const created = [];
  for (const d of DEMO_CUSTOMERS) {
    const existing = await User.findOne({ where: { phone: d.phone } });
    if (existing) {
      if (existing.role !== 'customer') {
        console.warn(`[demo] ${d.phone} is already a ${existing.role} account (not a customer), so the demo customer login cannot use it`);
        continue;
      }
      // A plain customer row (e.g. left by an OTP request) becomes the demo account.
      const patch = {};
      if (!existing.is_active) patch.is_active = true;
      if (!existing.name || existing.name === 'Customer') patch.name = d.name;
      if (Object.keys(patch).length) await existing.update(patch);
      continue;
    }
    // GKM + last 6 digits may still be held by an old, deactivated account.
    let referral_code = `GKM${d.phone.slice(-6)}`;
    if (await User.findOne({ where: { referral_code }, attributes: ['id'] })) referral_code = `DEMO${Date.now().toString(36).toUpperCase()}`;
    await User.create({
      name: d.name, phone: d.phone, role: 'customer', is_active: true, is_approved: true, referral_code,
    });
    created.push(d.phone);
  }
  if (created.length) console.log(`[demo] created demo customers: ${created.join(', ')}`);
  return created;
}

async function ensureDemoGardeners() {
  const { User, GardenerProfile, GardenerZone, Geofence } = require('../models');
  const cfg = await require('./gardenerPolicy.service').getPolicy();
  const zone = await Geofence.findOne({ where: { is_active: true }, order: [['id', 'ASC']] }).catch(() => null);
  const created = [];
  for (const d of DEMO_GARDENERS) {
    if (await User.findOne({ where: { phone: d.phone }, attributes: ['id'] })) continue;
    const now = new Date();
    const user = await User.create({
      name: d.name, phone: d.phone, role: 'gardener', is_active: true, is_approved: true,
      referral_code: `GKM${d.phone.slice(-6)}`,
      ...(zone ? { geofence_id: zone.id } : {}),
    });
    await GardenerProfile.create({
      user_id: user.id, experience_years: 2, bio: 'Demo account',
      engagement_model: d.model, engagement_status: 'ACTIVE', activated_at: now,
      monthly_salary_paise: d.model === 'SALARIED' ? cfg.salaried.salary_min_paise : null,
      available_days: d.model === 'DAY_BASED' ? ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] : null,
      is_available: true,
      tnc_version: cfg.tnc_version, tnc_accepted_at: now,
      fee_status: 'waived', phone_verified_at: now, preferred_language: 'en',
      offers_paused_at: now, offers_paused_reason: PAUSE_REASON,
    });
    if (zone && GardenerZone) await GardenerZone.create({ gardener_id: user.id, geofence_id: zone.id }).catch(() => {});
    created.push(d.phone);
  }
  if (created.length) console.log(`[demo] created demo gardeners: ${created.join(', ')}`);
  return created;
}

// One-time removal of the OLD test-login accounts (founder request, 16 Dec
// 2026): 9999999999 and 9333333333 used to log in with the fixed OTP.
// 9999999999 is now the demo customer (24 Dec), so it is no longer on the list:
// the cleanup already ran on prod, and on a fresh DB it would delete the demo
// account created just before it. Same
// rules as admin "Delete gardener": an account with any history (bookings,
// payouts, rewards, tips) is deactivated and its phone freed instead, so past
// invoices and records stay intact; one with active bookings is skipped and
// logged. Staff accounts are never touched. Runs once (SystemSetting flag).
const OLD_TEST_PHONES = ['9333333333'];
const CLEANUP_KEY = 'cleanup.old_test_accounts_v1';

async function removeOldTestAccounts() {
  const { Op } = require('sequelize');
  const M = require('../models');
  const { User, GardenerProfile, GardenerZone, Booking, SystemSetting } = M;
  if (await SystemSetting.findOne({ where: { key: CLEANUP_KEY } })) return [];
  const report = [];
  for (const phone of OLD_TEST_PHONES) {
    const user = await User.findOne({ where: { phone } });
    if (!user) { report.push(`${phone}: none`); continue; }
    if (!['gardener', 'customer'].includes(user.role)) { report.push(`${phone}: ${user.role} account, left alone`); continue; }
    const idCol = user.role === 'gardener' ? 'gardener_id' : 'customer_id';
    const active = await Booking.count({ where: { [idCol]: user.id, status: { [Op.in]: ['pending', 'assigned', 'in_progress'] } } });
    if (active) { report.push(`${phone}: skipped, ${active} active booking(s)`); continue; }
    const count = async (model, where) => (M[model] ? M[model].count({ where }).catch(() => 0) : 0);
    const history = (await Booking.count({ where: { [idCol]: user.id } }))
      + (user.role === 'gardener'
        ? (await count('WithdrawalRequest', { gardener_id: user.id })) + (await count('RewardPenalty', { gardener_id: user.id })) + (await count('Tip', { gardener_id: user.id }))
        : 0);
    if (GardenerZone) await GardenerZone.destroy({ where: { gardener_id: user.id } }).catch(() => {});
    const deactivate = async () => {
      await user.update({ is_active: false, is_approved: false, fcm_token: null, email: null, phone: `X${user.id}_${phone}`.slice(0, 15) });
      await GardenerProfile.update({ is_available: false }, { where: { user_id: user.id } }).catch(() => {});
      report.push(`${phone}: ${user.role} #${user.id} deactivated (has history)`);
    };
    if (history) { await deactivate(); continue; }
    try {
      await M.sequelize.transaction(async (transaction) => {
        await GardenerProfile.destroy({ where: { user_id: user.id }, transaction });
        await user.destroy({ transaction });
      });
      report.push(`${phone}: ${user.role} #${user.id} deleted`);
    } catch (e) {
      // Referenced somewhere we didn't count (FK) — fall back to deactivation.
      await deactivate();
    }
  }
  await SystemSetting.create({ key: CLEANUP_KEY, value: JSON.stringify({ at: new Date().toISOString(), report }) });
  console.log(`[demo] old test accounts: ${report.join('; ')}`);
  return report;
}

module.exports = {
  DEMO_GARDENERS, DEMO_PHONES, ensureDemoGardeners, removeOldTestAccounts,
  DEMO_CUSTOMERS, DEMO_CUSTOMER_PHONES, ensureDemoCustomers,
};
