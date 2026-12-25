const bcrypt = require('bcryptjs');
const { Op, fn, col, literal, sequelize } = require('sequelize');
const db = require('../config/database');
const { User, GardenerProfile, ServiceZone, ServicePlan, Booking, Subscription, RewardPenalty, Blog, CityPage, Payment, PriceHikeLog, Product, ProductCategory, Order, OrderItem, Faq, Geofence, GardenerZone, Review, Complaint, PlantIdentification, ManualInvoice } = require('../models');
const { sendWhatsApp, templates } = require('../services/otp.service');
const { dateRangeWhere } = require('../utils/dateRange');

// Role-aware payloads: money figures (revenue, sales, amounts, earnings) are
// only for roles with payments:view (Super Admin, business, accounts by
// default). Everyone else gets the operational counts only.
const MONEY_KEY = /revenue|sales|spent|spend|amount|earning|paise|price|gst|ltv|aov/i;
function stripMoney(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return node;
  if (Array.isArray(node)) return node.map((n) => stripMoney(n, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (MONEY_KEY.test(k)) continue;
    out[k] = v && typeof v === 'object' && !(v instanceof Date) ? stripMoney(v, depth + 1) : v;
  }
  return out;
}
async function moneyFor(user, data) {
  const rbac = require('../services/rbac.service');
  if (await rbac.userCan(user, 'payments', 'view')) return data;
  return stripMoney(JSON.parse(JSON.stringify(data)));
}
exports._stripMoney = stripMoney;

// Total sales, Manual vs Online (Change Request §1.5).
//   Online = money the customer paid through the gateway (Razorpay / autopay)
//            for bookings, plans, shop orders and visit extras — wallet-paid
//            parts and wallet top-ups excluded (top-ups are spent later).
//   Manual = PAID, non-void manual invoices (cash / UPI / bank recorded by ops),
//            whatever they created (invoice only, booking or plan).
async function salesSplit() {
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);
  const monthStartIST = `${now.toISOString().slice(0, 7)}-01`;
  const monthStart = new Date(`${monthStartIST}T00:00:00+05:30`);
  const onlineWhere = {
    status: 'success',
    type: { [Op.in]: ['booking', 'subscription', 'order', 'booking_extra'] },
    [Op.or]: [{ payment_method: null }, { payment_method: { [Op.notIn]: ['wallet', 'statement', 'cash', 'manual'] } }],
  };
  const manualWhere = { payment_status: 'paid', [Op.or]: [{ is_void: false }, { is_void: null }] };
  const onlineSum = (extra = {}) => Payment.findOne({
    attributes: [[fn('COALESCE', fn('SUM', literal('amount - COALESCE(wallet_applied, 0)')), 0), 'total'], [fn('COUNT', col('id')), 'n']],
    where: { ...onlineWhere, ...extra }, raw: true,
  });
  const [onAll, onMonth, manAll, manAllN, manMonth, manMonthN] = await Promise.all([
    onlineSum(),
    onlineSum({ created_at: { [Op.gte]: monthStart } }),
    ManualInvoice.sum('total_amount', { where: manualWhere }),
    ManualInvoice.count({ where: manualWhere }),
    ManualInvoice.sum('total_amount', { where: { ...manualWhere, [Op.and]: [literal(`COALESCE(invoice_date, DATE(created_at)) >= '${monthStartIST}'`)] } }),
    ManualInvoice.count({ where: { ...manualWhere, [Op.and]: [literal(`COALESCE(invoice_date, DATE(created_at)) >= '${monthStartIST}'`)] } }),
  ]);
  const r = (v) => Math.round(Number(v || 0));
  return {
    all: { online: r(onAll?.total), onlineCount: Number(onAll?.n || 0), manual: r(manAll), manualCount: manAllN, total: r(onAll?.total) + r(manAll) },
    month: { online: r(onMonth?.total), onlineCount: Number(onMonth?.n || 0), manual: r(manMonth), manualCount: manMonthN, total: r(onMonth?.total) + r(manMonth), from: monthStartIST },
  };
}

