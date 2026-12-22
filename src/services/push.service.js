/**
 * push.service.js
 * Firebase Cloud Messaging push notifications.
 *
 * Credentials (one of, checked in this order):
 *  1. FIREBASE_SERVICE_ACCOUNT env var: the service-account JSON as a string
 *  2. firebase-service-account.json in the backend folder (git-ignored). The
 *     deploy workflow writes it from the FIREBASE_SERVICE_ACCOUNT_B64 GitHub
 *     secret, so it never goes into this (public) repo.
 *
 * Firebase Console → Project Settings → Service Accounts → Generate New Private Key.
 * The apps need their own google-services.json (see each app's FIREBASE_SETUP.md).
 *
 * GET /admin/push/status reports whether this is working.
 */

let admin = null;
let initialized = false;
let initError = null;
let projectId = null;
let credentialSource = null;
// Most recent send results, newest first (for the admin status panel).
const recent = [];

const remember = (entry) => {
  recent.unshift({ at: new Date().toISOString(), ...entry });
  if (recent.length > 20) recent.length = 20;
};

const loadServiceAccount = () => {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    credentialSource = 'env FIREBASE_SERVICE_ACCOUNT';
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  }
  const path = require('path');
  credentialSource = 'firebase-service-account.json';
  return require(path.join(__dirname, '../../firebase-service-account.json'));
};

const initFirebase = () => {
  if (initialized) return true;
  if (initError) return false; // tried once this process; restart after fixing credentials
  try {
    admin = require('firebase-admin');
    const serviceAccount = loadServiceAccount();
    projectId = serviceAccount.project_id || null;
    if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    initialized = true;
    console.log(`✅ Firebase Admin initialized (project ${projectId}, from ${credentialSource})`);
    return true;
  } catch (err) {
    initError = err.code === 'MODULE_NOT_FOUND' && /firebase-service-account/.test(err.message)
      ? 'No Firebase credentials: set FIREBASE_SERVICE_ACCOUNT or add firebase-service-account.json'
      : err.message;
    credentialSource = null;
    console.warn('⚠️  Firebase not initialized (push notifications disabled):', initError);
    return false;
  }
};

// FCM data values must be strings.
const stringData = (data = {}) => Object.fromEntries(Object.entries(data)
  .filter(([, v]) => v !== undefined && v !== null)
  .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]));

// A token FCM says is gone (app uninstalled, data cleared, token rotated):
// clear it so we stop sending to it.
const DEAD_TOKEN = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);
const forgetToken = async (token) => {
  try {
    const { User } = require('../models');
    await User.update({ fcm_token: null }, { where: { fcm_token: token } });
  } catch (e) { console.error('[push] could not clear dead token:', e.message); }
};

const baseMessage = (title, body, data) => ({
  notification: { title, body },
  data: stringData(data),
  android: { priority: 'high', notification: { sound: 'default', clickAction: 'FLUTTER_NOTIFICATION_CLICK' } },
  apns: { payload: { aps: { sound: 'default', badge: 1 } } },
});

/**
 * Send push to a single FCM token
 */
const sendPush = async (fcmToken, title, body, data = {}) => {
  if (!fcmToken) return { success: false, reason: 'no_token' };
  if (!initFirebase()) return { success: false, reason: 'firebase_not_initialized', error: initError };
  try {
    const result = await admin.messaging().send({ token: fcmToken, ...baseMessage(title, body, data) });
    remember({ title, ok: true });
    return { success: true, messageId: result };
  } catch (err) {
    console.error('FCM send error:', err.code || '', err.message);
    remember({ title, ok: false, error: err.code || err.message });
    if (DEAD_TOKEN.has(err.code)) await forgetToken(fcmToken);
    return { success: false, error: err.message, code: err.code };
  }
};

/**
 * Send to multiple tokens (batched, max 500 per call)
 */
const sendMulticast = async (fcmTokens, title, body, data = {}) => {
  const tokens = [...new Set((fcmTokens || []).filter(Boolean))];
  if (!tokens.length) return { success: false, reason: 'no_tokens' };
  if (!initFirebase()) return { success: false, reason: 'firebase_not_initialized', error: initError };
  try {
    let sent = 0, failed = 0;
    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);
      const res = await admin.messaging().sendEachForMulticast({ tokens: batch, ...baseMessage(title, body, data) });
      sent += res.successCount;
      failed += res.failureCount;
      await Promise.all(res.responses.map((r, j) =>
        (!r.success && DEAD_TOKEN.has(r.error?.code)) ? forgetToken(batch[j]) : null));
    }
    remember({ title, ok: failed === 0, sent, failed });
    return { success: true, sent, failed };
  } catch (err) {
    remember({ title, ok: false, error: err.code || err.message });
    return { success: false, error: err.message };
  }
};

