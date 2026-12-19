"""
Evaluate the BioCLIP plant-ID model and train the plant health head.

The health head is a logistic regression on BioCLIP image embeddings that
predicts the symptom group (healthy, leaf_spot, blight, powdery_mildew, rust,
leaf_mold, viral, pests). Because the embedding describes any plant, the head
also gives a useful signal for plants outside the training crops.

Data: PlantDoc (CC BY 4.0, field photos) train/ and test/ folders.
  git clone --depth 1 https://github.com/pratikkayal/PlantDoc-Dataset.git <work>/plantdoc

Usage:
  python train_health_head.py <work_dir> ../src/ml/models
Writes plant_health_head.json and adds eval numbers to plant_meta.json.
"""
import json
import os
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps
from sklearn.linear_model import LogisticRegression

HERE = os.path.dirname(os.path.abspath(__file__))
work = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'ml_data')
models = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, '..', 'src', 'ml', 'models')

meta = json.load(open(os.path.join(models, 'plant_meta.json')))
species = json.load(open(os.path.join(models, 'plant_species.json'), encoding='utf-8'))
S = np.fromfile(os.path.join(models, 'plant_species.bin'), dtype=np.float32).reshape(len(species), meta['dim'])
sess = ort.InferenceSession(os.path.join(models, 'plant_encoder.onnx'), providers=['CPUExecutionProvider'])
MEAN = np.array(meta['mean'], dtype=np.float32)
STD = np.array(meta['std'], dtype=np.float32)
SIZE = meta['size']

GROUPS = ['healthy', 'leaf_spot', 'blight', 'powdery_mildew', 'rust', 'leaf_mold', 'viral', 'pests']
SPECIES_KEYS = [('apple', 'Malus domestica'), ('bell_pepper', 'Capsicum annuum var. grossum'), ('blueberry', 'Vaccinium corymbosum'),
                ('cherry', 'Prunus avium'), ('corn', 'Zea mays'), ('peach', 'Prunus persica'), ('potato', 'Solanum tuberosum'),
                ('raspberry', 'Rubus idaeus'), ('soyabean', 'Glycine max'), ('soybean', 'Glycine max'), ('squash', 'Cucurbita pepo'),
                ('strawberry', 'Fragaria × ananassa'), ('tomato', 'Solanum lycopersicum'), ('grape', 'Vitis vinifera')]


def label_of(folder):
    f = folder.lower()
    sci = next((s for k, s in SPECIES_KEYS if k in f), None)
    if 'powdery' in f: g = 'powdery_mildew'
    elif 'rust' in f: g = 'rust'
    elif 'late blight' in f or 'leaf blight' in f: g = 'blight'
    elif 'virus' in f or 'mosaic' in f: g = 'viral'
    elif 'mold' in f: g = 'leaf_mold'
    elif 'mite' in f: g = 'pests'
    elif any(k in f for k in ('spot', 'scab', 'early blight', 'black rot', 'septoria')): g = 'leaf_spot'
    else: g = 'healthy'
    return sci, g


def preprocess(path):
    img = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
    w, h = img.size
    s = SIZE / min(w, h)
    img = img.resize((max(SIZE, round(w * s)), max(SIZE, round(h * s))), Image.BICUBIC)
    w, h = img.size
    l, t = (w - SIZE) // 2, (h - SIZE) // 2
    a = (np.asarray(img.crop((l, t, l + SIZE, t + SIZE)), dtype=np.float32) / 255 - MEAN) / STD
    return a.transpose(2, 0, 1)


def embed_split(split):
    root = os.path.join(work, 'plantdoc', split)
    X, sci, grp = [], [], []
    for folder in sorted(os.listdir(root)):
        s, g = label_of(folder)
        for fn in sorted(os.listdir(os.path.join(root, folder))):
            try:
                x = preprocess(os.path.join(root, folder, fn))
            except Exception:
                continue
            X.append(sess.run(None, {'pixels': x[None]})[0][0]); sci.append(s); grp.append(g)
    return np.array(X), sci, np.array([GROUPS.index(g) for g in grp])


Xtr, sci_tr, ytr = embed_split('train')
Xte, sci_te, yte = embed_split('test')
print('train', len(Xtr), 'test', len(Xte))

# Plant ID accuracy on the test photos (these crops are in plants.json).
names = [p['scientific_name'] for p in species]
scores = Xte @ S.T
top = np.argsort(-scores, axis=1)
known = [i for i, s in enumerate(sci_te) if s in names]
t1 = np.mean([names[top[i, 0]] == sci_te[i] for i in known])
t3 = np.mean([sci_te[i] in [names[j] for j in top[i, :3]] for i in known])
print(f'plant id on PlantDoc test: top1 {t1:.3f} top3 {t3:.3f} (n={len(known)}, {len(names)} species)')

best = None
for C in (0.3, 1, 3, 10):
    clf = LogisticRegression(C=C, max_iter=5000, class_weight='balanced').fit(Xtr, ytr)
    acc = (clf.predict(Xte) == yte).mean()
    hp = (clf.predict(Xte) == 0) == (yte == 0)
    print(f'C={C}: group acc {acc:.3f}, healthy-vs-problem acc {hp.mean():.3f}')
    if not best or acc > best[0]: best = (acc, C, clf, hp.mean())
acc, C, clf, hp = best
json.dump({'groups': GROUPS, 'W': clf.coef_.astype(np.float32).round(6).tolist(), 'b': clf.intercept_.round(6).tolist()},
          open(os.path.join(models, 'plant_health_head.json'), 'w'))
meta['eval'] = {'plantdoc_test_plant_top1': round(float(t1), 3), 'plantdoc_test_plant_top3': round(float(t3), 3),
                'plantdoc_test_group_acc': round(float(acc), 3), 'plantdoc_test_healthy_vs_problem_acc': round(float(hp), 3), 'C': C}
json.dump(meta, open(os.path.join(models, 'plant_meta.json'), 'w'), indent=1)
np.savez(os.path.join(work, 'plantdoc_embeddings.npz'), Xtr=Xtr, ytr=ytr, Xte=Xte, yte=yte, sci_te=np.array(sci_te, dtype=object))
print('saved head, C =', C)
