/**
 * Offline plant scanner: identifies the plant AND checks its health from one
 * photo (a leaf or the whole plant). Everything runs on this server with
 * onnxruntime-node; no external API, no per-scan cost.
 *
 *  - plant_encoder.onnx  BioCLIP ViT-B/16 (MIT), int8. One pass gives an
 *                        embedding used for both jobs below.
 *  - plant_species.*     251 plants common in India (text + photo examples).
 *  - plant_health_head.json  symptom group (healthy, leaf spot, blight, ...)
 *                        trained on PlantDoc field photos.
 *  - leaf_disease.onnx   (plantDisease.service) specific disease names for the
 *                        14 crops it knows, used when the plant is one of them.
 *
 * Build/retrain: ml/export_bioclip.py, ml/build_prototypes.py, ml/train_health_head.py
 */
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { GROUPS } = require('../ml/diseaseInfo');
const CARE = require('../ml/plantCare');

const MODEL_DIR = path.join(__dirname, '..', 'ml', 'models');

// Decision thresholds, tuned on held-out photos (see plant_meta.json "eval").
const T_PLANT = 0.70;          // plant prob below this: "not sure which plant" + 3 suggestions (94% of photos pass; 88% of those correct)
const T_CROP = 0.80;           // plant prob needed to use the crop-specific leaf model
const T_HEALTH = 0.50;         // symptom-group prob needed for an answer
const MIN_PLANT_SIM = 0.40;    // best plant similarity below this = not a plant (catches ~82% of non-plants, rejects ~1% of plants)

let state = null;

function readMatrix(file, dim) {
  const buf = fs.readFileSync(path.join(MODEL_DIR, file));
  const all = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const rows = [];
  for (let i = 0; i < all.length; i += dim) rows.push(all.subarray(i, i + dim));
  return rows;
}

async function load() {
  if (state) return state;
  const ort = require('onnxruntime-node');
  const meta = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'plant_meta.json'), 'utf8'));
  const species = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'plant_species.json'), 'utf8'));
  const head = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'plant_health_head.json'), 'utf8'));
  // Arena off: ~half the memory at the same speed (pm2 restarts the app at 500 MB).
  const session = await ort.InferenceSession.create(path.join(MODEL_DIR, 'plant_encoder.onnx'),
    { intraOpNumThreads: 2, enableCpuMemArena: false, enableMemPattern: false });
  state = {
    ort, session, meta, species, head,
    S: readMatrix('plant_species.bin', meta.dim),
  };
  return state;
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function softmax(xs) {
  const m = Math.max(...xs);
  const e = xs.map((x) => Math.exp(x - m));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

// Resize shortest side to 224 (bicubic) + centre-crop 224 in one raw pass (an
// intermediate JPEG re-encode shifts the embedding noticeably), then normalise.
// NCHW float32. Matches ml/prep.py.
async function preprocess(imagePath, { size, mean, std }) {
  const { data } = await sharp(imagePath)
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize(size, size, { fit: 'cover', position: 'centre', kernel: 'cubic', fastShrinkOnLoad: false })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = size * size;
  const out = new Float32Array(3 * plane);
  for (let p = 0; p < plane; p++) {
    for (let c = 0; c < 3; c++) out[c * plane + p] = (data[p * 3 + c] / 255 - mean[c]) / std[c];
  }
  return out;
}

async function embed(imagePath) {
  const s = await load();
  const x = new s.ort.Tensor('float32', await preprocess(imagePath, s.meta), [1, 3, s.meta.size, s.meta.size]);
  const { embedding } = await s.session.run({ pixels: x });
  return Float32Array.from(embedding.data);
}

function groupAdvice(key) {
  const g = GROUPS[key];
  return { group: key, title: g.title, type: g.type, description: g.description, treatment: g.treatment, prevention: g.prevention };
}

/**
 * @param {string} imagePath
 * @param {{ crop?: string }} opts optional crop the customer picked (leaf-model key)
 */
async function scan(imagePath, { crop } = {}) {
  const s = await load();
  const e = await embed(imagePath);
  const base = { engine: 'offline', model_version: s.meta.version };

  // 1. Which plant?
  const sims = s.S.map((row) => dot(row, e));
  const probs = softmax(sims.map((v) => v * s.meta.logit_scale));
  const order = probs.map((p, i) => i).sort((a, b) => probs[b] - probs[a]);
  if (sims[order[0]] < MIN_PLANT_SIM) {
    return { ...base, status: 'not_a_leaf', is_healthy: false, confidence: 0,
      message: 'This does not look like a plant. Take a clear, well-lit photo of the leaf or the whole plant.' };
  }

  const toPlant = (i) => {
    const p = s.species[i];
    return { common_name: p.common_name, local_name: p.local_name, scientific_name: p.scientific_name, category: p.category, confidence: Math.round(probs[i] * 100) };
  };
  const top = order[0];
  const plantSure = probs[top] >= T_PLANT;
  const plant = plantSure ? toPlant(top) : null;
  const plantSuggestions = order.slice(0, 3).map(toPlant);
  const info = s.species[top];
  const cropInfo = plant ? { key: info.crop || info.scientific_name, name: plant.common_name, local: plant.local_name || plant.scientific_name } : null;
  const care = plant ? CARE[plant.category] || null : null;
  const plantPart = { plant, plant_suggestions: plantSure ? [] : plantSuggestions, crop: cropInfo, care };

  // 2. Health. For the 14 crops the leaf model knows, it names the exact disease.
  const leafCrop = crop && crop !== 'other' ? crop : (plantSure && probs[top] >= T_CROP ? info.crop : null);
  if (leafCrop) {
    try {
      const r = await require('./plantDisease.service').diagnose(imagePath, { crop: leafCrop });
      if (r.status === 'diagnosed' || r.status === 'symptom') {
        return { ...base, ...r, ...plantPart, crop: cropInfo || r.crop, leaf_model: r.model_version };
      }
    } catch (err) {
      console.error('[plant scan] leaf model failed:', err.message);
    }
  }

  const gp = softmax(s.head.W.map((w, k) => dot(w, e) + s.head.b[k]));
  const ranked = gp.map((p, k) => k).sort((a, b) => gp[b] - gp[a]);
  const g = s.head.groups[ranked[0]];
  const conf = Math.round(gp[ranked[0]] * 100);
  const symptomTop = ranked.slice(0, 3).map((k) => ({
    label: s.head.groups[k], crop: plant?.common_name || 'Plant', disease: GROUPS[s.head.groups[k]].title, confidence: Math.round(gp[k] * 100),
  }));

  if (gp[ranked[0]] < T_HEALTH) {
    return { ...base, ...plantPart, status: 'uncertain', is_healthy: false, disease: null, title: 'Not sure',
      message: 'We could not judge this plant\'s health confidently. Try a sharper photo of the affected leaves in daylight, or book a Plant Doctor visit.',
      confidence: conf, top: symptomTop };
  }

  const healthy = g === 'healthy';
  return {
    ...base,
    ...plantPart,
    status: 'symptom',
    is_healthy: healthy,
    disease: healthy ? null : GROUPS[g].title,
    ...groupAdvice(g),
    symptoms: GROUPS[g].description,
    confidence: conf,
    top: symptomTop,
  };
}

module.exports = { scan, load, embed, _preprocess: preprocess };
