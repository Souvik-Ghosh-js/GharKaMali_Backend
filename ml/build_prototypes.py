"""
Add photo examples to the plant-ID model: for each species with labelled photos,
blend its text embedding 50/50 with the mean embedding of up to 25 photos.
On PlantDoc's held-out photos this lifts top-1 plant ID from 33% to ~84%.

Only datasets whose licence allows commercial use:
  plantdoc/train      PlantDoc (CC BY 4.0)
  houseplants/        kakasher/house-plant-species (CC BY 3.0)
  medleaf/train       poojan-s/medicinal-leaf-classification-dataset (MIT)
  indian_leaves/      avaishnav/Indian-plant-leaves-species (Apache 2.0)

Usage: python build_prototypes.py <work_dir> ../src/ml/models
"""
import json
import os
import random
import sys

import numpy as np
import onnxruntime as ort

sys.argv += [None] * 2
HERE = os.path.dirname(os.path.abspath(__file__))
work = sys.argv[1] or os.path.join(HERE, '..', '..', 'ml_data')
models = sys.argv[2] or os.path.join(HERE, '..', 'src', 'ml', 'models')
PER_SPECIES = 25
ALPHA = 0.5

meta = json.load(open(os.path.join(models, 'plant_meta.json')))
species = json.load(open(os.path.join(models, 'plant_species.json'), encoding='utf-8'))
names = [p['scientific_name'] for p in species]
text_path = os.path.join(work, 'species_text.npy')
if not os.path.exists(text_path) or np.load(text_path).shape[0] != len(names):
    np.save(text_path, np.fromfile(os.path.join(models, 'plant_species.bin'), dtype=np.float32).reshape(len(names), meta['dim']))
T = np.load(text_path)

sess = ort.InferenceSession(os.path.join(models, 'plant_encoder.onnx'), providers=['CPUExecutionProvider'])
sys.path.insert(0, HERE)
from prep import preprocess  # noqa: E402

# folder name (lower-case, contains) -> scientific name, per dataset root
MAPS = {
    'plantdoc/train': {'apple': 'Malus domestica', 'bell_pepper': 'Capsicum annuum var. grossum', 'blueberry': 'Vaccinium corymbosum',
                       'cherry': 'Prunus avium', 'corn': 'Zea mays', 'peach': 'Prunus persica', 'potato': 'Solanum tuberosum',
                       'raspberry': 'Rubus idaeus', 'soyabean': 'Glycine max', 'squash': 'Cucurbita pepo', 'strawberry': 'Fragaria × ananassa',
                       'tomato': 'Solanum lycopersicum', 'grape': 'Vitis vinifera'},
    'medleaf/train': {'aloe': 'Aloe vera', 'neem': 'Azadirachta indica', 'tulsi': 'Ocimum tenuiflorum'},
    'indian_leaves': {'basil': 'Ocimum basilicum', 'guava': 'Psidium guajava', 'jamun': 'Syzygium cumini', 'lemon': 'Citrus limon',
                      'mango': 'Mangifera indica', 'pomegranate': 'Punica granatum'},
    # Exact folder names (lower-case) only: substrings like "lily" are ambiguous here.
    'houseplants/house_plant_species': {
        'african violet (saintpaulia ionantha)': 'Saintpaulia ionantha', 'aloe vera': 'Aloe vera',
        'anthurium (anthurium andraeanum)': 'Anthurium andraeanum', 'areca palm (dypsis lutescens)': 'Dypsis lutescens',
        'asparagus fern (asparagus setaceus)': 'Asparagus setaceus', 'birds nest fern (asplenium nidus)': 'Asplenium nidus',
        'boston fern (nephrolepis exaltata)': 'Nephrolepis exaltata', 'calathea': 'Calathea orbifolia',
        'cast iron plant (aspidistra elatior)': 'Aspidistra elatior', 'chinese money plant (pilea peperomioides)': 'Pilea peperomioides',
        'chinese evergreen (aglaonema)': 'Aglaonema commutatum', 'christmas cactus (schlumbergera bridgesii)': 'Schlumbergera truncata',
        'chrysanthemum': 'Chrysanthemum morifolium', 'dumb cane (dieffenbachia spp.)': 'Dieffenbachia seguine',
        'elephant ear (alocasia spp.)': 'Alocasia amazonica', 'english ivy (hedera helix)': 'Hedera helix',
        'jade plant (crassula ovata)': 'Crassula ovata', 'kalanchoe': 'Kalanchoe blossfeldiana',
        'monstera deliciosa (monstera deliciosa)': 'Monstera deliciosa', 'orchid': 'Phalaenopsis amabilis',
        'parlor palm (chamaedorea elegans)': 'Chamaedorea elegans', 'peace lily': 'Spathiphyllum wallisii',
        'poinsettia (euphorbia pulcherrima)': 'Euphorbia pulcherrima', 'ponytail palm (beaucarnea recurvata)': 'Beaucarnea recurvata',
        'pothos (ivy arum)': 'Epipremnum aureum', 'prayer plant (maranta leuconeura)': 'Maranta leuconeura',
        'rubber plant (ficus elastica)': 'Ficus elastica', 'sago palm (cycas revoluta)': 'Cycas revoluta',
        'schefflera': 'Schefflera arboricola', 'snake plant (sanseviera)': 'Dracaena trifasciata',
        'tradescantia': 'Tradescantia zebrina', 'zz plant (zamioculcas zamiifolia)': 'Zamioculcas zamiifolia',
    },
}
EXACT = {'houseplants/house_plant_species'}


def folders():
    for root, m in MAPS.items():
        base = os.path.join(work, root)
        if not os.path.isdir(base):
            continue
        for f in os.listdir(base):
            key = f.lower()
            sci = m.get(key) if root in EXACT else next((v for k, v in m.items() if k in key), None)
            if sci:
                yield sci, os.path.join(base, f)


by_species = {}
for sci, d in folders():
    by_species.setdefault(sci, []).extend(os.path.join(d, x) for x in os.listdir(d)
                                          if x.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')))

P = T.copy()
random.seed(0)
for sci, files in sorted(by_species.items()):
    random.shuffle(files)
    embs = []
    for fp in files[:PER_SPECIES]:
        try:
            embs.append(sess.run(None, {'pixels': preprocess(fp, meta)[None]})[0][0])
        except Exception:
            pass
    if not embs:
        continue
    m = np.mean(embs, 0)
    m /= np.linalg.norm(m)
    i = names.index(sci)
    v = ALPHA * T[i] + (1 - ALPHA) * m
    P[i] = v / np.linalg.norm(v)
    species[i]['photo_examples'] = len(embs)
    print(f'{sci}: {len(embs)} photos')

P.astype(np.float32).tofile(os.path.join(models, 'plant_species.bin'))
json.dump(species, open(os.path.join(models, 'plant_species.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(len(by_species), 'species with photo examples')
