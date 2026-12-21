// ─────────────────────────────────────────────────────────────────────────────
// Monthly Customer Sheet sync — the ops team's Google Sheet (one tab per city:
// Delhi, Ggn, Noida, ghaziabad …) is the source of truth for offline monthly
// plans. Every few minutes we read ALL tabs into `manual_plans`, compute each
// active customer's next visit from their Plan Renew Date, optionally write
// that date back into the sheet's "Next Visit Date" column, and alert the
// sales team 2 days and 1 day before each visit.
//
// Visit-schedule rule (Tech Team Change Request §1.3):
//   • only Status = "Active" (exactly — "Active (need break)", "Inactive",
//     "Pending", "On demand only" … are skipped);
//   • rows with a blank Plan Renew Date are skipped;
//   • Plan Renew Date is the first day of a 30-day cycle; visits are spaced
//     floor(30 ÷ visits-per-month) days apart (3 visits → every 10 days);
//   • visits already done are read from the month columns ("December",
//     "January", … holding day numbers like "7,12,") from December 2026 on;
//     the next visit is the first slot more than half an interval after the
//     last visit. When the cycle's visits are all done (or no slot is left)
//     the next visit is the next cycle's first day. A renew date more
//     than 30 days old rolls forward cycle by cycle (flagged renew_overdue).
//
// Connection: the sheet is private, so — like the lead sheet — a small Apps
// Script Web App deployed on it returns every tab (doGet) and writes the
// computed Next Visit Date cells (doPost), guarded by a shared token. A
// link-viewable sheet also works for reading (CSV export, one gid per tab)
// but cannot be written back.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const axios = require('axios');

const SETTING_KEY = 'monthly_sheet_config';
const ALERT_KEY = 'monthly_visit_alerts_sent';
const SYNC_COOLDOWN_MS = 60 * 1000;
const CYCLE_DAYS = 30;
// Month columns are counted from this month on (the request: "from the
// December column onward"); earlier month columns are history only.
const COUNT_FROM = '2026-12';

let lastSync = { at: 0, ok: null, error: null, plans: 0, added: 0, updated: 0, written: 0, tabs: [] };
let running = null;

// ── Dates (IST calendar days as 'YYYY-MM-DD' strings) ───────────────────────

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const toUTC = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const addDays = (s, n) => new Date(toUTC(s) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const validYMD = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthIndex = (word) => {
  const w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (w.length < 3) return 0;
  const i = MONTHS.indexOf(w.slice(0, 3));
  return i >= 0 ? i + 1 : 0;
};

// Year for a date written without one ("1-Nov", "17,October"): the most
// recent such date that is not more than ~2 months in the future.
function inferYear(m, d, today = todayIST()) {
  const ty = +today.slice(0, 4);
  for (const y of [ty + 1, ty, ty - 1]) {
    if (!validYMD(y, m, d)) continue;
    if (daysBetween(today, ymd(y, m, d)) <= 62) return y;
  }
  return ty;
}

// The sheet's dates are typed by hand: "6-12-2026", "13/12/2026", "1-Nov",
// "17,October", "10-Dec", "4th oct", "1O OCT" (letter O), "23-0ct" (zero),
// "-". Day-first throughout (Indian convention). Returns 'YYYY-MM-DD' or null.
function parseSheetDate(raw, today = todayIST()) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s || /^[-–—.\s]*$/.test(s)) return null;
  s = s.replace(/(\d)o/g, '$10').replace(/o(\d)/g, '0$1')       // 1O → 10
    .replace(/\b0ct\b|(\d|\b)0ct/g, (m) => m.replace('0ct', 'oct')) // 0ct → oct
    .replace(/(\d+)(st|nd|rd|th)\b/g, '$1');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);              // ISO
  if (m) return validYMD(+m[1], +m[2], +m[3]) ? ymd(+m[1], +m[2], +m[3]) : null;
  m = s.match(/^(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{2,4})$/); // 6-12-2026
  if (m) {
    let [d, mo, y] = [+m[1], +m[2], +m[3]];
    if (y < 100) y += 2000;
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    return validYMD(y, mo, d) ? ymd(y, mo, d) : null;
  }
  m = s.match(/^(\d{1,2})\s*[-/,.\s]\s*([a-z]{3,})\.?(?:\s*[-/,\s]\s*(\d{2,4}))?$/); // 1-Nov, 17,October
  if (m) {
    const mo = monthIndex(m[2]);
    if (!mo) return null;
    let y = m[3] ? +m[3] : inferYear(mo, +m[1], today);
    if (y < 100) y += 2000;
    return validYMD(y, mo, +m[1]) ? ymd(y, mo, +m[1]) : null;
  }
  m = s.match(/^([a-z]{3,})\.?\s*[-/,\s]\s*(\d{1,2})(?:\s*[-/,\s]\s*(\d{4}))?$/); // Nov 1
  if (m) {
    const mo = monthIndex(m[1]);
    if (!mo) return null;
    const y = m[3] ? +m[3] : inferYear(mo, +m[2], today);
    return validYMD(y, mo, +m[2]) ? ymd(y, mo, +m[2]) : null;
  }
  return null;
}

