// ─────────────────────────────────────────────────────────────────────────────
// Cart handoff — partner systems (first: the WhatsApp chatbot team) put
// services / shop products / a monthly plan into a customer's cart by phone
// number. The customer then signs in on the app or website (OTP on that same
// number) and finds the items in their cart, ready to finish.
//
//   Partner  → POST /api/integrations/cart     (X-Api-Key)
//   Customer → GET  /api/cart/handoffs         (after sign-in) → shown in cart
//            → POST /api/cart/handoffs/:id/claim | dismiss | booked
//
// Prices are NOT taken from the partner: products use the live shop price and
// services are quoted by the normal booking flow when the customer continues.
// API keys live hashed in SystemSetting 'integration_api_keys' and are
// created / revoked from the admin panel (shown once, never stored plain).
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { Op } = require('sequelize');
const { serviceBookingType } = require('../config/serviceTypes');

const KEYS_SETTING = 'integration_api_keys';
const DEFAULT_TTL_DAYS = 14;
const MAX_ITEMS = 20;
const WEB_CART_URL = 'https://gharkamali.com/cart';
const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=in.gobt.gharkamali';
const APP_STORE_URL = 'https://apps.apple.com/in/app/gharkamali/id6809860716';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const bad = (msg, status = 400, extra) => Object.assign(new Error(msg), { httpStatus: status, extra });
const normPhone = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const services = () => require('../config/serviceDetails').SERVICE_DETAILS;
const serviceName = (slug) => { const s = services().find((x) => x.slug === slug); return s ? (s.name || s.title) : null; };

// ── API keys ────────────────────────────────────────────────────────────────

async function readKeys() {
  const { SystemSetting } = require('../models');
  const row = await SystemSetting.findOne({ where: { key: KEYS_SETTING } });
  try { return { row, keys: row && row.value ? JSON.parse(row.value) : [] }; } catch { return { row, keys: [] }; }
}
async function writeKeys(row, keys) {
  const { SystemSetting } = require('../models');
  if (row) await row.update({ value: JSON.stringify(keys) });
  else await SystemSetting.create({ key: KEYS_SETTING, value: JSON.stringify(keys) });
}

async function listKeys() {
  const { keys } = await readKeys();
  return keys.map(({ hash, ...k }) => k);
}

async function createKey(name, createdBy) {
  const label = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40);
  if (label.length < 2) throw bad('Give the key a short name, e.g. "whatsapp".');
  const plain = `gkm_${crypto.randomBytes(24).toString('hex')}`;
  const { row, keys } = await readKeys();
  const entry = { id: crypto.randomBytes(6).toString('hex'), name: label, prefix: plain.slice(0, 10), hash: sha256(plain), created_at: new Date().toISOString(), created_by: createdBy || null, last_used_at: null, revoked_at: null };
  keys.push(entry);
  await writeKeys(row, keys);
  const { hash, ...pub } = entry;
  return { ...pub, key: plain };
}

async function revokeKey(id) {
  const { row, keys } = await readKeys();
  const k = keys.find((x) => x.id === id);
  if (!k) throw bad('Key not found', 404);
  k.revoked_at = k.revoked_at || new Date().toISOString();
  await writeKeys(row, keys);
  return true;
}

