# Plant scanner (plant ID + health)

`POST /api/plants/diagnose` and `POST /api/plants/identify` run `src/services/plantScan.service.js`. Everything runs offline on the server: no external API and no per-scan cost. A photo can show a single leaf or the whole plant.

The scanner works in five steps:

1. **Encode the photo.** BioCLIP ViT-B/16 (`imageomics/bioclip`, MIT licence) produces an embedding for the photo. The model is `plant_encoder.onnx`, int8-quantised (89 MB). One pass takes about 0.1–0.3 s on CPU, and the model uses about 140 MB of RAM with the onnxruntime arena turned off.
2. **Identify the plant.** The embedding is compared with 251 plants common in India, listed in `ml/plants.json`. Each plant is represented by its BioCLIP text embedding. For 52 of the plants, that text embedding is blended with the average embedding of real photos.
3. **Check its health.** A logistic-regression head (`plant_health_head.json`) on the same embedding predicts the symptom group: healthy, leaf spot, blight, powdery mildew, rust, leaf mould, viral or pests. It was trained on PlantDoc field photos.
4. **Name the exact disease for known crops.** When the plant is confidently one of the 14 crops the leaf model knows, `leaf_disease.onnx` (below) names the specific disease.
5. **Add care tips.** Care advice for the plant's category comes from `src/ml/plantCare.js`.

Accuracy was measured through the production preprocessing and is recorded in `plant_meta.json` under `eval`:

- Plant ID, first guess: 88.5% on held-out houseplant and Indian plant photos (39 species), and 79% on PlantDoc crops.
- Plant ID, correct plant in the top 3: about 97%.
- Symptom group: 86% correct on PlantDoc test photos.
- Healthy vs problem: 95% correct.

The decision thresholds are at the top of `plantScan.service.js`.

## Rebuild

CPU is enough; the whole rebuild takes about 30 minutes.

```bash
pip install torch open_clip_torch onnx onnxruntime huggingface_hub scikit-learn pillow
python export_bioclip.py  <work_dir> ../src/ml/models   # encoder + text embeddings for plants.json
python build_prototypes.py <work_dir> ../src/ml/models  # blend in photo examples (datasets listed in the script)
python train_health_head.py <work_dir> ../src/ml/models # health head (PlantDoc)
```

Run `train_health_head.py` before `build_prototypes.py` only if `plant_species.bin` holds text-only embeddings. `build_prototypes.py` keeps the text-only copy in `<work_dir>/species_text.npy`.

Every photo dataset used allows commercial use:

- PlantDoc (CC BY 4.0)
- kakasher/house-plant-species (CC BY 3.0)
- poojan-s/medicinal-leaf-classification-dataset (MIT)
- avaishnav/Indian-plant-leaves-species (Apache 2.0)

To add a plant, add it to `plants.json` and re-run all three scripts. Adding labelled photos (for example, gardener-confirmed customer scans) as another folder in `build_prototypes.py` is the best way to improve accuracy.

# Leaf disease model

`src/ml/models/leaf_disease.onnx` (EfficientNet-B0, ~16 MB) runs on the server with `onnxruntime-node`. A scan takes about 50–100 ms on CPU.

## What it knows

- 38 classes from PlantVillage, covering 14 crops: tomato, potato, capsicum, corn, apple, grape, citrus, cherry, peach, squash, strawberry, blueberry, raspberry and soybean, each healthy or with a specific disease.
- A `not_plant` class, trained on Imagenette, so non-leaf photos are rejected.
- For any other plant (rose, hibiscus, money plant and so on), the user picks **Other**. The service then adds up the class probabilities by symptom type (leaf spot, blight, powdery mildew, rust, leaf mould, virus, yellowing, pests, healthy) and returns generic treatment for that type.

Care text and treatments are in `src/ml/diseaseInfo.js`. The decision thresholds are at the top of `src/services/plantDisease.service.js`.

## Retrain

Training needs an NVIDIA GPU. A 6 GB laptop GPU takes about 1–2 hours.

```bash
python -m venv .venv && .venv/Scripts/pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124
.venv/Scripts/pip install timm onnx onnxruntime pillow

# data (about 2 GB), kept outside the repo
mkdir ../ml_data && cd ../ml_data
git clone --depth 1 --filter=blob:none --sparse https://github.com/spMohanty/PlantVillage-Dataset.git pv && (cd pv && git sparse-checkout set raw/color)
git clone --depth 1 https://github.com/pratikkayal/PlantDoc-Dataset.git plantdoc
curl -L https://s3.amazonaws.com/fast-ai-imageclas/imagenette2-320.tgz | tar xz

cd <backend>/ml
python prepare_data.py ../../ml_data       # builds index.csv
python train.py ../../ml_data 10           # writes ml_data/runs/best.pt
python export_onnx.py ../../ml_data ../src/ml/models
```

To improve accuracy on GharKaMali's own customers, add labelled photos of real scans (the `plant_identifications` rows where `scan_type='diagnose'`) as an extra source in `prepare_data.py`. Real customer photos are the single best improvement.
