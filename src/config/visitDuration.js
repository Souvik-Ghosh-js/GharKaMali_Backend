// ─── VISIT DURATION BY PLANT COUNT (Tech Team Change Request §2.2) ───────────
// Service time per visit, maximum 4 hours. The dispatch job window and the
// gardener-app timer use the UPPER end of the range (so the gardener's day is
// planned with enough room); customers are shown the whole range.
//
//   10 → 20–40 min · 15 → 30–50 · 20 → 40–50 · 30 → 50–60 · 40/50 → 60–90
//   70–100 → 90–120 · 200 → 180 · 300 → 240 (4 h, the maximum)
//
// Counts between the listed sizes take the next size up (e.g. 12 plants →
// the 15-plant range, 60 plants → 70–100). Above 300 the visit is still capped
// at 4 hours — larger gardens need a custom quote / more than one visit.
const MAX_VISIT_MINUTES = 240;

const TABLE = [
  { upTo: 10, min: 20, max: 40 },
  { upTo: 15, min: 30, max: 50 },
  { upTo: 20, min: 40, max: 50 },
  { upTo: 30, min: 50, max: 60 },
  { upTo: 50, min: 60, max: 90 },
  { upTo: 100, min: 90, max: 120 },
  { upTo: 200, min: 180, max: 180 },
  { upTo: 300, min: 240, max: 240 },
];

function visitRange(plants) {
  const n = Math.max(1, parseInt(plants, 10) || 1);
  const row = TABLE.find((r) => n <= r.upTo) || { upTo: Infinity, min: MAX_VISIT_MINUTES, max: MAX_VISIT_MINUTES };
  return { min: row.min, max: row.max, over_max: n > 300 };
}

const visitMinutesFor = (plants) => Math.min(MAX_VISIT_MINUTES, visitRange(plants).max);

module.exports = { MAX_VISIT_MINUTES, VISIT_DURATION_TABLE: TABLE, visitRange, visitMinutesFor };