// Express middleware: X-Api-Key: gkm_… (or Authorization: Bearer gkm_…).
const lastUsedWrite = new Map();
function requireApiKey(req, res, next) {
  (async () => {
    const auth = String(req.headers.authorization || '');
    const given = String(req.headers['x-api-key'] || (auth.startsWith('Bearer gkm_') ? auth.slice(7) : '')).trim();
    if (!given) return res.status(401).json({ success: false, message: 'Missing X-Api-Key header' });
    const { row, keys } = await readKeys();
    const h = sha256(given);
    const k = keys.find((x) => !x.revoked_at && x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
    if (!k) return res.status(401).json({ success: false, message: 'Invalid or revoked API key' });
    req.integration = { id: k.id, name: k.name };
    // Remember last use (at most once a minute per key).
    if (Date.now() - (lastUsedWrite.get(k.id) || 0) > 60000) {
      lastUsedWrite.set(k.id, Date.now());
      k.last_used_at = new Date().toISOString();
      writeKeys(row, keys).catch(() => {});
    }
    next();
  })().catch((e) => res.status(500).json({ success: false, message: e.message }));
}

// ── Catalogue for the partner (what they may send) ──────────────────────────

async function catalog() {
  const { Product, ServicePlan } = require('../models');
  const [products, plans] = await Promise.all([
    Product.findAll({ where: { is_active: true }, attributes: ['id', 'name', 'price', 'mrp', 'stock_quantity'], order: [['name', 'ASC']], limit: 1000 }),
    ServicePlan.findAll({ where: { is_active: true }, attributes: ['id', 'name', 'plan_type', 'price', 'price_subtitle'], order: [['price', 'ASC']] }).catch(() => []),
  ]);
  return {
    services: services().map((s) => ({ service: s.slug, name: s.name || s.title })),
    plans: plans.map((p) => ({ plan_id: p.id, name: p.name, type: p.plan_type, price: Number(p.price), price_note: p.price_subtitle || null })),
    products: products.map((p) => ({ product_id: p.id, name: p.name, price: Number(p.price), mrp: p.mrp ? Number(p.mrp) : null, in_stock: (p.stock_quantity ?? 1) > 0 })),
  };
}

// ── Partner: create / list / cancel ─────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v, n) => { const s = String(v ?? '').trim(); return s ? s.slice(0, n) : null; };

function cleanAddress(a) {
  if (!a || typeof a !== 'object') return null;
  const out = {};
  for (const [k, n] of [['flat_no', 20], ['building', 80], ['area', 120], ['landmark', 120], ['city', 60], ['state', 60], ['pincode', 6], ['full', 300]]) {
    const v = clean(a[k], n);
    if (v) out[k] = v;
  }
  if (out.pincode && !/^\d{6}$/.test(out.pincode)) delete out.pincode;
  return Object.keys(out).length ? out : null;
}

// Body: { phone, name?, ref?, address?, notes?, preferred_date?, preferred_time?,
//         expires_in_days?, items: [ {service, plant_count?, quantity?, preferred_date?, preferred_time?, notes?}
//                                  | {product_id, quantity?} | {plan_id} ] }
async function createHandoff(body, partner) {
  const { CartHandoff, Product, ServicePlan, User } = require('../models');
  const phone = normPhone(body.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) throw bad('phone must be a valid 10-digit Indian mobile number (with or without +91).');
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw bad('items must be a non-empty array.');
  if (items.length > MAX_ITEMS) throw bad(`At most ${MAX_ITEMS} items per call.`);
  const ttl = Math.min(60, Math.max(1, parseInt(body.expires_in_days, 10) || DEFAULT_TTL_DAYS));
  const expires_at = new Date(Date.now() + ttl * 86400000);
  const address = cleanAddress(body.address);
  const topDate = DATE_RE.test(String(body.preferred_date || '')) ? body.preferred_date : null;
  const topTime = clean(body.preferred_time, 20);

  // Validate everything first — all or nothing.
  const rows = [];
  const errors = [];
  for (const [i, it] of items.entries()) {
    const at = `items[${i}]`;
    if (!it || typeof it !== 'object') { errors.push(`${at}: must be an object`); continue; }
    const qty = Math.min(50, Math.max(1, parseInt(it.quantity, 10) || 1));
    if (it.service) {
      const slug = String(it.service).trim().toLowerCase();
      const name = serviceName(slug);
      if (!name) { errors.push(`${at}: unknown service "${it.service}" — see GET /api/integrations/catalog`); continue; }
      const pc = it.plant_count !== undefined && it.plant_count !== null && it.plant_count !== '' ? parseInt(it.plant_count, 10) : null;
      if (pc !== null && (!Number.isFinite(pc) || pc < 1 || pc > 5000)) { errors.push(`${at}: plant_count must be 1–5000`); continue; }
      const d = it.preferred_date || topDate;
      if (d && !DATE_RE.test(String(d))) { errors.push(`${at}: preferred_date must be YYYY-MM-DD`); continue; }
      rows.push({ kind: 'service', service_slug: slug, service_label: name, quantity: 1, plant_count: pc, preferred_date: d || null, preferred_time: clean(it.preferred_time, 20) || topTime, notes: clean(it.notes ?? body.notes, 500) });
    } else if (it.product_id) {
      const p = await Product.findByPk(parseInt(it.product_id, 10), { attributes: ['id', 'name', 'is_active'] });
      if (!p || p.is_active === false) { errors.push(`${at}: product_id ${it.product_id} not found or not on sale`); continue; }
      rows.push({ kind: 'product', product_id: p.id, quantity: qty, notes: clean(it.notes, 500) });
    } else if (it.plan_id) {
      const pl = await ServicePlan.findByPk(parseInt(it.plan_id, 10), { attributes: ['id', 'name', 'is_active'] });
      if (!pl || pl.is_active === false) { errors.push(`${at}: plan_id ${it.plan_id} not found or inactive`); continue; }
      rows.push({ kind: 'plan', plan_id: pl.id, service_label: pl.name, quantity: 1, plant_count: it.plant_count ? parseInt(it.plant_count, 10) || null : null, notes: clean(it.notes ?? body.notes, 500) });
    } else {
      errors.push(`${at}: needs one of service, product_id, plan_id`);
    }
  }
  if (errors.length) throw bad('Some items are invalid.', 400, { errors });

  const ref = clean(body.ref, 120);
  const user = await User.findOne({ where: { phone }, attributes: ['id', 'role', 'name'] });
  const customer = user && user.role === 'customer' ? user : null;

  // Same partner + same ref again = the chat was updated: replace what is
  // still pending from the earlier call instead of piling up duplicates.
  let replaced = 0;
  if (ref) {
    const [n] = await CartHandoff.update({ status: 'cancelled' }, { where: { source: partner.name, external_ref: ref, phone, status: 'pending' } });
    replaced = n;
  }
  const created = [];
  for (const r of rows) {
    created.push(await CartHandoff.create({
      ...r, phone, customer_name: clean(body.name, 150), source: partner.name, external_ref: ref,
      address, status: 'pending', user_id: customer ? customer.id : null, expires_at,
    }));
  }

  // Existing customers get a nudge on their phone right away.
  if (customer) {
    const names = created.map((c) => c.service_label || 'item');
    require('./notification.service').notifyUserEverywhere(customer.id, {
      title: 'Added to your cart',
      body: `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3} more` : ''} — open the app to continue.`,
      type: 'info',
      data: { type: 'cart_handoff', handoff_ids: created.map((c) => c.id) },
    }).catch(() => {});
  }

  const labels = await describe(created);
  return {
    items: labels.map((l) => ({ id: l.id, kind: l.kind, name: l.name, quantity: l.quantity, status: l.status, expires_at: l.expires_at })),
    replaced,
    customer_exists: !!customer,
    links: { web: WEB_CART_URL, android: PLAY_STORE_URL, ios: APP_STORE_URL },
    suggested_message: `Your ${labels.map((l) => l.name).join(', ')} ${labels.length > 1 ? 'have' : 'has'} been added to your GharKaMali cart. Download the app (Android: ${PLAY_STORE_URL} · iPhone: ${APP_STORE_URL}) or visit ${WEB_CART_URL}, sign in with this number (${phone}) and continue from your cart.`,
  };
}

async function listForPhone(phoneRaw, partner) {
  const { CartHandoff } = require('../models');
  const phone = normPhone(phoneRaw);
  if (!/^\d{10}$/.test(phone)) throw bad('phone must be 10 digits');
  const rows = await CartHandoff.findAll({ where: { phone, source: partner.name }, order: [['created_at', 'DESC']], limit: 100 });
  return (await describe(rows)).map((l) => ({ id: l.id, kind: l.kind, name: l.name, quantity: l.quantity, status: effectiveStatus(l.row), ref: l.row.external_ref, created_at: l.row.created_at, expires_at: l.expires_at }));
}

async function cancelForPartner(id, partner) {
  const { CartHandoff } = require('../models');
  const row = await CartHandoff.findOne({ where: { id, source: partner.name } });
  if (!row) throw bad('Not found', 404);
  if (row.status !== 'pending' && row.status !== 'claimed') throw bad(`Already ${row.status}`, 409);
  await row.update({ status: 'cancelled' });
  return true;
}

const effectiveStatus = (r) => (['pending', 'claimed'].includes(r.status) && r.expires_at && new Date(r.expires_at) < new Date() ? 'expired' : r.status);

// Attach display data (product name/price/image, plan name) to rows.
async function describe(rows) {
  const { Product, ServicePlan } = require('../models');
  const pids = [...new Set(rows.filter((r) => r.product_id).map((r) => r.product_id))];
  const plids = [...new Set(rows.filter((r) => r.plan_id).map((r) => r.plan_id))];
  const [products, plans] = await Promise.all([
    pids.length ? Product.findAll({ where: { id: pids } }) : [],
    plids.length ? ServicePlan.findAll({ where: { id: plids } }) : [],
  ]);
  const pmap = new Map(products.map((p) => [p.id, p]));
  const plmap = new Map(plans.map((p) => [p.id, p]));
  return rows.map((r) => {
    const p = r.product_id ? pmap.get(r.product_id) : null;
    const pl = r.plan_id ? plmap.get(r.plan_id) : null;
    let images = p ? p.images : null;
    if (typeof images === 'string') { try { images = JSON.parse(images); } catch { images = null; } }
    return {
      id: r.id, kind: r.kind, status: r.status, quantity: r.quantity, expires_at: r.expires_at,
      name: r.kind === 'product' ? (p ? p.name : `Product #${r.product_id}`) : r.kind === 'plan' ? (pl ? pl.name : r.service_label) : r.service_label,
      row: r, product: p, plan: pl, images,
    };
  });
}