// ── DASHBOARD ──────────────────────────────────────────────────────────────────
exports.getDashboard = async (req, res) => {
  try {
    // Supervisors see their own team's bookings only (counts + recent list).
    const scope = require('../services/scope.service');
    const sc = await scope.supervisorScope(req);
    const bw = (w) => (sc ? { ...w, [Op.and]: [scope.bookingWhere(sc)] } : w);
    const [
      totalCustomers, totalGardeners, totalSupervisors,
      activeSubscriptions, pendingGardeners,
      todayBookings, completedToday, pendingBookings,
      totalRevenue, manualSales, recentBookings
    ] = await Promise.all([
      User.count({ where: { role: 'customer', is_active: true } }),
      User.count({ where: { role: 'gardener', is_active: true, is_approved: true } }),
      User.count({ where: { role: 'supervisor', is_active: true } }),
      Subscription.count({ where: { status: 'active' } }),
      User.count({ where: { role: 'gardener', is_approved: false } }),
      Booking.count({ where: bw({ scheduled_date: new Date().toISOString().split('T')[0] }) }),
      Booking.count({ where: bw({ status: 'completed', completed_at: { [Op.gte]: new Date(new Date().setHours(0, 0, 0, 0)) } }) }),
      Booking.count({ where: bw({ status: { [Op.in]: ['pending', 'assigned'] } }) }),
      Booking.sum('total_amount', { where: { status: 'completed' } }),
      // Offline sales: PAID manual invoices that are NOT also a booking or
      // subscription (those are already counted in their own revenue figures).
      // Voided invoices keep their number but never count.
      ManualInvoice.sum('total_amount', { where: { payment_status: 'paid', outcome: 'invoice_only', [Op.or]: [{ is_void: false }, { is_void: null }] } }),
      Booking.findAll({
        where: bw({}),
        limit: 5,
        order: [['created_at', 'DESC']],
        include: [
          { model: User, as: 'customer', attributes: ['name', 'phone'] },
          { model: User, as: 'gardener', attributes: ['name', 'phone'] }
        ]
      })
    ]);

    const data = {
      stats: { totalCustomers, totalGardeners, totalSupervisors, activeSubscriptions, pendingGardeners, todayBookings, completedToday, pendingBookings, totalRevenue: totalRevenue || 0, manualSales: manualSales || 0 },
      recentBookings,
    };
    if (sc) data.stats.totalGardeners = sc.gardenerIds.length;
    data.stats.salesSplit = await salesSplit();
    res.json({ success: true, data: await moneyFor(req.user, data) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ANALYTICS ─────────────────────────────────────────────────────────────────
exports.getAnalytics = async (req, res) => {
  try {
    const { period = '30', zone_id, geofence_id } = req.query;
    const days = parseInt(period);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // Define shared filters for hybrid logic (Explicit Geofence ID OR Resolved City Fallback)
    const gfId = geofence_id || zone_id;
    let cityFilter = null;
    let bookingCond = '';
    let subscriptionCond = '';
    let orderCond = '';
    let userCond = '';

    if (gfId) {
      const { Geofence } = require('../models');
      const gf = await Geofence.findByPk(gfId);
      if (gf) cityFilter = gf.city;
      
      // Hybrid logic: Match explicit geofence_id OR match legacy zone_id OR match city for legacy records
      bookingCond = `AND (b.geofence_id = :gfId OR b.zone_id = :gfId OR (b.geofence_id IS NULL AND b.zone_id IS NULL AND cu.city = :city))`;
      subscriptionCond = `AND (s.geofence_id = :gfId OR s.zone_id = :gfId OR (s.geofence_id IS NULL AND s.zone_id IS NULL AND cu.city = :city))`;
      orderCond = `AND (o.geofence_id = :gfId OR o.zone_id = :gfId OR (o.geofence_id IS NULL AND o.zone_id IS NULL AND o.shipping_city = :city))`;
      userCond = `AND (u.geofence_id = :gfId OR u.service_zone_id = :gfId OR (u.geofence_id IS NULL AND u.service_zone_id IS NULL AND u.city = :city))`;
    }

    const rp = { since, city: cityFilter, gfId };

    // 1. Revenue & Bookings over time
    const revenueByDay = await db.query(`
      SELECT DATE(b.created_at) as date, SUM(b.total_amount) as revenue
      FROM bookings b JOIN users cu ON cu.id = b.customer_id
      WHERE b.booking_type = 'ondemand' AND b.subscription_id IS NULL AND b.status NOT IN ('cancelled', 'failed') AND b.total_amount > 0 AND b.created_at >= :since ${bookingCond}
      GROUP BY DATE(b.created_at) ORDER BY date ASC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const bookingsByDay = await db.query(`
      SELECT DATE(b.created_at) as date, COUNT(b.id) as count
      FROM bookings b JOIN users cu ON cu.id = b.customer_id
      WHERE b.created_at >= :since ${bookingCond}
      GROUP BY DATE(b.created_at) ORDER BY date ASC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 2. Geographic Distribution
    const bookingsByZone = await db.query(`
      SELECT 
        COALESCE(g.name, sz.name, cu.city) as zone,
        cu.city, 
        COUNT(b.id) as total, 
        SUM(b.total_amount) as revenue
      FROM bookings b 
      JOIN users cu ON cu.id = b.customer_id
      LEFT JOIN geofences g ON b.geofence_id = g.id
      LEFT JOIN service_zones sz ON b.zone_id = sz.id
      WHERE b.created_at >= :since AND (cu.city IS NOT NULL OR b.geofence_id IS NOT NULL OR b.zone_id IS NOT NULL) ${bookingCond}
      GROUP BY g.id, g.name, sz.id, sz.name, cu.city ORDER BY total DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const bookingsByZoneRevenue = await db.query(`
      SELECT
        COALESCE(g.name, sz.name, cu.city) as zone,
        SUM(CASE WHEN b.booking_type = 'ondemand' AND b.subscription_id IS NULL AND b.status NOT IN ('cancelled','failed') THEN b.total_amount ELSE 0 END) as ondemand_revenue
      FROM bookings b
      JOIN users cu ON cu.id = b.customer_id
      LEFT JOIN geofences g ON b.geofence_id = g.id
      LEFT JOIN service_zones sz ON b.zone_id = sz.id
      WHERE b.created_at >= :since AND (cu.city IS NOT NULL OR b.geofence_id IS NOT NULL OR b.zone_id IS NOT NULL) ${bookingCond}
      GROUP BY g.id, g.name, sz.id, sz.name, cu.city
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // Merge ondemand revenue into bookingsByZone
    const zoneRevenueMap = Object.fromEntries(bookingsByZoneRevenue.map(r => [r.zone, r.ondemand_revenue]));
    bookingsByZone.forEach(z => { z.revenue = zoneRevenueMap[z.zone] ?? '0.00'; });

    const bookingsByCity = await db.query(`
      SELECT cu.city, cu.state, COUNT(b.id) as total, SUM(b.total_amount) as revenue
      FROM bookings b JOIN users cu ON cu.id = b.customer_id
      WHERE b.created_at >= :since AND cu.city IS NOT NULL ${bookingCond}
      GROUP BY cu.city, cu.state ORDER BY total DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const customerLocations = await db.query(`
      SELECT city, state, COUNT(*) as count FROM users u
      WHERE role = 'customer' AND city IS NOT NULL ${userCond}
      GROUP BY city, state ORDER BY count DESC LIMIT 20
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 3. Subscription & Booking distribution
    const planDist = await db.query(`
      SELECT sp.name, COUNT(s.id) as count, SUM(s.amount_paid) as revenue
      FROM subscriptions s
      LEFT JOIN service_plans sp ON s.plan_id = sp.id
      JOIN users cu ON cu.id = s.customer_id
      WHERE s.created_at >= :since ${subscriptionCond}
      GROUP BY s.plan_id, sp.name ORDER BY count DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const bookingStatusDist = await db.query(`
      SELECT b.status, COUNT(b.id) as count FROM bookings b
      JOIN users cu ON cu.id = b.customer_id
      WHERE b.created_at >= :since ${bookingCond} GROUP BY b.status
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 4. Performance & Rankings
    const topGardeners = await db.query(`
      SELECT u.name, gp.rating, gp.completed_jobs, gp.total_earnings
      FROM users u JOIN gardener_profiles gp ON u.id = gp.user_id
      WHERE u.role = 'gardener' AND u.is_active = 1
      ${gfId ? 'AND (u.geofence_id = :gfId OR u.service_zone_id = :gfId OR (u.geofence_id IS NULL AND u.service_zone_id IS NULL AND u.city = :city))' : ''}
      ORDER BY gp.rating DESC, gp.completed_jobs DESC LIMIT 5
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const newUsersTrend = await db.query(`
      SELECT DATE(created_at) as date, role, COUNT(*) as count FROM users u
      WHERE created_at >= :since ${userCond}
      GROUP BY DATE(created_at), role ORDER BY date ASC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const repeatCustomersCount = await db.query(`
      SELECT COUNT(*) as count FROM (
        SELECT b.customer_id FROM bookings b
        JOIN users cu ON cu.id = b.customer_id
        WHERE b.status = 'completed' ${bookingCond}
        GROUP BY b.customer_id HAVING COUNT(b.id) > 1
      ) as repeats
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 5. Detailed Rating & Completion
    const ratingByZone = await db.query(`
      SELECT COALESCE(g.name, sz.name, cu.city) as zone, AVG(b.rating) as avg_rating
      FROM bookings b 
      JOIN users cu ON cu.id = b.customer_id
      LEFT JOIN geofences g ON b.geofence_id = g.id
      LEFT JOIN service_zones sz ON b.zone_id = sz.id
      WHERE b.rating IS NOT NULL ${bookingCond} GROUP BY g.id, g.name, sz.id, sz.name, cu.city
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const completionStats = await db.query(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) as completed,
        AVG(b.rating) as avg_rating
      FROM bookings b JOIN users cu ON cu.id = b.customer_id
      WHERE b.created_at >= :since ${bookingCond}
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 6. Shop Order Analytics
    const shopOrdersStats = await db.query(`
      SELECT
        COUNT(id) as total_orders,
        SUM(total_amount) as total_revenue,
        AVG(total_amount) as avg_order_value,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered_orders,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled_orders,
        SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) as processing_orders,
        SUM(CASE WHEN status = 'shipped'    THEN 1 ELSE 0 END) as shipped_orders,
        SUM(CASE WHEN status = 'pending'    THEN 1 ELSE 0 END) as pending_orders
      FROM orders o WHERE o.created_at >= :since ${orderCond}
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const topProducts = await db.query(`
      SELECT p.name, p.icon_key, SUM(oi.quantity) as total_sold, SUM(oi.quantity * oi.price) as revenue
      FROM order_items oi
      JOIN products p ON oi.product_id = p.id
      JOIN orders o ON oi.order_id = o.id
      WHERE o.created_at >= :since AND o.payment_status = 'paid' ${orderCond}
      GROUP BY oi.product_id, p.name, p.icon_key ORDER BY total_sold DESC LIMIT 5
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const shopOrdersByZone = await db.query(`
      SELECT
        g.id AS geofence_id,
        sz.id AS zone_id,
        COALESCE(g.name, sz.name, o.shipping_city, 'Unknown') as zone,
        COALESCE(o.shipping_city, 'Unknown') as city,
        COUNT(o.id) as total,
        SUM(o.total_amount) as revenue
      FROM orders o 
      LEFT JOIN geofences g ON o.geofence_id = g.id
      LEFT JOIN service_zones sz ON o.zone_id = sz.id
      WHERE o.created_at >= :since ${orderCond}
      GROUP BY g.id, g.name, sz.id, sz.name, o.shipping_city ORDER BY total DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const shopOrdersByCity = await db.query(`
      SELECT shipping_city as city, COUNT(id) as total, SUM(total_amount) as revenue
      FROM orders o WHERE o.created_at >= :since ${orderCond}
      GROUP BY shipping_city ORDER BY total DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const subscriptionsByPlan = await db.query(`
      SELECT sp.name, sp.price, COUNT(s.id) as active_count, SUM(s.amount_paid) as total_revenue
      FROM subscriptions s
      JOIN service_plans sp ON s.plan_id = sp.id
      JOIN users cu ON cu.id = s.customer_id
      WHERE s.status = 'active' ${subscriptionCond}
      GROUP BY s.plan_id, sp.name, sp.price ORDER BY active_count DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const subscriptionsByZone = await db.query(`
      SELECT
        COALESCE(g.name, sz.name, cu.city, 'Unknown') as zone,
        COUNT(s.id) as count,
        SUM(s.amount_paid) as revenue
      FROM subscriptions s
      JOIN users cu ON cu.id = s.customer_id
      LEFT JOIN geofences g ON s.geofence_id = g.id
      LEFT JOIN service_zones sz ON s.zone_id = sz.id
      WHERE s.created_at >= :since ${subscriptionCond}
      GROUP BY g.id, g.name, sz.id, sz.name, cu.city ORDER BY count DESC
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 7. Financial Summary
    const revenueBreakdown = await db.query([
      'SELECT',
      `  (SELECT COALESCE(SUM(b.total_amount), 0) FROM bookings b JOIN users cu ON cu.id = b.customer_id`,
      `    WHERE b.booking_type = 'ondemand' AND b.subscription_id IS NULL AND b.status NOT IN ('cancelled','failed') AND b.total_amount > 0 AND b.created_at >= :since ${bookingCond}) as booking_revenue,`,
      `  (SELECT COALESCE(SUM(total_amount), 0) FROM orders o`,
      `    WHERE payment_status="paid" AND created_at >= :since ${orderCond}) as shop_revenue,`,
      `  (SELECT COALESCE(SUM(s.amount_paid), 0) FROM subscriptions s JOIN users cu ON cu.id = s.customer_id`,
      `    WHERE s.created_at >= :since ${subscriptionCond}) as subscription_revenue,`,
      // Offline (manual) sales: paid, invoice_only — manual invoices that also
      // created a booking/subscription are already inside those figures. Manual
      // invoices carry no zone, so a zone-filtered view shows them as 0.
      `  (SELECT COALESCE(SUM(total_amount), 0) FROM manual_invoices`,
      `    WHERE payment_status = 'paid' AND outcome = 'invoice_only' AND (is_void = 0 OR is_void IS NULL) AND created_at >= :since ${gfId ? 'AND 1 = 0' : ''}) as manual_revenue`,
    ].filter(Boolean).join('\n'), { replacements: rp, type: db.QueryTypes.SELECT });

    // Offline/manual invoice sales detail (paid, standalone) for the analytics page.
    const manualInvoiceStats = await db.query(`
      SELECT COUNT(id) as total_invoices,
             COALESCE(SUM(total_amount), 0) as total_revenue,
             COALESCE(SUM(gst_amount), 0) as total_gst,
             SUM(CASE WHEN invoice_type = 'products' THEN total_amount ELSE 0 END) as products_revenue,
             SUM(CASE WHEN invoice_type = 'makeover' THEN total_amount ELSE 0 END) as makeover_revenue,
             SUM(CASE WHEN invoice_type IN ('ondemand','plan') THEN total_amount ELSE 0 END) as service_revenue
      FROM manual_invoices
      WHERE payment_status = 'paid' AND outcome = 'invoice_only' AND (is_void = 0 OR is_void IS NULL) AND created_at >= :since
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    // 8. Customer-wise sales — one row per customer (phone is unique per
    // account) across ALL purchase channels, with fixed 1-month / 3-month /
    // 1-year windows so buying frequency reads off directly. Not zone-filtered
    // (purchases span channels with differing zone semantics).
    const now = Date.now();
    const crp = {
      m1: new Date(now - 30 * 864e5), m3: new Date(now - 90 * 864e5), y1: new Date(now - 365 * 864e5),
      since,
    };
    const purchasesUnion = `
      SELECT b.customer_id cid, COALESCE(b.total_amount, 0) amt, b.created_at ts, 'booking' src
        FROM bookings b WHERE b.status NOT IN ('cancelled','failed') AND b.subscription_id IS NULL AND b.created_at >= :y1
      UNION ALL
      SELECT o.customer_id, COALESCE(o.total_amount, 0), o.created_at, 'order'
        FROM orders o WHERE o.payment_status = 'paid' AND o.created_at >= :y1
      UNION ALL
      SELECT s.customer_id, COALESCE(s.amount_paid, 0), s.created_at, 'subscription'
        FROM subscriptions s WHERE s.created_at >= :y1`;
    const customerWiseSales = await db.query(`
      SELECT u.id, u.name, u.phone, u.city,
             SUM(x.ts >= :m1) AS purchases_1m, COALESCE(SUM(CASE WHEN x.ts >= :m1 THEN x.amt END), 0) AS spent_1m,
             SUM(x.ts >= :m3) AS purchases_3m, COALESCE(SUM(CASE WHEN x.ts >= :m3 THEN x.amt END), 0) AS spent_3m,
             COUNT(*) AS purchases_1y, COALESCE(SUM(x.amt), 0) AS spent_1y,
             SUM(x.src = 'booking') AS bookings, SUM(x.src = 'order') AS orders, SUM(x.src = 'subscription') AS subscriptions,
             MAX(x.ts) AS last_purchase
      FROM (${purchasesUnion}) x
      JOIN users u ON u.id = x.cid
      GROUP BY u.id, u.name, u.phone, u.city
      ORDER BY spent_1y DESC
      LIMIT 500
    `, { replacements: crp, type: db.QueryTypes.SELECT });

    // Customer KPIs for the SELECTED period: total registered, unique buyers,
    // and repeat buyers (2+ purchases inside the period).
    const customerKpis = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE role = 'customer') AS total_customers,
        COUNT(*) AS unique_buyers,
        COALESCE(SUM(cnt > 1), 0) AS repeat_buyers
      FROM (
        SELECT x.cid, COUNT(*) cnt FROM (${purchasesUnion.replace(/:y1/g, ':since')}) x GROUP BY x.cid
      ) y
    `, { replacements: crp, type: db.QueryTypes.SELECT });

    const activeGardeners = await db.query(`
      SELECT COUNT(*) as count FROM users u
      WHERE u.role = "gardener" AND u.is_active = 1 AND u.is_approved = 1
      ${userCond}
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    const activeSubscriptions = await db.query(`
      SELECT COUNT(*) as count FROM subscriptions s
      JOIN users cu ON cu.id = s.customer_id
      WHERE s.status = "active" ${subscriptionCond}
    `, { replacements: rp, type: db.QueryTypes.SELECT });

    res.json({
      success: true,
      data: await moneyFor(req.user, {
        revenueByDay,
        bookingsByDay,
        bookingsByZone,
        bookingsByCity,
        customerLocations,
        bookingStatusDist,
        planDist,
        topGardeners,
        newUsersTrend,
        repeatCustomers: repeatCustomersCount[0]?.count || 0,
        ratingByZone,
        completionRate: completionStats[0]?.total > 0 ? (completionStats[0].completed / completionStats[0].total * 100).toFixed(1) : 0,
        avgRating: completionStats[0]?.avg_rating ? Number(completionStats[0].avg_rating).toFixed(1) : null,
        shopOrdersStats: shopOrdersStats[0] || {},
        topProducts,
        shopOrdersByZone,
        shopOrdersByCity,
        subscriptionsByPlan,
        subscriptionsByZone,
        revenueBreakdown: revenueBreakdown[0] || { booking_revenue: 0, shop_revenue: 0, subscription_revenue: 0, manual_revenue: 0 },
        manualInvoiceStats: manualInvoiceStats[0] || {},
        customerWiseSales,
        customerKpis: customerKpis[0] || {},
        activeGardeners: activeGardeners[0]?.count || 0,
        activeSubscriptions: activeSubscriptions[0]?.count || 0,
        selectedCity: cityFilter || null,
      }),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Drill-down for the "Shop Orders by Zone/City" analytics aggregates.
// Matches exactly one aggregate row: the aggregate groups orders by
// (geofence_id, zone_id, COALESCE(shipping_city, 'Unknown')), so we filter with
// all three keys, using NULL-safe equality (<=>) for the ids so absent params
// mean "IS NULL" — drill-down orders therefore always sum back to the aggregate.
exports.getZoneOrders = async (req, res) => {
  try {
    const { period = '30', geofence_id, zone_id, city } = req.query;

    // Mirror getAnalytics' `since` computation exactly.
    let days = parseInt(period);
    if (isNaN(days) || days <= 0) days = 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const gf = geofence_id != null && geofence_id !== '' && !isNaN(parseInt(geofence_id)) ? parseInt(geofence_id) : null;
    const sz = zone_id != null && zone_id !== '' && !isNaN(parseInt(zone_id)) ? parseInt(zone_id) : null;
    const cityKey = (typeof city === 'string' && city.trim() !== '') ? city.trim() : 'Unknown';

    const rp = { since, gf, sz, city: cityKey };
    const matchCond = `
      (o.geofence_id <=> :gf) AND (o.zone_id <=> :sz)
      AND (COALESCE(o.shipping_city, 'Unknown') = :city)
      AND o.created_at >= :since
    `;

    const [countRow] = await db.query(
      `SELECT COUNT(o.id) as total FROM orders o WHERE ${matchCond}`,
      { replacements: rp, type: db.QueryTypes.SELECT }
    );
    const total = Number(countRow?.total || 0);

    const idRows = await db.query(
      `SELECT o.id FROM orders o WHERE ${matchCond} ORDER BY o.created_at DESC, o.id DESC LIMIT 200`,
      { replacements: rp, type: db.QueryTypes.SELECT }
    );
    const ids = idRows.map(r => r.id);

    let orders = [];
    if (ids.length > 0) {
      orders = await Order.findAll({
        where: { id: { [Op.in]: ids } },
        attributes: ['id', 'order_number', 'total_amount', 'discount_amount', 'coupon_code', 'payment_status', 'status', 'created_at'],
        include: [
          { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
          {
            model: OrderItem,
            as: 'items',
            attributes: ['id', 'quantity', 'price'],
            include: [{ model: Product, as: 'product', attributes: ['name'] }]
          }
        ],
        order: [['created_at', 'DESC'], ['id', 'DESC']]
      });
    }

    res.json({ success: true, data: { orders, total } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};


// ── GARDENER MANAGEMENT ───────────────────────────────────────────────────────
exports.getGardeners = async (req, res) => {
  try {
    const { page = 1, limit = 20, status, city, search } = req.query;
    // Deleted gardeners kept only for paid history have their phone moved to X<id>_…; hide them.
    const where = { role: 'gardener', phone: { [Op.notLike]: 'X%' }, ...dateRangeWhere(req.query) };
    if (status === 'pending') where.is_approved = false;
    else if (status === 'active') { where.is_approved = true; where.is_active = true; }
    else if (status === 'inactive') where.is_active = false;
    if (city) where.city = city;
    if (search) where[Op.or] = [{ name: { [Op.like]: `%${search}%` } }, { phone: { [Op.like]: `%${search}%` } }];
    // Supervisors: their own team only.
    const sc = await require('../services/scope.service').supervisorScope(req);
    if (sc) where.id = { [Op.in]: sc.gardenerIds.length ? sc.gardenerIds : [0] };

    const { count, rows } = await User.findAndCountAll({
      where,
      include: [
        { model: GardenerProfile, as: 'gardenerProfile' },
        { 
          model: GardenerZone, as: 'assignedGeofences',
          include: [{ model: Geofence, as: 'geofence', attributes: ['id', 'name', 'city'] }]
        }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });
    res.json({ success: true, data: { gardeners: rows, total: count, page: parseInt(page), pages: Math.ceil(count / limit) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.approveGardener = async (req, res) => {
  try {
    const { user_id, supervisor_id } = req.body;
    const user = await User.findOne({ where: { id: user_id, role: 'gardener' } });
    if (!user) return res.status(404).json({ success: false, message: 'Gardener not found' });

    await user.update({ is_approved: true, is_active: true });
    if (supervisor_id) await GardenerProfile.update({ supervisor_id }, { where: { user_id } });

    await sendWhatsApp(user.phone, templates.welcomeGardener(user.name));
    res.json({ success: true, message: 'Gardener approved' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.rejectGardener = async (req, res) => {
  try {
    const { user_id, reason } = req.body;
    // Outstanding company tools block deactivation unless forced with a reason.
    if (!await require('./asset.controller').guardDeactivation(req, res, user_id)) return;
    await User.update({ is_active: false }, { where: { id: user_id } });
    // Policy 6.2: a gardener the company rejects gets the registration fee back
    // in full — queue the refund for ops to pay (decided in Fee refunds).
    let refund = null;
    try {
      const p = await GardenerProfile.findOne({ where: { user_id }, attributes: ['fee_paid_paise'] });
      if (p && p.fee_paid_paise > 0) {
        refund = await require('../services/gardenerOnboarding.service')
          .requestRefund(user_id, { reason_code: 'company_rejected', note: reason || 'Application rejected' }, req.user);
      }
    } catch (e) { if (e.status !== 409) console.error('[reject] refund queue failed:', e.message); }
    res.json({ success: true, message: refund ? 'Gardener rejected — fee refund queued for approval' : 'Gardener rejected', ...(refund ? { data: { fee_refund_id: refund.id } } : {}) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── DELETE GARDENER (with their orders) ─────────────────────────────────────
// Ruled 25 Dec 2026: deleting a gardener also deletes their UNPAID bookings;
// PAID ones are kept (money + GST invoices intact):
//   • unpaid bookings (not paid, not a monthly-plan visit) → deleted with
//     everything attached (logs, offers, photos, add-ons, pending payments …)
//   • paid upcoming bookings → back to unassigned for ops to reassign
//   • paid finished bookings → kept; the gardener's name/phone are wiped
// The gardener is then deleted outright, or — when paid history, payouts,
// rewards or tips still point at them — deactivated and anonymised.
const CLOSED_STATUSES = ['completed', 'cancelled', 'failed', 'customer_no_show'];
// Children of a booking, deleted before it (order matters for nested ones).
const BOOKING_CHILDREN = [
  'VisitReportAudit', 'VisitReport', 'RatingAppeal', 'Review', 'VisitChecklistResponse', 'VisitChecklistVersion',
  'VisitMaterial', 'VisitPhoto', 'PlantHealthReport', 'BookingAddOn', 'BookingExtra', 'BookingProduct',
  'BookingTimeAddon', 'BookingTracking', 'BookingLog', 'DispatchOffer', 'ContactAttempt', 'GardenerNoShow',
  'SLABreach', 'Escalation', 'OpsTask', 'Complaint', 'CustomerRequest', 'Tip', 'RewardPenalty', 'Payment',
];
// Kept records that only point at the booking: unlinked instead of deleted.
const BOOKING_LINKS_TO_CLEAR = ['ManualInvoice', 'ServiceLead'];
// Anything here still pointing at the gardener means they can't be hard-deleted.
const GARDENER_HISTORY = ['Booking', 'WithdrawalRequest', 'RewardPenalty', 'Tip', 'TipPayout', 'GardenerEarning', 'GardenerStatement', 'GardenerFeeLedger'];

exports.deleteGardener = async (req, res) => {
  try {
    const M = require('../models');
    const gid = parseInt(req.params.id, 10);
    const user = await User.findOne({ where: { id: gid, role: 'gardener' } });
    if (!user) return res.status(404).json({ success: false, message: 'Gardener not found' });
    // Outstanding company tools block deletion unless forced with a reason.
    if (!await require('./asset.controller').guardDeactivation(req, res, user.id)) return;

    const bookings = await Booking.findAll({
      where: { gardener_id: gid },
      attributes: ['id', 'status', 'payment_status', 'subscription_id', 'booking_type'],
    });
    const isPaid = (b) => b.payment_status === 'paid' || !!b.subscription_id || b.booking_type === 'subscription';
    const unpaidIds = bookings.filter((b) => !isPaid(b)).map((b) => b.id);
    const reopenIds = bookings.filter((b) => isPaid(b) && !CLOSED_STATUSES.includes(b.status)).map((b) => b.id);
    const keptFinished = bookings.filter((b) => isPaid(b) && CLOSED_STATUSES.includes(b.status)).length;

    await M.sequelize.transaction(async (t) => {
      if (unpaidIds.length) {
        for (const name of BOOKING_LINKS_TO_CLEAR) {
          if (M[name]?.rawAttributes?.booking_id) await M[name].update({ booking_id: null }, { where: { booking_id: unpaidIds }, transaction: t });
        }
        for (const name of BOOKING_CHILDREN) {
          if (M[name]?.rawAttributes?.booking_id) await M[name].destroy({ where: { booking_id: unpaidIds }, transaction: t });
        }
        await Booking.destroy({ where: { id: unpaidIds }, transaction: t });
      }
      if (reopenIds.length) {
        await Booking.update({ gardener_id: null, status: 'pending', dispatch_state: 'unassigned' }, { where: { id: reopenIds }, transaction: t });
        if (M.DispatchOffer) await M.DispatchOffer.destroy({ where: { booking_id: reopenIds, gardener_id: gid }, transaction: t });
      }
      await GardenerZone.destroy({ where: { gardener_id: gid }, transaction: t });
    });

    const summary = [
      unpaidIds.length ? `${unpaidIds.length} unpaid booking(s) deleted` : null,
      reopenIds.length ? `${reopenIds.length} paid upcoming booking(s) moved back to unassigned` : null,
      keptFinished ? `${keptFinished} paid finished booking(s) kept` : null,
    ].filter(Boolean).join('; ');

    // Anything still pointing at the gardener → deactivate + anonymise.
    let history = 0;
    for (const name of GARDENER_HISTORY) {
      if (M[name]?.rawAttributes?.gardener_id) history += await M[name].count({ where: { gardener_id: gid } }).catch(() => 0);
    }
    const anonymise = async () => {
      await user.update({
        name: `Deleted gardener #${user.id}`, is_active: false, is_approved: false, fcm_token: null,
        phone: `X${user.id}_${user.phone || ''}`.slice(0, 15), email: null,
      });
      await GardenerProfile.update({ is_available: false }, { where: { user_id: gid } });
    };
    if (history) {
      await anonymise();
      return res.json({
        success: true, deactivated: true,
        message: `Gardener removed${summary ? ` (${summary})` : ''}. Paid records still refer to them, so the profile was deactivated and anonymised instead of erased. The phone number is free again.`,
      });
    }
    try {
      await M.sequelize.transaction(async (t) => {
        for (const name of ['Attendance', 'GardenerConsent', 'LeaveRequest', 'ModelSwitchRequest', 'RatingWarning', 'AssetRequest']) {
          if (M[name]?.rawAttributes?.gardener_id) await M[name].destroy({ where: { gardener_id: gid }, transaction: t });
        }
        await GardenerProfile.destroy({ where: { user_id: gid }, transaction: t });
        await user.destroy({ transaction: t });
      });
    } catch (e) {
      // Referenced somewhere not listed (FK) — fall back to anonymising.
      await anonymise();
      return res.json({ success: true, deactivated: true, message: `Gardener removed${summary ? ` (${summary})` : ''}; deactivated and anonymised because other records still refer to them.` });
    }
    res.json({ success: true, message: `Gardener "${user.name}" permanently deleted${summary ? ` (${summary})` : ''}.` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── SUPERVISOR MANAGEMENT ─────────────────────────────────────────────────────
exports.createSupervisor = async (req, res) => {
  try {
    const { name, phone, email, password, address, city, state, pincode, geofence_id, service_zone_id } = req.body;

    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
    if (!phone || !/^\d{10}$/.test(phone)) return res.status(400).json({ success: false, message: 'Phone must be exactly 10 digits' });
    if (!password || password.length < 8) return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Invalid email format' });
    if (pincode && !/^\d{6}$/.test(pincode)) return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });

    const existing = await User.findOne({ where: { phone } });
    if (existing) return res.status(400).json({ success: false, message: 'Phone already registered' });
    if (email) {
      const existingEmail = await User.findOne({ where: { email } });
      if (existingEmail) return res.status(400).json({ success: false, message: 'Email already registered' });
    }

    const hashed = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: name.trim(), phone, email: email || null, password: hashed,
      role: 'supervisor', is_active: true, is_approved: true,
      address: address || null, city: city || null, state: state || null, pincode: pincode || null,
      geofence_id: geofence_id || null, service_zone_id: service_zone_id || null,
      referral_code: `SUP${phone.slice(-6)}`,
    });
    const u = user.toJSON(); delete u.password; delete u.otp;
    res.status(201).json({ success: true, data: u });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.updateSupervisor = async (req, res) => {
  try {
    const { name, phone, email, password, gardener_ids, address, city, state, pincode, geofence_id, service_zone_id } = req.body;
    const user = await User.findByPk(req.params.id);
    if (!user || user.role !== 'supervisor') return res.status(404).json({ success: false, message: 'Supervisor not found' });

    if (phone && !/^\d{10}$/.test(phone)) return res.status(400).json({ success: false, message: 'Phone must be exactly 10 digits' });
    if (password && password.length < 8) return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Invalid email format' });
    if (pincode && !/^\d{6}$/.test(pincode)) return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });

    if (phone && phone !== user.phone) {
      const dupe = await User.findOne({ where: { phone } });
      if (dupe) return res.status(400).json({ success: false, message: 'Phone already in use' });
    }
    if (email && email !== user.email) {
      const dupe = await User.findOne({ where: { email } });
      if (dupe) return res.status(400).json({ success: false, message: 'Email already in use' });
    }

    const updates = {};
    if (name !== undefined) updates.name = name;
    if (phone !== undefined) updates.phone = phone;
    if (email !== undefined) updates.email = email || null;
    if (address !== undefined) updates.address = address || null;
    if (city !== undefined) updates.city = city || null;
    if (state !== undefined) updates.state = state || null;
    if (pincode !== undefined) updates.pincode = pincode || null;
    if (geofence_id !== undefined) updates.geofence_id = geofence_id || null;
    if (service_zone_id !== undefined) updates.service_zone_id = service_zone_id || null;
    if (password) {
      updates.password = await bcrypt.hash(password, 10);
      updates.password_changed_at = new Date();
      updates.token_version = (user.token_version || 0) + 1; // admin reset revokes old sessions
    }
    await user.update(updates);

    if (Array.isArray(gardener_ids)) {
      // Clear old assignments and set new ones for the selected gardeners
      await GardenerProfile.update({ supervisor_id: null }, { where: { supervisor_id: user.id } });
      if (gardener_ids.length > 0) {
        await GardenerProfile.update({ supervisor_id: user.id }, { where: { user_id: { [Op.in]: gardener_ids } } });
      }
    }

    res.json({ success: true, message: 'Supervisor updated' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getSupervisors = async (req, res) => {
  try {
    const supervisors = await User.findAll({
      where: { role: 'supervisor', is_active: true },
      attributes: { exclude: ['password', 'otp'] },
      include: [
        {
          model: GardenerProfile,
          as: 'team',
          include: [{ model: User, as: 'user', attributes: ['id', 'name', 'phone'] }]
        }
      ],
      order: [['created_at', 'DESC']]
    });

    // Virtual field for team size
    const results = supervisors.map(s => {
      const data = s.toJSON();
      data.team_size = s.team?.length || 0;
      return data;
    });

    res.json({ success: true, data: results });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.deleteSupervisor = async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id);
    if (!user || user.role !== 'supervisor') return res.status(404).json({ success: false, message: 'Supervisor not found' });
    // Deactivate instead of hard-deleting: keeps the audit trail, booking logs,
    // complaint assignments etc. pointing at a real user. Sessions are revoked
    // (token_version bump) and the team is detached so it can be reassigned.
    const detached = await GardenerProfile.update({ supervisor_id: null }, { where: { supervisor_id: user.id } });
    await user.update({ is_active: false, token_version: (user.token_version || 0) + 1 });
    res.json({ success: true, message: 'Supervisor deactivated', data: { id: user.id, is_active: false, detached_gardeners: detached[0] || 0 } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── SERVICE ZONE MANAGEMENT ───────────────────────────────────────────────────
exports.getZones = async (req, res) => {
  try {
    const zones = await ServiceZone.findAll({ order: [['city', 'ASC'], ['name', 'ASC']] });
    res.json({ success: true, data: zones });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.createZone = async (req, res) => {
  try {
    const zone = await ServiceZone.create(req.body);
    res.status(201).json({ success: true, data: zone });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.updateZone = async (req, res) => {
  try {
    await ServiceZone.update(req.body, { where: { id: req.params.id } });
    const zone = await ServiceZone.findByPk(req.params.id);
    res.json({ success: true, data: zone });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PLAN MANAGEMENT ───────────────────────────────────────────────────────────
// Fixed monthly/annual plans were retired on 15 Dec 2026 — monthly prices live
// in the matrix (Pricing → Monthly matrix), and the one monthly card is
// generated from it. Only one-time (ondemand) plans are edited here.
const MATRIX_SLUG = 'monthly-care-matrix';
const retiredPlanMsg = 'Fixed monthly plans are retired. Edit monthly prices in the monthly price matrix instead.';

exports.createPlan = async (req, res) => {
  try {
    if ((req.body.plan_type || 'subscription') === 'subscription') {
      return res.status(400).json({ success: false, message: retiredPlanMsg });
    }
    const plan = await ServicePlan.create(req.body);
    res.status(201).json({ success: true, data: plan });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.updatePlan = async (req, res) => {
  try {
    const oldPlan = await ServicePlan.findByPk(req.params.id);
    if (!oldPlan) return res.status(404).json({ success: false, message: 'Plan not found' });
    if (oldPlan.plan_type === 'subscription' || req.body.plan_type === 'subscription') {
      return res.status(400).json({ success: false, message: retiredPlanMsg });
    }
    // DECIMAL comes back from Sequelize as a string — compare numerically so an
    // unchanged price doesn't log a spurious price hike on every save.
    if (req.body.price != null && Number(req.body.price) !== Number(oldPlan.price)) {
      await PriceHikeLog.create({ plan_id: req.params.id, old_price: oldPlan.price, new_price: req.body.price, reason: req.body.price_reason || 'Manual update', applied_by: req.user.id });
    }
    // Static update() skips the slug hook — normalize / ensure a slug here.
    if (req.body.slug !== undefined) {
      const { slugify, uniqueSlug } = require('../utils/slug');
      req.body.slug = req.body.slug
        ? slugify(req.body.slug)
        : await uniqueSlug(ServicePlan, req.body.name || oldPlan.name, oldPlan.id);
    }
    await ServicePlan.update(req.body, { where: { id: req.params.id } });
    const plan = await ServicePlan.findByPk(req.params.id);
    res.json({ success: true, data: plan });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.deletePlan = async (req, res) => {
  try {
    const { ServicePlan, Subscription } = require('../models');
    const plan = await ServicePlan.findByPk(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    if (plan.slug === MATRIX_SLUG) {
      return res.status(400).json({ success: false, message: 'The Monthly Plant Care card is generated from the price matrix and cannot be deleted.' });
    }

    // Plans referenced by subscriptions can't be hard-deleted (it would orphan
    // them) — deactivate so it disappears from the app while history is kept.
    const inUse = await Subscription.count({ where: { plan_id: plan.id } });
    if (inUse > 0) {
      await plan.update({ is_active: false });
      return res.json({ success: true, deactivated: true, message: `Plan has ${inUse} subscription(s), so it was deactivated and hidden from customers instead of permanently deleted.` });
    }

    try {
      await plan.destroy();
      return res.json({ success: true, message: 'Plan deleted' });
    } catch (e) {
      // Referenced by historical records (e.g. price-hike logs) — deactivate.
      await plan.update({ is_active: false });
      return res.json({ success: true, deactivated: true, message: 'Plan is referenced by historical records, so it was deactivated and hidden instead of permanently deleted.' });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin plan list — includes inactive (soft-deleted) plans so they remain
// visible and can be reactivated. Active ones sort first.
exports.getAllPlans = async (req, res) => {
  try {
    const plans = await ServicePlan.findAll({ order: [['is_active', 'DESC'], ['price', 'ASC']] });
    res.json({ success: true, data: plans });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Activate / deactivate a plan (used to restore a soft-deleted plan).
exports.setPlanActive = async (req, res) => {
  try {
    const plan = await ServicePlan.findByPk(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    const active = req.body.is_active === true || req.body.is_active === 'true' || req.body.is_active === 1;
    if (plan.plan_type === 'subscription') {
      return res.status(400).json({ success: false, message: plan.slug === MATRIX_SLUG
        ? 'The Monthly Plant Care card follows the price matrix and is always shown.'
        : retiredPlanMsg });
    }
    await plan.update({ is_active: active });
    res.json({ success: true, data: plan, message: active ? 'Plan reactivated' : 'Plan deactivated' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── REWARD/PENALTY ────────────────────────────────────────────────────────────
exports.createRewardPenalty = async (req, res) => {
  try {
    const { gardener_id, type, amount, reason, description, booking_id } = req.body;
    const rp = await RewardPenalty.create({ gardener_id, type, amount, reason, description, booking_id });
    // Update gardener earnings
    if (type === 'reward') await GardenerProfile.increment({ total_earnings: amount }, { where: { user_id: gardener_id } });
    else await GardenerProfile.decrement({ total_earnings: amount }, { where: { user_id: gardener_id } });
    await rp.update({ status: 'applied', applied_at: new Date() });
    res.status(201).json({ success: true, data: rp });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getRewardPenalties = async (req, res) => {
  try {
    const { gardener_id, type, page = 1, limit = 20 } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (gardener_id) where.gardener_id = gardener_id;
    if (type) where.type = type;
    const { count, rows } = await RewardPenalty.findAndCountAll({
      where,
      include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });
    res.json({ success: true, data: { items: rows, total: count } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── CUSTOMERS ─────────────────────────────────────────────────────────────────
exports.getCustomers = async (req, res) => {
  try {
    const { page = 1, limit = 20, search, city, status } = req.query;
    // Removed customers (kept only for invoice history) never show in the list.
    const where = { role: 'customer', removed_at: null, ...dateRangeWhere(req.query) };
    if (status === 'blocked') where.is_active = false;
    else if (status === 'active') where.is_active = true;
    if (search) {
      where[Op.or] = [
        { name: { [Op.like]: `%${search}%` } },
        { phone: { [Op.like]: `%${search}%` } },
        { email: { [Op.like]: `%${search}%` } }
      ];
      if (!isNaN(search)) where[Op.or].push({ id: search });
    }
    if (city) where.city = city;
    const { count, rows } = await User.findAndCountAll({
      where,
      attributes: {
        exclude: ['password', 'otp'],
        // Per-customer aggregates so the list shows real numbers (matches the
        // detail modal). Total spent = money actually PAID across all channels:
        // direct bookings + subscription plans + shop orders. Subscription
        // visit bookings are excluded so plan money isn't counted twice.
        include: [
          [User.sequelize.literal('(SELECT COUNT(*) FROM bookings WHERE bookings.customer_id = User.id)'), 'total_bookings'],
          [User.sequelize.literal(`(
            (SELECT COALESCE(SUM(total_amount),0) FROM bookings WHERE bookings.customer_id = User.id AND bookings.subscription_id IS NULL AND bookings.payment_status = 'paid')
            + (SELECT COALESCE(SUM(amount_paid),0) FROM subscriptions WHERE subscriptions.customer_id = User.id)
            + (SELECT COALESCE(SUM(total_amount),0) FROM orders WHERE orders.customer_id = User.id AND orders.payment_status = 'paid')
          )`), 'total_spent']
        ]
      },
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit,
      subQuery: false
    });
    res.json({ success: true, data: { customers: rows, total: count, page: parseInt(page), pages: Math.ceil(count / limit) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── CUSTOMER MANAGEMENT ──────────────────────────────────────────────────────
// PATCH /admin/customers/:id { name?, email?, address?, city?, state?, pincode?, is_active? }
// is_active=false blocks the account: signed out at once, OTP sign-in refused.
exports.updateCustomer = async (req, res) => {
  try {
    const user = await User.findOne({ where: { id: req.params.id, role: 'customer', removed_at: null } });
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found' });
    const b = req.body || {};
    const patch = {};
    if (b.name !== undefined) {
      const name = String(b.name || '').trim();
      if (name.length < 2) return res.status(400).json({ success: false, message: 'Name must be at least 2 characters' });
      patch.name = name.slice(0, 100);
    }
    if (b.email !== undefined) {
      const email = String(b.email || '').trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Enter a valid email address' });
      if (email && await User.findOne({ where: { email, id: { [Op.ne]: user.id } }, attributes: ['id'] })) {
        return res.status(409).json({ success: false, message: 'That email is already used by another account' });
      }
      patch.email = email ? email.slice(0, 100) : null;
    }
    for (const k of ['address', 'city', 'state']) if (b[k] !== undefined) patch[k] = b[k] ? String(b[k]).trim().slice(0, k === 'address' ? 1000 : 100) : null;
    if (b.pincode !== undefined) {
      const pin = String(b.pincode || '').trim();
      if (pin && !/^\d{6}$/.test(pin)) return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });
      patch.pincode = pin || null;
    }
    if (b.is_active !== undefined) {
      patch.is_active = !!b.is_active;
      if (!patch.is_active && user.is_active) {
        patch.token_version = (user.token_version || 0) + 1; // signed out everywhere
        patch.fcm_token = null;
      }
    }
    await user.update(patch);
    const data = user.toJSON();
    for (const k of ['password', 'otp', 'otp_expires_at', 'totp_secret', 'invite_token_hash']) delete data[k];
    res.json({
      success: true,
      message: b.is_active === false ? `${user.name} is blocked and signed out` : b.is_active === true ? `${user.name} can sign in again` : 'Customer updated',
      data,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /admin/customers/:id — same safety model as deleting a gardener:
// refused while the customer has an open booking or a live plan; a customer
// with any history (bookings, plans, orders, payments, wallet, tips,
// complaints, invoices) is REMOVED instead — deactivated, signed out, email
// cleared and phone freed (the number can sign up fresh), name kept on past
// invoices; one with no history at all is deleted outright.
exports.deleteCustomer = async (req, res) => {
  try {
    const M = require('../models');
    const id = parseInt(req.params.id) || 0;
    const user = await User.findOne({ where: { id, role: 'customer', removed_at: null } });
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found' });

    const openBookings = await Booking.count({ where: { customer_id: id, status: { [Op.notIn]: ['completed', 'cancelled', 'failed', 'customer_no_show'] } } });
    const livePlans = await M.Subscription.count({ where: { customer_id: id, status: { [Op.in]: ['active', 'paused'] } } });
    if (openBookings || livePlans) {
      const parts = [openBookings ? `${openBookings} open booking(s)` : null, livePlans ? `${livePlans} active plan(s)` : null].filter(Boolean).join(' and ');
      return res.status(400).json({ success: false, message: `${user.name} has ${parts}. Cancel or complete them first, then delete.` });
    }

    const count = (model, where) => (M[model] ? M[model].count({ where }).catch(() => 0) : 0);
    const history = (await Promise.all([
      count('Booking', { customer_id: id }), count('Subscription', { customer_id: id }), count('Order', { customer_id: id }),
      count('Payment', { user_id: id }), count('WalletCredit', { user_id: id }), count('WalletDebit', { user_id: id }),
      count('Tip', { customer_id: id }), count('Complaint', { customer_id: id }), count('Review', { customer_id: id }),
      count('ManualInvoice', { customer_id: id }), count('CustomerRequest', { customer_id: id }),
    ])).reduce((a, n) => a + n, 0);

    const removeKeepHistory = async () => {
      await user.update({
        is_active: false, removed_at: new Date(), token_version: (user.token_version || 0) + 1,
        phone: `X${user.id}_${user.phone}`.slice(0, 15), email: null, fcm_token: null, otp: null,
      });
      return res.json({
        success: true, removed: true,
        message: `${user.name} has past bookings or payments, so the account was removed and signed out but kept on old invoices. Their phone number is free to sign up again.`,
      });
    };
    if (history) return removeKeepHistory();

    try {
      await M.sequelize.transaction(async (transaction) => {
        for (const model of ['UserAddress', 'Wishlist', 'PlantIdentification', 'AutopayMandate']) {
          if (M[model]) await M[model].destroy({ where: { user_id: id }, transaction });
        }
        if (M.Notification) await M.Notification.destroy({ where: { user_id: id }, transaction });
        await user.destroy({ transaction });
      });
    } catch (e) {
      // Referenced somewhere not counted above (FK) — keep the row, remove it.
      return removeKeepHistory();
    }
    res.json({ success: true, message: `${user.name} has been permanently deleted.` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ALL BOOKINGS ──────────────────────────────────────────────────────────────
exports.getAllBookings = async (req, res) => {
  try {
    const { page = 1, limit = 20, status, zone_id, geofence_id, date, gardener_id, customer_id, subscription_id, search } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (status) where.status = status;
    if (geofence_id) where.geofence_id = geofence_id;
    else if (zone_id) where.zone_id = zone_id;
    if (date) where.scheduled_date = date;
    if (gardener_id) where.gardener_id = gardener_id;
    if (customer_id) where.customer_id = customer_id;
    if (subscription_id) where.subscription_id = subscription_id;

    if (search) {
      where[Op.or] = [
        { booking_number: { [Op.like]: `%${search}%` } },
        { '$customer.name$': { [Op.like]: `%${search}%` } },
        { '$customer.phone$': { [Op.like]: `%${search}%` } },
        { '$gardener.name$': { [Op.like]: `%${search}%` } }
      ];
    }
    // Supervisors: team gardeners' bookings + unassigned bookings in their zones.
    const scope = require('../services/scope.service');
    const sc = await scope.supervisorScope(req);
    if (sc) where[Op.and] = [scope.bookingWhere(sc)];

    const { count, rows } = await Booking.findAndCountAll({
      where,
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'profile_image', 'city', 'address'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone', 'profile_image'] },
        { model: ServiceZone, as: 'zone', attributes: ['id', 'name', 'city', 'center_latitude', 'center_longitude'] },
        { model: Geofence, as: 'geofenceRef', attributes: ['id', 'name', 'city'] },
        { model: Subscription, as: 'subscription', include: [{ model: ServicePlan, as: 'plan', attributes: ['name'] }] }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit,
      distinct: true
    });
    res.json({ success: true, data: { bookings: rows, total: count, page: parseInt(page), pages: Math.ceil(count / limit) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PRICE HIKE CRON ───────────────────────────────────────────────────────────
exports.triggerPriceHike = async (req, res) => {
  try {
    const { percentage, reason, zone_ids, plan_ids } = req.body;
    const results = [];

    if (zone_ids && zone_ids.length > 0) {
      for (const zid of zone_ids) {
        const zone = await ServiceZone.findByPk(zid);
        if (zone) {
          const newPrice = parseFloat((zone.base_price * (1 + percentage / 100)).toFixed(2));
          await PriceHikeLog.create({ zone_id: zid, old_price: zone.base_price, new_price: newPrice, hike_percentage: percentage, reason, applied_by: req.user.id });
          await zone.update({ base_price: newPrice });
          results.push({ type: 'zone', id: zid, name: zone.name, old: zone.base_price, new: newPrice });
        }
      }
    }

    if (plan_ids && plan_ids.length > 0) {
      for (const pid of plan_ids) {
        const plan = await ServicePlan.findByPk(pid);
        if (plan) {
          const newPrice = parseFloat((plan.price * (1 + percentage / 100)).toFixed(2));
          await PriceHikeLog.create({ plan_id: pid, old_price: plan.price, new_price: newPrice, hike_percentage: percentage, reason, applied_by: req.user.id });
          await plan.update({ price: newPrice });
          results.push({ type: 'plan', id: pid, name: plan.name, old: plan.price, new: newPrice });
        }
      }
    }

    res.json({ success: true, message: `Price hike applied`, data: results });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER UTILIZATION RATE ─────────────────────────────────────────────────
exports.getUtilizationReport = async (req, res) => {
  try {
    const { period = '30', zone_id, geofence_id } = req.query;
    const days = parseInt(period);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Resolve city from geofence/zone
    let cityFilter = null;
    const gfId = geofence_id || zone_id;
    let gardenerCond = '';
    if (gfId) {
      const { Geofence } = require('../models');
      const gf = await Geofence.findByPk(gfId);
      if (gf) cityFilter = gf.city;
      gardenerCond = `AND (u.geofence_id = :gfId OR (u.geofence_id IS NULL AND u.city = :city))`;
    }

    // Max possible jobs: assume 6 jobs/day, 6 days/week
    const maxJobsPerDay = 6;
    const workingDays = Math.round(days * (6 / 7));
    const maxPossibleJobs = maxJobsPerDay * workingDays;

    const utilization = await db.query(`
      SELECT
        u.id, u.name, u.phone, u.city,
        gp.rating, gp.is_available,
        COUNT(b.id) AS total_assigned,
        SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN b.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(CASE WHEN b.status = 'failed'    THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN b.status = 'completed' THEN b.total_amount ELSE 0 END) AS earnings,
        ROUND(
          SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) / :maxJobs * 100, 1
        ) AS utilization_pct,
        ROUND(
          SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) /
          NULLIF(COUNT(b.id), 0) * 100, 1
        ) AS completion_pct
      FROM users u
      JOIN gardener_profiles gp ON u.id = gp.user_id
      LEFT JOIN bookings b ON b.gardener_id = u.id AND b.created_at >= :since
      WHERE u.role = 'gardener' AND u.is_active = 1 AND u.is_approved = 1 ${gardenerCond}
      GROUP BY u.id, u.name, u.phone, u.city, gp.rating, gp.is_available
      ORDER BY utilization_pct DESC
    `, {
      replacements: { maxJobs: maxPossibleJobs, since, city: cityFilter, gfId },
      type: db.QueryTypes.SELECT
    });

    const avgUtilization = utilization.length > 0
      ? (utilization.reduce((s, g) => s + Number(g.utilization_pct || 0), 0) / utilization.length).toFixed(1)
      : 0;

    res.json({
      success: true,
      data: {
        gardeners: utilization,
        summary: {
          avg_utilization_pct: avgUtilization,
          overloaded: utilization.filter(g => Number(g.utilization_pct) > 80).length,
          underutilized: utilization.filter(g => Number(g.utilization_pct) < 30).length,
          optimal: utilization.filter(g => Number(g.utilization_pct) >= 30 && Number(g.utilization_pct) <= 80).length,
          total_gardeners: utilization.length,
          max_possible_jobs_per_gardener: maxPossibleJobs,
          period_days: days,
        },
        selectedCity: cityFilter || null
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GEOFENCE MANAGEMENT ───────────────────────────────────────────────────────
exports.updateGardener = async (req, res) => {
  try {
    const { supervisor_id, is_active } = req.body;
    const gardener = await User.findByPk(req.params.id);
    if (!gardener || gardener.role !== 'gardener') return res.status(404).json({ success: false, message: 'Gardener not found' });

    const deactivating = is_active !== undefined && (is_active === false || is_active === 'false' || is_active === 0) && gardener.is_active;
    if (deactivating && !await require('./asset.controller').guardDeactivation(req, res, gardener.id)) return;
    if (is_active !== undefined) await gardener.update({ is_active });

    if (supervisor_id !== undefined) {
      await GardenerProfile.update({ supervisor_id: supervisor_id || null }, { where: { user_id: gardener.id } });
    }

    res.json({ success: true, message: 'Gardener updated' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getAdminFaqs = async (req, res) => {
  try {
    const faqs = await Faq.findAll({ order: [['display_order', 'ASC'], ['category', 'ASC']] });
    res.json({ success: true, data: faqs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getPublicFaqs = async (req, res) => {
  try {
    const faqs = await Faq.findAll({ where: { is_active: true }, order: [['display_order', 'ASC'], ['category', 'ASC']] });
    res.json({ success: true, data: faqs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createFaq = async (req, res) => {
  try {
    const faq = await Faq.create(req.body);
    res.status(201).json({ success: true, data: faq });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateFaq = async (req, res) => {
  try {
    await Faq.update(req.body, { where: { id: req.params.id } });
    const faq = await Faq.findByPk(req.params.id);
    res.json({ success: true, data: faq });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteFaq = async (req, res) => {
  try {
    await Faq.destroy({ where: { id: req.params.id } });
    res.json({ success: true, message: 'FAQ deleted permanently' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getGeofences = async (req, res) => {
  try {
    const { Geofence } = require('../models');
    const geofences = await Geofence.findAll({ order: [['city', 'ASC'], ['name', 'ASC']] });
    res.json({ success: true, data: geofences });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.createGeofence = async (req, res) => {
  try {
    const { Geofence } = require('../models');
    const { name, city, state, polygon_coords, is_active, base_price, min_plants, product_markup, time_addon_minutes, time_addon_price, visit_minutes } = req.body;
    if (!polygon_coords || !Array.isArray(polygon_coords) || polygon_coords.length < 3) {
      return res.status(400).json({ success: false, message: 'polygon_coords must be an array of at least 3 [lat, lng] points' });
    }
    const geofence = await Geofence.create({
      name, city, state: state || '',
      polygon_coords: JSON.stringify(polygon_coords),
      is_active: is_active !== false,
      base_price: parseFloat(base_price) || 0,
      min_plants: parseInt(min_plants) || 1,
      product_markup: parseFloat(product_markup) || 0,
      visit_minutes: parseInt(visit_minutes) || 60,
      time_addon_minutes: parseInt(time_addon_minutes) || 30,
      time_addon_price: parseFloat(time_addon_price) || 0,
      // New zones start on the approved one-time per-plant rates and
      // vermicompost prices; edit them on the zone's pricing panel.
      plant_rate_intervals: require('../services/oneTimePricing').DEFAULT_INTERVALS,
      vermicompost_prices: require('../services/oneTimePricing').DEFAULT_VERMICOMPOST,
      created_by: req.user.id
    });
    require('../services/oneTimePricing').logPricingAudit({
      entity_type: 'zone_pricing', entity_id: geofence.id, zone_id: geofence.id, action: 'create',
      after: { base_price: Number(geofence.base_price) }, actor_id: req.user.id, note: 'Zone created with the default one-time rates',
    });
    res.status(201).json({ success: true, data: geofence });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.updateGeofence = async (req, res) => {
  try {
    const { Geofence } = require('../models');
    const geofence = await Geofence.findByPk(req.params.id);
    if (!geofence) return res.status(404).json({ success: false, message: 'Geofence not found' });
    const { name, city, state, polygon_coords, is_active, base_price, min_plants, product_markup, time_addon_minutes, time_addon_price, visit_minutes } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (city !== undefined) updates.city = city;
    if (state !== undefined) updates.state = state;
    if (is_active !== undefined) updates.is_active = is_active;
    if (base_price !== undefined) updates.base_price = parseFloat(base_price) || 0;
    if (min_plants !== undefined) updates.min_plants = parseInt(min_plants) || 1;
    if (product_markup !== undefined) updates.product_markup = parseFloat(product_markup) || 0;
    if (time_addon_minutes !== undefined) updates.time_addon_minutes = parseInt(time_addon_minutes) || 30;
    if (time_addon_price !== undefined) updates.time_addon_price = parseFloat(time_addon_price) || 0;
    if (visit_minutes !== undefined) updates.visit_minutes = parseInt(visit_minutes) || 60;
    if (polygon_coords && Array.isArray(polygon_coords) && polygon_coords.length >= 3) {
      updates.polygon_coords = JSON.stringify(polygon_coords);
    }
    const oldBase = Number(geofence.base_price) || 0;
    await geofence.update(updates);
    if (updates.base_price !== undefined && updates.base_price !== oldBase) {
      await require('../services/oneTimePricing').logPricingAudit({
        entity_type: 'zone_pricing', entity_id: geofence.id, zone_id: geofence.id, action: 'update',
        before: { base_price: oldBase }, after: { base_price: updates.base_price },
        actor_id: req.user.id, note: 'Base price changed from the zone settings',
      });
    }
    res.json({ success: true, data: geofence });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.deleteGeofence = async (req, res) => {
  try {
    const { Geofence } = require('../models');
    const geofence = await Geofence.findByPk(req.params.id);
    if (!geofence) return res.status(404).json({ success: false, message: 'Geofence not found' });
    await geofence.destroy();
    res.json({ success: true, message: 'Geofence deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ─── SHOP MANAGEMENT ─────────────────────────────────────────────────────────

// Categories
exports.getAdminCategories = async (req, res) => {
  try {
    const categories = await ProductCategory.findAll({ order: [['name', 'ASC']] });
    res.json({ success: true, data: categories });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createCategory = async (req, res) => {
  try {
    const data = { ...req.body };
    // '' from the form = no category-level rate (products keep their own).
    if (data.gst_rate === '') data.gst_rate = null;
    if (req.file) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      data.image_url = `${baseUrl}/uploads/shop/${req.file.filename}`;
    }
    const category = await ProductCategory.create(data);
    res.status(201).json({ success: true, data: category });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateCategory = async (req, res) => {
  try {
    const data = { ...req.body };
    // '' from the form clears the category-level rate (back to per-product).
    if (data.gst_rate === '') data.gst_rate = null;
    if (req.file) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      data.image_url = `${baseUrl}/uploads/shop/${req.file.filename}`;
    }
    // Static update() skips the slug hook — normalize / ensure a slug here.
    if (data.slug !== undefined) {
      const { slugify, uniqueSlug } = require('../utils/slug');
      data.slug = data.slug
        ? slugify(data.slug)
        : await uniqueSlug(ProductCategory, data.name, req.params.id);
    }
    await ProductCategory.update(data, { where: { id: req.params.id } });
    const category = await ProductCategory.findByPk(req.params.id);
    res.json({ success: true, data: category });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteCategory = async (req, res) => {
  try {
    await ProductCategory.update({ is_active: false }, { where: { id: req.params.id } });
    res.json({ success: true, message: 'Category deactivated' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Products
exports.getAdminProducts = async (req, res) => {
  try {
    const products = await Product.findAll({
      where: { ...dateRangeWhere(req.query) },
      include: [{ model: ProductCategory, as: 'category', attributes: ['name', 'gst_rate'] }],
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: products });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createProduct = async (req, res) => {
  try {
    const data = { ...req.body };
    if (req.file) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      data.images = [`${baseUrl}/uploads/shop/${req.file.filename}`];
    }
    const product = await Product.create(data);
    res.status(201).json({ success: true, data: product });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateProduct = async (req, res) => {
  try {
    const data = { ...req.body };
    if (req.file) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      data.images = [`${baseUrl}/uploads/shop/${req.file.filename}`];
    }
    await Product.update(data, { where: { id: req.params.id } });
    const product = await Product.findByPk(req.params.id);
    res.json({ success: true, data: product });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteProduct = async (req, res) => {
  try {
    await Product.update({ is_active: false }, { where: { id: req.params.id } });
    res.json({ success: true, message: 'Product deactivated' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Orders
exports.getAdminOrders = async (req, res) => {
  try {
    const { status, page = 1, limit = 20, search, geofence_id } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (status) where.status = status;
    if (geofence_id) where.geofence_id = geofence_id;

    if (search) {
      // Looked up first: '$customer.name$' can't be used here, because paging with
      // order items puts the WHERE in a subquery that has no customer join.
      const customers = await User.findAll({
        where: { [Op.or]: [{ name: { [Op.like]: `%${search}%` } }, { phone: { [Op.like]: `%${search}%` } }] },
        attributes: ['id'], raw: true,
      });
      const searchConditions = [
        { order_number: { [Op.like]: `%${search}%` } },
        { customer_id: { [Op.in]: customers.map((c) => c.id) } },
      ];
      // Only search by ID if it's a reasonably small positive integer
      const searchId = parseInt(search);
      if (!isNaN(searchId) && searchId > 0 && searchId < 2147483647) {
        searchConditions.push({ id: searchId });
      }
      where[Op.or] = searchConditions;
    }

    const { count, rows } = await Order.findAndCountAll({
      where,
      attributes: {
        include: [
          [
            literal(`(
              SELECT COUNT(*) FROM orders AS o2 
              WHERE o2.customer_id = \`Order\`.customer_id AND o2.id <= \`Order\`.id
            )`),
            'order_sequence'
          ]
        ]
      },
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'city', 'address'] },
        { model: Geofence, as: 'geofenceRef', attributes: ['id', 'name', 'city'] },
        {
          model: OrderItem,
          as: 'items',
          include: [{ model: Product, as: 'product', attributes: ['name', 'icon_key', 'price', 'mrp', 'gst_rate'] }]
        }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit,
      distinct: true
    });
    res.json({ success: true, data: { orders: rows, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const order = await Order.findByPk(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    
    await order.update({ status });
    
    // Notify User
    const notificationService = require('../services/notification.service');
    await notificationService.notifyUser(order.customer_id, {
      title: '📦 Order Updated',
      body: `Your order ${order.order_number} status changed to ${status}.`,
      type: 'info',
      data: { order_id: order.id, status }
    });

    res.json({ success: true, data: order });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.sendBroadcastNotification = async (req, res) => {
  try {
    const { title, body, type, geofence_id, target_role } = req.body;
    const notificationService = require('../services/notification.service');

    let result;
    if (geofence_id) {
      result = await notificationService.notifyGeofence(geofence_id, { title, body, type, targetRole: target_role || 'customer' });
    } else if (['customer', 'gardener'].includes(target_role)) {
      result = await notificationService.notifyRole(target_role, { title, body, type });
    } else {
      result = await notificationService.notifyAll({ title, body, type });
    }

    res.json({ success: true, message: 'Broadcast sent successfully', data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
