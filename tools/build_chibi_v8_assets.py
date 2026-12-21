#!/usr/bin/env python3
"""Normalize the supplied DSH-Quota-v8 chibi portraits for the running dock.

Read-only inputs: the 24 original 512x512 RGBA PNGs in assets/art-v8/source,
copied byte-for-byte from the user-provided DSH-Quota-v8.zip and the read-only
download E:/.../DSH-Quota-v8.zip. The archive updates 16 states and keeps 8
from v7; that relationship is checked against assets/art-v7/source and recorded
per sprite in manifest.json. Nothing is repainted or recolored.

Output: 256x256 transparent WebP sprites under assets/art-v8/<character>/<state>.webp,
same canvas / visible-outline / alpha-cutoff / encoder settings as art-v7.
art-v7 and its manifest stay untouched as the historical archive.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent
CHARS = ("codex", "antigravity", "claude", "glm")
STATES = ("healthy", "calm", "strained", "exhausted", "critical", "depleted")
CANVAS = 256
VISIBLE = 248
ALPHA_CUTOFF = 16
ARCHIVE = "DSH-Quota-v8.zip"
ARCHIVE_BYTES = 10688799
ARCHIVE_SHA256 = "e0318747bf1ba7e8d534df3744b1f097d2a8bcb4d941fbf434399fe8e3fc59a9"
EXPECTED_UPDATED = 16
EXPECTED_PRESERVED = 8


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def outline(image: Image.Image) -> tuple[int, int, int, int]:
    a = np.asarray(image.convert("RGBA").getchannel("A"))
    ys, xs = np.nonzero(a >= ALPHA_CUTOFF)
    if not len(xs):
        raise ValueError("empty alpha channel")
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def normalize(src: Path, dst: Path) -> dict:
    im = Image.open(src)
    if im.mode != "RGBA" or im.width != 512 or im.height != 512:
        raise ValueError(f"unexpected source format: {src}: {im.mode} {im.size}")
    box = outline(im)
    crop = im.crop(box)
    w, h = crop.size
    scale = VISIBLE / max(w, h)
    nw, nh = round(w * scale), round(h * scale)
    arr = np.asarray(crop, dtype=np.float32) / 255.0
    arr[..., :3] *= arr[..., 3:4]  # premultiply, avoid dark/colored fringe on resize
    channels = [Image.fromarray(arr[..., i], mode="F").resize((nw, nh), Image.Resampling.LANCZOS) for i in range(4)]
    res = np.stack([np.asarray(c) for c in channels], axis=-1)
    alpha = np.clip(res[..., 3:4], 0, 1)
    rgb = np.where(alpha > 1e-5, res[..., :3] / np.maximum(alpha, 1e-5), 0)
    rgba = np.concatenate([np.clip(rgb, 0, 1), alpha], axis=-1)
    rgba8 = np.rint(rgba * 255).astype(np.uint8)
    crop_resized = Image.fromarray(rgba8, "RGBA")
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    x, y = (CANVAS - nw) // 2, (CANVAS - nh) // 2
    canvas.alpha_composite(crop_resized, (x, y))
    dst.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dst, "WEBP", quality=93, method=6, alpha_quality=100, exact=True)
    back = Image.open(dst).convert("RGBA")
    bbox = outline(back)
    longest = max(bbox[2] - bbox[0], bbox[3] - bbox[1])
    if abs(longest - VISIBLE) > 2:
        raise ValueError(f"normalized outline mismatch: {dst} {bbox}")
    return {
        "source": {"width": im.width, "height": im.height, "alpha_bbox": list(box), "visible_width": w, "visible_height": h, "bytes": src.stat().st_size, "sha256": sha256(src)},
        "output": {"width": CANVAS, "height": CANVAS, "visible_bbox": list(bbox), "visible_width": bbox[2] - bbox[0], "visible_height": bbox[3] - bbox[1], "longest_outline_px": longest, "bytes": dst.stat().st_size, "sha256": sha256(dst)},
        "layout": {"slot_css_px": 44, "longest_outline_css_px": round(44 * VISIBLE / CANVAS, 4), "padding_source_px": CANVAS - VISIBLE, "scale": round(scale, 6)},
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", type=Path, default=PLUGIN / "assets" / "art-v8" / "source")
    ap.add_argument("--out", type=Path, default=PLUGIN / "assets" / "art-v8")
    args = ap.parse_args()
    v7_source = PLUGIN / "assets" / "art-v7" / "source"
    result = {
        "schema": "agent-quota-chibi-v8",
        "archive": ARCHIVE,
        "archive_bytes": ARCHIVE_BYTES,
        "archive_sha256": ARCHIVE_SHA256,
        "art_source": "Provided by user, 2026-12-21; DSH-Quota-v8.zip: twenty-four 512x512 RGBA PNGs (four characters x six states); 16 states updated and 8 states kept from v7",
        "runtime": True,
        "previous": "assets/art-v7 (kept unchanged as historical archive)",
        "canvas": CANVAS,
        "visible": VISIBLE,
        "alpha_cutoff": ALPHA_CUTOFF,
        "format": "WebP q93, alpha_quality=100, exact, premultiplied resample",
        "states": list(STATES),
        "characters": {},
        "totals": {"updated_from_v7": 0, "preserved_from_v7": 0},
    }
    for ch in CHARS:
        result["characters"][ch] = {}
        for state in STATES:
            src, dst = args.source / ch / f"{state}.png", args.out / ch / f"{state}.webp"
            old = v7_source / ch / f"{state}.png"
            if not old.exists():
                raise FileNotFoundError(f"v7 archive source missing for comparison: {old}")
            relation = "preserved" if sha256(src) == sha256(old) else "updated"
            result["totals"]["preserved_from_v7" if relation == "preserved" else "updated_from_v7"] += 1
            info = normalize(src, dst)
            info["relation_to_v7"] = relation
            result["characters"][ch][state] = info
            print(f"{ch}/{state}: {relation} {info['source']['bytes']} -> {info['output']['bytes']} ({info['output']['visible_width']}x{info['output']['visible_height']})")
    if result["totals"] != {"updated_from_v7": EXPECTED_UPDATED, "preserved_from_v7": EXPECTED_PRESERVED}:
        raise ValueError(f"v8 archive relation mismatch: {result['totals']} (README says 16 updated, 8 kept)")
    (args.out / "manifest.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("totals", json.dumps(result["totals"]))


if __name__ == "__main__":
    main()