// ── Customer side ───────────────────────────────────────────────────────────

async function listMine(user) {
  const { CartHandoff } = require('../models');
  const phone = normPhone(user.phone);
  if (!phone) return [];
  const rows = await CartHandoff.findAll({
    where: { phone, status: { [Op.in]: ['pending', 'claimed'] }, expires_at: { [Op.gt]: new Date() } },
    order: [['created_at', 'ASC']],
  });
  // Link rows created before the customer signed up.
  const unlinked = rows.filter((r) => !r.user_id).map((r) => r.id);
  if (unlinked.length) await CartHandoff.update({ user_id: user.id }, { where: { id: unlinked } });
  return (await describe(rows)).map((l) => {
    const r = l.row;
    const out = {
      id: r.id, kind: r.kind, status: r.status, source: r.source, name: l.name, quantity: r.quantity,
      notes: r.notes, created_at: r.created_at, expires_at: r.expires_at,
    };
    if (r.kind === 'service') {
      Object.assign(out, {
        service_type: r.service_slug, service_label: r.service_label, plant_count: r.plant_count,
        booking: serviceBookingType(r.service_slug),
        preferred_date: r.preferred_date, preferred_time: r.preferred_time, address: r.address,
      });
    } else if (r.kind === 'product') {
      const p = l.product;
      out.product = p ? {
        id: p.id, name: p.name, slug: p.slug, price: Number(p.price), mrp: p.mrp ? Number(p.mrp) : Number(p.price),
        gst_rate: p.gst_rate ?? 0, image: Array.isArray(l.images) ? l.images[0] || null : null,
        in_stock: (p.stock_quantity ?? 1) > 0, is_active: p.is_active !== false,
      } : null;
    } else if (r.kind === 'plan') {
      const pl = l.plan;
      Object.assign(out, {
        plan_id: r.plan_id, plant_count: r.plant_count, address: r.address,
        plan: pl ? { id: pl.id, name: pl.name, price: Number(pl.price), plan_type: pl.plan_type } : null,
      });
    }
    return out;
  });
}

