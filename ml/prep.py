"""Shared preprocessing for the BioCLIP encoder (matches plantScan.service.js)."""
import numpy as np
from PIL import Image, ImageOps


def preprocess(path, meta):
    size = meta['size']
    mean = np.array(meta['mean'], dtype=np.float32)
    std = np.array(meta['std'], dtype=np.float32)
    img = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
    w, h = img.size
    s = size / min(w, h)
    img = img.resize((max(size, round(w * s)), max(size, round(h * s))), Image.BICUBIC)
    w, h = img.size
    l, t = (w - size) // 2, (h - size) // 2
    a = (np.asarray(img.crop((l, t, l + size, t + size)), dtype=np.float32) / 255 - mean) / std
    return a.transpose(2, 0, 1)