// "December", "Dec", "January 2027" → { y, m } (year inferred when missing).
function parseMonthHeader(h, today = todayIST()) {
  const s = String(h || '').trim().toLowerCase();
  const m = s.match(/^([a-z]{3,9})\.?(?:\s*[-' ]?\s*(\d{2,4}))?$/);
  if (!m) return null;
  const mo = monthIndex(m[1]);
  if (!mo || !MONTHS.some((x) => m[1].startsWith(x))) return null;
  // Guard against words that merely start like a month ("market", "mayur").
  const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'][mo - 1];
  if (!full.startsWith(m[1]) && m[1] !== full.slice(0, 3) && m[1] !== 'sept') return null;
  let y = m[2] ? +m[2] : null;
  if (y !== null && y < 100) y += 2000;
  if (y === null) y = inferYear(mo, 1, today);
  return { y, m: mo };
}

// A month cell lists the days visited: "7,12," / "5,12,20" / "11(no renew)" /
// "12," — or full dates. Text in brackets is a note, not a day.
function parseMonthCell(raw, y, m) {
  const s = String(raw || '').replace(/\([^)]*\)/g, ' ').trim();
  if (!s) return [];
  const out = new Set();
  for (const tok of s.split(/[,;&+\s]+|\band\b/i)) {
    const t = tok.trim();
    if (!t) continue;
    if (/^\d{1,2}$/.test(t)) {
      if (validYMD(y, m, +t)) out.add(ymd(y, m, +t));
    } else {
      const d = parseSheetDate(t);
      if (d) out.add(d);
    }
  }
  return [...out].sort();
}

const normStatus = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const isActiveStatus = (s) => normStatus(s) === 'active';
const firstInt = (s) => { const m = String(s || '').match(/\d+/); return m ? +m[0] : null; };
const parseMoney = (s) => { const n = Number(String(s || '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
const normPhone = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
// Key-order-independent JSON (MySQL returns JSON columns with keys reordered).
const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.keys(x).sort().reduce((o, k) => { o[k] = x[k]; return o; }, {}) : x));
const fmtSheet = (s) => { const [y, m, d] = s.split('-').map(Number); return `${d}-${m}-${y}`; };

// ── The schedule (pure; unit-tested) ────────────────────────────────────────
// visitDates: every known visit date (sheet month columns + panel-recorded),
// already limited to COUNT_FROM onwards.
function computeSchedule({ status, visitsPerMonth, renewOn, visitDates = [] }, today = todayIST()) {
  if (!isActiveStatus(status)) return { eligible: false, reason: 'not_active' };
  if (!renewOn) return { eligible: false, reason: 'no_renew_date' };
  const visits = Number(visitsPerMonth) || 0;
  if (visits < 1) return { eligible: false, reason: 'no_visit_count' };
  const interval = Math.max(1, Math.floor(CYCLE_DAYS / visits));
  let cycleStart = renewOn;
  let rolled = 0;
  while (daysBetween(cycleStart, today) >= CYCLE_DAYS) { cycleStart = addDays(cycleStart, CYCLE_DAYS); rolled++; }
  const cycleEnd = addDays(cycleStart, CYCLE_DAYS); // = next renewal
  const slots = Array.from({ length: visits }, (_, i) => addDays(cycleStart, i * interval));
  const unique = [...new Set(visitDates)].filter((d) => d <= today).sort();
  const done = unique.filter((d) => d >= cycleStart && d < cycleEnd).length;
  // A slot counts as covered when the last visit was at most half an interval
  // before it (gardeners rarely land on the exact day): renewed 2 Dec, every
  // 7 days → slots 2/9/16/23; visited 9 and 16 → next is 23, not 16.
  const last = unique.length ? unique[unique.length - 1] : null;
  let next = cycleEnd;
  if (done < visits) {
    const open = slots.find((s) => !last || daysBetween(last, s) > interval / 2);
    if (open) next = open;
  }
  return {
    eligible: true,
    interval_days: interval,
    visits,
    cycle_start: cycleStart,
    cycle_end: cycleEnd,
    slots,
    done: Math.min(done, visits),
    next,
    overdue: next < today,
    renew_overdue: rolled > 0,
  };
}

// ── Config ───────────────────────────────────────────────────────────────────

async function getConfig() {
  try {
    const { SystemSetting } = require('../models');
    const row = await SystemSetting.findOne({ where: { key: SETTING_KEY } });
    if (row && row.value) return JSON.parse(row.value) || null;
  } catch (e) { console.error('[monthly-sheet] config read failed:', e.message); }
  return null;
}

function bad(msg, status = 400) { const e = new Error(msg); e.httpStatus = status; return e; }

async function saveConfig(body = {}) {
  let value;
  if (body.webapp_url) {
    const url = String(body.webapp_url).trim();
    if (!/^https:\/\/script\.google(?:usercontent)?\.com\//.test(url)) throw bad('That does not look like an Apps Script Web App URL (it starts with https://script.google.com/macros/…/exec).');
    const token = String(body.token || '').trim();
    if (token.length < 8) throw bad('Paste the same access token you put inside the Apps Script (min 8 characters).');
    value = { webapp_url: url, token, write_back: body.write_back !== false };
  } else if (body.sheet_url) {
    const s = String(body.sheet_url).trim();
    const id = (s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/) || [])[1];
    if (!id) throw bad('That does not look like a Google Sheets link.');
    const gids = String(body.gids || '').split(/[\s,]+/).filter((g) => /^\d+$/.test(g));
    const own = s.match(/[#&?]gid=(\d+)/);
    if (own && !gids.includes(own[1])) gids.unshift(own[1]);
    value = { sheet_id: id, gids: gids.length ? gids : ['0'], sheet_url: s, write_back: false };
  } else if (body.write_back !== undefined) {
    const prev = await getConfig();
    if (!prev) throw bad('Connect the sheet first.');
    value = { ...prev, write_back: !!body.write_back && !!prev.webapp_url };
  } else {
    throw bad('Send webapp_url + token, or sheet_url.');
  }
  const { SystemSetting } = require('../models');
  const [row, created] = await SystemSetting.findOrCreate({ where: { key: SETTING_KEY }, defaults: { value: JSON.stringify(value) } });
  if (!created) await row.update({ value: JSON.stringify(value) });
  lastSync = { ...lastSync, at: 0 };
  return publicConfig(value);
}

const publicConfig = (c) => (c ? {
  connected: true,
  mode: c.webapp_url ? 'webapp' : 'link',
  webapp_url: c.webapp_url || null,
  sheet_url: c.sheet_url || null,
  gids: c.gids || null,
  write_back: !!c.write_back,
} : { connected: false });

// ── Reading / writing the sheet ─────────────────────────────────────────────

async function fetchTabs(config) {
  if (config.webapp_url) {
    const sep = config.webapp_url.includes('?') ? '&' : '?';
    let res;
    try {
      res = await axios.get(`${config.webapp_url}${sep}token=${encodeURIComponent(config.token)}&all=1`, { responseType: 'text', maxRedirects: 5, timeout: 30000 });
    } catch (err) {
      throw bad(`Could not reach the Apps Script (${(err.response && err.response.status) || err.code || err.message}).`, 502);
    }
    const text = String(res.data || '').trim();
    if (/unauthorized/i.test(text) && text.length < 100) throw bad('The Apps Script rejected our token — the TOKEN in the script must match the one saved here.', 409);
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* below */ }
    if (parsed && Array.isArray(parsed.sheets)) {
      return parsed.sheets.map((t) => ({ name: String(t.name || ''), gid: String(t.gid || ''), values: (t.values || []).map((r) => (r || []).map((c) => String(c ?? ''))) }));
    }
    if (parsed && Array.isArray(parsed.values)) {
      throw bad('The Apps Script only returns one tab. Replace it with the monthly-sheet script shown in Monthly Plans → Sheet settings and deploy a new version.', 409);
    }
    throw bad("The Apps Script didn't return sheet data. Deploy it with 'Execute as: Me' and 'Who has access: Anyone'.", 409);
  }
  const { parseCsv } = require('./leads.service');
  const tabs = [];
  for (const gid of config.gids || ['0']) {
    let res;
    try {
      res = await axios.get(`https://docs.google.com/spreadsheets/d/${config.sheet_id}/export?format=csv&gid=${gid}`, { responseType: 'text', maxRedirects: 5, timeout: 20000 });
    } catch (err) {
      const st = err.response && err.response.status;
      throw bad(st === 401 || st === 403 ? 'The sheet is private — use the Apps Script connection instead.' : `Could not read tab gid=${gid} (${st || err.code}).`, 409);
    }
    const body = String(res.data || '');
    if (/<html/i.test(body.slice(0, 200))) throw bad('Google returned a sign-in page — the sheet is private. Use the Apps Script connection.', 409);
    tabs.push({ name: `gid ${gid}`, gid: String(gid), values: parseCsv(body) });
  }
  return tabs;
}

async function writeBack(config, updates) {
  if (!updates.length) return 0;
  try {
    const res = await axios.post(config.webapp_url, JSON.stringify({ token: config.token, updates }), {
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, responseType: 'text', maxRedirects: 5, timeout: 30000,
    });
    const parsed = JSON.parse(String(res.data || '{}'));
    return Number(parsed.written) || 0;
  } catch (e) {
    console.error('[monthly-sheet] write-back failed:', e.message);
    return 0;
  }
}

// ── Tab parsing ─────────────────────────────────────────────────────────────

const COLS = [
  ['name', /^(customer ?name|name|customer|client)$/i],
  ['status', /^status$/i],
  ['visits', /no\.? ?of ?visits?|^visits?$|visits? ?\/ ?month/i],
  ['payment_received', /payment ?rec/i],
  ['price', /payment ?plan|^price|amount|plan ?price/i],
  ['plan_start', /plan ?start|start ?date/i],
  ['renew', /renew/i],
  ['next', /next ?visit/i],
  ['phone', /contact|phone|mobile|whats ?app/i],
  ['address', /location|address/i],
  ['gardener', /gardener/i],
  ['compost_status', /compost ?status/i],
  ['compost', /^compost/i],
  ['plants', /^plants?/i],
];

const CITY_NAMES = { ggn: 'Gurgaon', gurgaon: 'Gurgaon', gurugram: 'Gurgaon', delhi: 'Delhi', noida: 'Noida', ghaziabad: 'Ghaziabad', gzb: 'Ghaziabad', faridabad: 'Faridabad' };
const cityOf = (tab) => {
  const k = String(tab || '').trim().toLowerCase();
  return CITY_NAMES[k] || (k ? k.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : null);
};

function parseTab(tab, today = todayIST()) {
  const values = tab.values || [];
  // Header row = first row (within the first 5) that has a customer-name cell.
  const hIdx = values.slice(0, 5).findIndex((r) => r.some((c) => /^(customer ?name|name)$/i.test(String(c).trim())));
  if (hIdx < 0) return { rows: [], skipped: true };
  const headers = values[hIdx].map((h) => String(h || '').trim());
  const col = {};
  const used = new Set();
  for (const [field, re] of COLS) {
    const i = headers.findIndex((h, j) => !used.has(j) && re.test(h));
    if (i >= 0) { col[field] = i; used.add(i); }
  }
  const months = [];
  headers.forEach((h, i) => {
    if (used.has(i)) return;
    const mh = parseMonthHeader(h, today);
    if (mh) months.push({ i, ...mh, key: `${mh.y}-${pad(mh.m)}`, header: h });
  });
  const rows = [];
  values.slice(hIdx + 1).forEach((cells, k) => {
    const get = (f) => (col[f] !== undefined ? String(cells[col[f]] ?? '').trim() : '');
    const name = get('name');
    if (!name) return;
    const visitDates = [];
    const monthRaw = {};
    for (const mo of months) {
      const raw = String(cells[mo.i] ?? '').trim();
      if (raw) monthRaw[mo.header] = raw;
      if (mo.key >= COUNT_FROM) visitDates.push(...parseMonthCell(raw, mo.y, mo.m));
    }
    rows.push({
      sheet_row: hIdx + 2 + k, // 1-based sheet row
      name,
      status: get('status'),
      visits_raw: get('visits'),
      visits: firstInt(get('visits')),
      price: parseMoney(get('price')),
      plan_start: parseSheetDate(get('plan_start'), today),
      renew_raw: get('renew'),
      renew: parseSheetDate(get('renew'), today),
      next_raw: get('next'),
      phone: normPhone(get('phone')),
      address: get('address'),
      payment_received: get('payment_received'),
      gardener: get('gardener').replace(/^[-–—]$/, ''),
      compost: get('compost').replace(/^[-–—]$/, ''),
      compost_status: get('compost_status').replace(/^[-–—]$/, ''),
      plants: get('plants').replace(/^[-–—]$/, ''),
      visitDates: [...new Set(visitDates)].sort(),
      monthRaw,
    });
  });
  return { rows, col, nameCol: col.name, nextCol: col.next, headerRow: hIdx + 1 };
}

// ── Sync ─────────────────────────────────────────────────────────────────────

async function sync({ force = false } = {}) {
  if (running) return running;
  if (!force && Date.now() - lastSync.at < SYNC_COOLDOWN_MS) return lastSync;
  running = doSync().finally(() => { running = null; });
  return running;
}

async function doSync() {
  const config = await getConfig();
  if (!config) { lastSync = { at: Date.now(), ok: null, error: null, plans: 0, added: 0, updated: 0, written: 0, tabs: [], not_connected: true }; return lastSync; }
  const today = todayIST();
  try {
    const { ManualPlan, ManualPlanVisit } = require('../models');
    const tabs = await fetchTabs(config);
    const all = await ManualPlan.findAll({ include: [{ model: ManualPlanVisit, as: 'visits' }] });
    const byKey = new Map(all.filter((p) => p.sheet_key).map((p) => [p.sheet_key, p]));
    const unclaimedByPhone = new Map();
    for (const p of all) {
      const ph = normPhone(p.phone);
      if (!p.sheet_key && ph && !unclaimedByPhone.has(ph)) unclaimedByPhone.set(ph, p);
    }
    const seen = new Set();
    const updates = [];
    const tabSummary = [];
    let added = 0, updated = 0, count = 0;

    for (const tab of tabs) {
      const parsed = parseTab(tab, today);
      if (parsed.skipped) continue;
      tabSummary.push({ name: tab.name, gid: tab.gid, rows: parsed.rows.length });
      const city = cityOf(tab.name);
      const keyCount = new Map();
      for (const r of parsed.rows) {
        const base = `${tab.gid}:${r.phone || 'n:' + crypto.createHash('sha1').update(r.name.toLowerCase()).digest('hex').slice(0, 10)}`;
        const n = (keyCount.get(base) || 0) + 1;
        keyCount.set(base, n);
        const key = n > 1 ? `${base}:${n}` : base;
        seen.add(key);

        let plan = byKey.get(key) || null;
        if (!plan && r.phone && unclaimedByPhone.has(r.phone)) {
          plan = unclaimedByPhone.get(r.phone); // adopt the ex-Excel record + its history
          unclaimedByPhone.delete(r.phone);
        }
        const panelVisits = (plan?.visits || []).filter((v) => !v.from_sheet).map((v) => String(v.visited_on).slice(0, 10)).filter((d) => d.slice(0, 7) >= COUNT_FROM);
        const schedule = computeSchedule({ status: r.status, visitsPerMonth: r.visits, renewOn: r.renew, visitDates: [...r.visitDates, ...panelVisits] }, today);
        const fields = {
          customer_name: r.name.slice(0, 150),
          phone: r.phone || null,
          address: r.address.slice(0, 500) || null,
          city,
          plan_label: null,
          visits_per_month: r.visits,
          price: r.price,
          payment_note: r.payment_received.slice(0, 200) || null,
          payment_received: r.payment_received.slice(0, 200) || null,
          gardener_name: r.gardener.slice(0, 100) || null,
          compost: r.compost.slice(0, 200) || null,
          compost_note: r.compost_status.slice(0, 200) || null,
          plants: r.plants.slice(0, 120) || null,
          plan_start: r.plan_start,
          renew_on: r.renew,
          next_visit_on: schedule.eligible ? schedule.next : parseSheetDate(r.next_raw, today),
          next_visit_note: schedule.eligible ? null : (r.next_raw.slice(0, 150) || null),
          status: isActiveStatus(r.status) ? 'active' : 'inactive',
          sheet_status: r.status.slice(0, 60) || null,
          sheet_key: key,
          sheet_tab: tab.name.slice(0, 60),
          sheet_row: r.sheet_row,
          in_sheet: true,
          schedule: { ...schedule, month_cells: r.monthRaw, renew_raw: r.renew_raw || null, visits_raw: r.visits_raw || null },
        };
        if (plan) {
          const changed = Object.keys(fields).some((k) => {
            const a = plan.get(k) ?? null, b = fields[k] ?? null;
            if (k === 'price') return (a === null ? null : Number(a)) !== (b === null ? null : Number(b));
            if (k === 'in_sheet') return !!a !== !!b;
            return stable(typeof a === 'string' && k === 'schedule' ? JSON.parse(a) : a) !== stable(b);
          });
          if (changed) { await plan.update({ ...fields, sheet_synced_at: new Date() }); updated++; }
        } else {
          plan = await ManualPlan.create({ ...fields, sheet_synced_at: new Date() });
          plan.visits = [];
          added++;
        }
        count++;

        // Mirror the sheet's month-column visits (panel-recorded ones stay).
        const have = new Map((plan.visits || []).filter((v) => v.from_sheet).map((v) => [String(v.visited_on).slice(0, 10), v]));
        const want = new Set(r.visitDates);
        for (const [d, v] of have) if (!want.has(d)) await v.destroy();
        for (const d of want) if (!have.has(d)) await ManualPlanVisit.create({ plan_id: plan.id, visited_on: d, note: 'From sheet', from_sheet: true });

        if (config.write_back && config.webapp_url && schedule.eligible && parsed.nextCol !== undefined) {
          const value = fmtSheet(schedule.next);
          if (r.next_raw !== value) {
            updates.push({ gid: tab.gid, row: r.sheet_row, col: parsed.nextCol + 1, nameCol: parsed.nameCol + 1, name: r.name, value });
          }
        }
      }
    }

    // Rows that left the sheet stay (history) but are flagged.
    for (const p of all) {
      if (p.sheet_key && !seen.has(p.sheet_key) && p.in_sheet !== false) await p.update({ in_sheet: false });
    }
    const written = config.write_back ? await writeBack(config, updates) : 0;
    lastSync = { at: Date.now(), ok: true, error: null, plans: count, added, updated, written, pending_writes: updates.length, tabs: tabSummary };
  } catch (err) {
    lastSync = { at: Date.now(), ok: false, error: err.message, plans: 0, added: 0, updated: 0, written: 0, tabs: [] };
    console.error('[monthly-sheet] sync failed:', err.message);
  }
  return lastSync;
}

const status = () => ({ ...lastSync, at: lastSync.at ? new Date(lastSync.at).toISOString() : null });

// ── Sales-team alerts: 2 days and 1 day before each visit ───────────────────
// One digest per lead time per day (not one ping per customer), to every
// active Sales panel user — or the admins when no sales account exists.
async function sendVisitAlerts() {
  await sync({ force: true });
  const { ManualPlan, User, SystemSetting } = require('../models');
  const notificationService = require('./notification.service');
  const today = todayIST();
  let sentLog = {};
  const row = await SystemSetting.findOne({ where: { key: ALERT_KEY } });
  try { sentLog = row && row.value ? JSON.parse(row.value) : {}; } catch { sentLog = {}; }
  if (sentLog[today]) return { skipped: 'already_sent', ...sentLog[today] };

  const plans = await ManualPlan.findAll({ where: { status: 'active', in_sheet: true } });
  const due = (n) => plans.filter((p) => p.schedule && p.schedule.eligible && p.next_visit_on && String(p.next_visit_on).slice(0, 10) === addDays(today, n));
  const sales = await User.findAll({ where: { role: 'sales', is_active: true }, attributes: ['id'] });
  const result = {};
  for (const [n, label] of [[2, 'in 2 days'], [1, 'tomorrow']]) {
    const list = due(n);
    result[`d${n}`] = list.length;
    if (!list.length) continue;
    const when = addDays(today, n);
    const names = list.map((p) => `${p.customer_name}${p.city ? ` (${p.city})` : ''}${p.gardener_name ? ` – ${p.gardener_name}` : ''}`);
    const payload = {
      title: `${list.length} monthly visit${list.length > 1 ? 's' : ''} ${label} · ${fmtSheet(when)}`,
      body: names.slice(0, 12).join(', ') + (names.length > 12 ? ` +${names.length - 12} more` : ''),
      type: 'info',
      data: { type: 'monthly_visit_alert', date: when, days_before: n, plan_ids: list.map((p) => p.id), link: '/monthly-plans' },
    };
    if (sales.length) {
      for (const u of sales) await notificationService.notifyUserEverywhere(u.id, payload).catch((e) => console.error('[monthly-sheet] alert failed:', e.message));
    } else {
      await notificationService.notifyAdmins(payload);
    }
  }
  sentLog = Object.fromEntries(Object.entries(sentLog).filter(([d]) => daysBetween(d, today) < 14));
  sentLog[today] = { ...result, recipients: sales.length || 'admins' };
  if (row) await row.update({ value: JSON.stringify(sentLog) });
  else await SystemSetting.create({ key: ALERT_KEY, value: JSON.stringify(sentLog) });
  return sentLog[today];
}

module.exports = {
  sync, status, getConfig, saveConfig, publicConfig, sendVisitAlerts,
  _internal: { parseSheetDate, parseMonthHeader, parseMonthCell, computeSchedule, parseTab, isActiveStatus, fmtSheet, addDays },
};