async function setMine(user, id, action, via) {
  const { CartHandoff } = require('../models');
  const row = await CartHandoff.findByPk(id);
  if (!row || normPhone(row.phone) !== normPhone(user.phone)) throw bad('Not found', 404);
  const next = { claim: 'claimed', dismiss: 'dismissed', booked: 'booked' }[action];
  if (!next) throw bad('Unknown action');
  if (['booked', 'cancelled', 'dismissed'].includes(row.status) && row.status !== next) throw bad(`Already ${row.status}`, 409);
  const patch = { status: next, user_id: user.id };
  if (next === 'claimed' && !row.claimed_at) Object.assign(patch, { claimed_at: new Date(), claimed_via: via === 'app' ? 'app' : 'web' });
  await row.update(patch);
  return { id: row.id, status: row.status };
}

async function adminList({ status, phone } = {}) {
  const { CartHandoff } = require('../models');
  const where = {};
  if (status) where.status = status;
  if (phone) where.phone = normPhone(phone);
  const rows = await CartHandoff.findAll({ where, order: [['created_at', 'DESC']], limit: 500 });
  return (await describe(rows)).map((l) => ({ ...l.row.toJSON(), name: l.name, status: effectiveStatus(l.row) }));
}

module.exports = {
  requireApiKey, listKeys, createKey, revokeKey, catalog,
  createHandoff, listForPhone, cancelForPartner, listMine, setMine, adminList,
};
