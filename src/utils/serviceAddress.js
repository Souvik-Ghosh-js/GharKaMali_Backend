// ─────────────────────────────────────────────────────────────────────────────
// Booking address clean-up (25 Dec 2026). The customer app falls back to the
// text "Saved Address" when a saved address has no text parts, and used to
// send that as the booking address, so ops saw "Saved Address" and no house
// details. Here a missing or placeholder address is rebuilt from:
//   1. the address parts sent with the booking (flat, building, area, …)
//   2. the customer's saved address nearest the map pin (within ~300 m)
//   3. the coordinates themselves, so ops can still open the pin on a map.
// ─────────────────────────────────────────────────────────────────────────────
const PLACEHOLDERS = new Set(['', 'saved address', 'current location', 'selected location', 'home']);

const isPlaceholder = (s) => PLACEHOLDERS.has(String(s || '').trim().toLowerCase());

function compose(p = {}) {
  const parts = [p.flat_no, p.building, p.area, p.landmark, p.city, p.state, p.pincode]
    .map((x) => String(x ?? '').trim())
    .filter((x) => x && !isPlaceholder(x));
  // Drop parts already contained in a longer one (the landmark often holds the full address).
  const kept = parts.filter((x, i) => !parts.some((y, j) => j !== i && y.length > x.length && y.includes(x)));
  return [...new Set(kept)].join(', ');
}

function distM(aLat, aLng, bLat, bLng) {
  const R = 6371000, r = (d) => (d * Math.PI) / 180;
  const dLat = r(bLat - aLat), dLng = r(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function resolveServiceAddress(userId, body = {}) {
  const given = String(body.service_address ?? '').trim();
  if (!isPlaceholder(given)) return given;
  const fromParts = compose(body);
  if (fromParts) return fromParts;
  const lat = parseFloat(body.service_latitude), lng = parseFloat(body.service_longitude);
  const hasPin = Number.isFinite(lat) && Number.isFinite(lng);
  if (userId && hasPin) {
    try {
      const { UserAddress } = require('../models');
      const saved = await UserAddress.findAll({ where: { user_id: userId }, limit: 50 });
      let best = null, bestD = Infinity;
      for (const a of saved) {
        const d = distM(lat, lng, parseFloat(a.latitude), parseFloat(a.longitude));
        const text = compose(a);
        if (text && d < bestD) { best = text; bestD = d; }
      }
      if (best && bestD <= 300) return best;
    } catch (_) { /* fall through to the pin */ }
  }
  if (hasPin) return `Pinned location: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  return given;
}

module.exports = { resolveServiceAddress, isPlaceholder, compose };
