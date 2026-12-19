"""
Build the offline plant-ID model from BioCLIP (imageomics/bioclip, MIT licence).

Writes to <out_dir>:
  plant_encoder.onnx    BioCLIP ViT-B/16 image encoder, int8-quantised (~90 MB)
  plant_species.bin     float32 [n_species x 512] L2-normalised text embeddings
  plant_species.json    species list (same order as the rows above)
  plant_meta.json       preprocessing constants + model version

Usage (CPU is fine, ~5 minutes):
  pip install torch open_clip_torch onnx onnxruntime huggingface_hub
  python export_bioclip.py <work_dir> ../src/ml/models
"""
import json
import os
import sys

import numpy as np
import torch
import open_clip
from huggingface_hub import hf_hub_download
from onnxruntime.quantization import QuantType, quantize_dynamic

HERE = os.path.dirname(os.path.abspath(__file__))
work = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'ml_data')
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, '..', 'src', 'ml', 'models')
os.makedirs(out, exist_ok=True)

ckpt_dir = os.path.join(work, 'bioclip')
weights = hf_hub_download('imageomics/bioclip', 'open_clip_pytorch_model.bin', local_dir=ckpt_dir)
cfg = json.load(open(hf_hub_download('imageomics/bioclip', 'open_clip_config.json', local_dir=ckpt_dir)))
pre = cfg.get('preprocess_cfg', {})
mean = pre.get('mean', [0.48145466, 0.4578275, 0.40821073])
std = pre.get('std', [0.26862954, 0.26130258, 0.27577711])

model, _, _ = open_clip.create_model_and_transforms('ViT-B-16', pretrained=weights)
model.eval()
tokenizer = open_clip.get_tokenizer('ViT-B-16')


class Encoder(torch.nn.Module):
    def __init__(self, m):
        super().__init__()
        self.m = m

    def forward(self, pixels):
        f = self.m.encode_image(pixels)
        return f / f.norm(dim=-1, keepdim=True)


fp32 = os.path.join(work, 'plant_encoder_fp32.onnx')
torch.onnx.export(Encoder(model), torch.randn(1, 3, 224, 224), fp32, input_names=['pixels'], output_names=['embedding'],
                  dynamic_axes={'pixels': {0: 'batch'}, 'embedding': {0: 'batch'}}, opset_version=17, dynamo=False)
int8 = os.path.join(out, 'plant_encoder.onnx')
# Only MatMul/Gemm: the CPU provider has no ConvInteger kernel for the patch conv.
quantize_dynamic(fp32, int8, weight_type=QuantType.QInt8, op_types_to_quantize=['MatMul', 'Gemm'])

# Species text embeddings: average of a few BioCLIP-style prompts per plant.
plants = json.load(open(os.path.join(HERE, 'plants.json'), encoding='utf-8'))
rows = []
with torch.no_grad():
    for sci, common, local, category, *rest in plants:
        prompts = [f'a photo of {sci}.', f'a photo of {sci} with common name {common}.', f'a photo of {common} plant.']
        t = model.encode_text(tokenizer(prompts))
        t = t / t.norm(dim=-1, keepdim=True)
        t = t.mean(0)
        rows.append((t / t.norm()).numpy().astype(np.float32))
np.stack(rows).tofile(os.path.join(out, 'plant_species.bin'))json.dump([{'scientific_name': p[0], 'common_name': p[1], 'local_name': p[2], 'category': p[3], 'crop': p[4] if len(p) > 4 else None}
           for p in plants], open(os.path.join(out, 'plant_species.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
json.dump({'size': 224, 'mean': mean, 'std': std, 'dim': 512, 'logit_scale': float(model.logit_scale.exp().detach()),
           'version': 'bioclip-vitb16-int8'}, open(os.path.join(out, 'plant_meta.json'), 'w'), indent=1)
print('wrote', out, len(rows), 'species')