/**
 * Is push working? Used by GET /admin/push/status.
 */
const status = () => {
  initFirebase();
  return {
    initialized,
    project_id: projectId,
    credential_source: credentialSource,
    error: initialized ? null : initError,
    recent: recent.slice(0, 10),
  };
};

// ── Notification templates ────────────────────────────────────────────────────
const notify = {
  bookingAssigned: (fcmToken, bookingNumber, gardenerName) =>
    sendPush(fcmToken, '🌿 Gardener Assigned!',
      `${gardenerName} has been assigned to your booking ${bookingNumber}.`,
      { type: 'booking_assigned', booking_number: bookingNumber }),

  gardenerEnRoute: (fcmToken, gardenerName, bookingNumber) =>
    sendPush(fcmToken, '🚶 Gardener On The Way!',
      `${gardenerName} is heading to your location for ${bookingNumber}.`,
      { type: 'en_route', booking_number: bookingNumber }),

  gardenerArrived: (fcmToken, otp, bookingNumber) =>
    sendPush(fcmToken, '✅ Gardener Arrived!',
      `Your gardener is here! Share OTP: ${otp} to start.`,
      { type: 'arrived', booking_number: bookingNumber, otp }),

  visitCompleted: (fcmToken, bookingNumber, amount) =>
    sendPush(fcmToken, '🎉 Visit Completed!',
      `Your garden service is done. Total: ₹${amount}. Rate your experience!`,
      { type: 'completed', booking_number: bookingNumber }),

  newJobAssigned: (fcmToken, bookingNumber, address, date) =>
    sendPush(fcmToken, '📋 New Job Assigned',
      `You have a new job on ${date} at ${address}.`,
      { type: 'new_job', booking_number: bookingNumber }),

  complaintResolved: (fcmToken, complaintId) =>
    sendPush(fcmToken, '✅ Complaint Resolved',
      `Your complaint #${complaintId} has been resolved by our team.`,
      { type: 'complaint_resolved', complaint_id: String(complaintId) }),

  slaBreachAlert: (fcmToken, bookingNumber, delayMins) =>
    sendPush(fcmToken, '⚠️ SLA Breach Detected',
      `Booking ${bookingNumber} is ${delayMins} minutes late. Please investigate.`,
      { type: 'sla_breach', booking_number: bookingNumber }),

  // Gardener-facing: their assigned job was cancelled (or reassigned away).
  jobCancelled: (fcmToken, bookingNumber, reasonText) =>
    sendPush(fcmToken, '❌ Job Cancelled',
      `Booking ${bookingNumber} has been cancelled.${reasonText ? ` ${reasonText}` : ''}`,
      { type: 'job_cancelled', booking_number: bookingNumber }),

  // Customer-facing: confirmation that their booking was cancelled.
  bookingCancelled: (fcmToken, bookingNumber) =>
    sendPush(fcmToken, 'Booking Cancelled',
      `Your booking ${bookingNumber} has been cancelled.`,
      { type: 'booking_cancelled', booking_number: bookingNumber }),

  // Gardener-facing: a dispatch offer they can accept or decline in the app.
  // extra: { offer_id, booking_id, service_type, service_label, expires_at }.
  newJobOffer: (fcmToken, bookingNumber, area, date, time, distanceKm, minutes, extra = {}) =>
    sendPush(fcmToken, '🌿 New Job Near You!',
      `${extra.service_label ? `${extra.service_label} · ` : ''}${date}${time ? ` ${time}` : ''} · ${area}${distanceKm != null ? ` · ~${distanceKm} km` : ''}. Accept within ${minutes} min.`,
      { type: 'dispatch_offer', booking_number: bookingNumber, ...extra }),

  // Gardener-facing: half the offer window is gone.
  offerExpiring: (fcmToken, bookingNumber, minutesLeft) =>
    sendPush(fcmToken, '⏳ Offer Expiring Soon',
      `Your job offer expires in ~${minutesLeft} min. Accept it before it goes to another gardener.`,
      { type: 'dispatch_offer_reminder', booking_number: bookingNumber }),

  // Free-form push — thin wrapper for one-off messages.
  custom: (fcmToken, title, body, data = {}) => sendPush(fcmToken, title, body, data),
};

module.exports = { sendPush, sendMulticast, notify, status };
