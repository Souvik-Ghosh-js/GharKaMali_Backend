const { Notification } = require('../models');

let io; // Will be initialized from index.js

const init = (socketIo) => {
  io = socketIo;
};

// Push data: the inbox row's type (data.type wins when the caller set one, so
// the apps route the tap) plus its id.
const pushData = (payload, notification) => ({
  type: payload.type || 'info',
  ...(payload.data || {}),
  ...(notification?.id ? { notification_id: notification.id } : {}),
});

// Phone push for one user. Never throws.
const pushToUser = async (userId, payload, notification) => {
  try {
    const { User } = require('../models');
    const u = await User.findByPk(userId, { attributes: ['fcm_token'] });
    if (!u?.fcm_token) return { success: false, reason: 'no_token' };
    const { sendPush } = require('./push.service');
    return await sendPush(u.fcm_token, payload.title, payload.body, pushData(payload, notification));
  } catch (e) {
    console.error('[notify] push failed:', e.message);
    return { success: false, error: e.message };
  }
};

// Phone push to every active user matching `where` (role / zone). Never throws.
const pushToUsers = async (where, payload, notification) => {
  try {
    const { User } = require('../models');
    const { Op } = require('sequelize');
    const users = await User.findAll({ where: { ...where, is_active: true, fcm_token: { [Op.ne]: null } }, attributes: ['fcm_token'] });
    if (!users.length) return { success: false, reason: 'no_tokens' };
    const { sendMulticast } = require('./push.service');
    return await sendMulticast(users.map((u) => u.fcm_token), payload.title, payload.body, pushData(payload, notification));
  } catch (e) {
    console.error('[notify] broadcast push failed:', e.message);
    return { success: false, error: e.message };
  }
};

/**
 * Send notification to a specific user: the in-app inbox (app notification
 * list + website bell) AND a phone push through FCM.
 * Pass push: false where the caller already sends its own push for the same
 * event (so the phone doesn't buzz twice).
 */
const notifyUser = async (userId, payload) => {
  const { title, body, type = 'info', data = {}, push = true } = payload;

  // Persist
  const notification = await Notification.create({
    user_id: userId,
    target_role: 'user',
    title,
    body,
    type,
    data
  });

  // Real-time
  if (io) {
    io.to(`user-${userId}`).emit('notification', notification);
  }

  if (push) await pushToUser(userId, payload, notification);

  return notification;
};

// Kept for existing callers: notifyUser now pushes too.
const notifyUserEverywhere = (userId, payload) => notifyUser(userId, payload);

/**
 * Send notification to all admins
 */
const notifyAdmins = async (payload) => {
  const { title, body, type = 'info', data = {} } = payload;
  
  // Persist for history (setting user_id to null or a specific admin is debatable, 
  // but for broadcast we use target_role='admin')
  const notification = await Notification.create({
    target_role: 'admin',
    title,
    body,
    type,
    data
  });

  // Real-time
  if (io) {
    io.to('admins').emit('notification', notification);
  }
  
  return notification;
};

/**
 * Send notification to a specific geofence
 */
const notifyGeofence = async (geofenceId, payload) => {
  const { title, body, type = 'info', data = {}, targetRole = 'customer' } = payload;
  
  // Persist
  const notification = await Notification.create({
    geofence_id: geofenceId,
    target_role: targetRole,
    title,
    body,
    type,
    data
  });

  // Real-time
  if (io) {
    io.to(`geofence-${geofenceId}`).emit('notification', notification);
  }

  if (payload.push !== false) {
    const roles = targetRole === 'all' ? APP_ROLES : [targetRole];
    notification.setDataValue('push', await pushToUsers({ geofence_id: geofenceId, role: roles }, payload, notification));
  }

  return notification;
};

// Roles that use a phone app (admins work in the dashboard).
const APP_ROLES = ['customer', 'gardener', 'supervisor'];

/**
 * Send notification to everyone with one role (customer | gardener), any zone.
 */
const notifyRole = async (role, payload) => {
  const { title, body, type = 'info', data = {} } = payload;
  const notification = await Notification.create({ target_role: role, title, body, type, data });
  if (io) io.emit('notification', notification);
  if (payload.push !== false) {
    notification.setDataValue('push', await pushToUsers({ role }, payload, notification));
  }
  return notification;
};

/**
 * Send broadcast notification to all users
 */
const notifyAll = async (payload) => {
  const { title, body, type = 'info', data = {} } = payload;

  // Persist
  const notification = await Notification.create({
    target_role: 'all',
    title,
    body,
    type,
    data
  });

  // Real-time
  if (io) {
    io.emit('notification', notification);
  }

  if (payload.push !== false) {
    notification.setDataValue('push', await pushToUsers({ role: APP_ROLES }, payload, notification));
  }

  return notification;
};

module.exports = {
  init,
  notifyUser,
  notifyUserEverywhere,
  notifyAdmins,
  notifyGeofence,
  notifyRole,
  notifyAll,
  pushToUser,
};
