#!/usr/bin/env python3
"""Normalize the supplied DSH-Quota-v7 chibi portraits.

Read-only inputs: the original 512x512 RGBA PNGs in assets/art-v7/source, copied
byte-for-byte from the user-provided archive (DSH-Quota-v7.zip). This step does
not repaint anything. Output: 256x256 transparent WebP sprites, each whose visible
alpha outline has the same longest side (248px), centered with transparent
breathing room. We normalize the visible outline, not the raw canvas box:
portraits have different source proportions.

Original colors, expressions and alpha shapes are not redrawn here. Resampling
uses premultiplied alpha; only relative size inside the widget slot changes.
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
ARCHIVE_SHA256 = "c432170416d48a21aaca49a3c495bacd9cb609b9ee98a001b2fbaa4aa1cad361"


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
    if im.mode != "RGBA" or im.width != im.height or im.width < CANVAS:
        raise ValueError(f"unexpected source format: {src}: {im.mode} {im.size}")
    # Crop to visible pixels, resize preserving aspect using premultiplied alpha,
    # then place on a transparent square. All characters share the same outline size.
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
    return {
        "source": {"width": im.width, "height": im.height, "alpha_bbox": list(box), "visible_width": w, "visible_height": h, "bytes": src.stat().st_size, "sha256": sha256(src)},
        "output": {"width": CANVAS, "height": CANVAS, "visible_bbox": list(bbox), "visible_width": bbox[2] - bbox[0], "visible_height": bbox[3] - bbox[1], "bytes": dst.stat().st_size, "sha256": sha256(dst)},
        "layout": {"slot_css_px": 44, "longest_outline_css_px": round(44 * VISIBLE / CANVAS, 4), "padding_source_px": CANVAS - VISIBLE, "scale": round(scale, 6)},
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", type=Path, default=PLUGIN / "assets" / "art-v7" / "source", help="folder with codex/antigravity/claude/glm × healthy/calm/strained/exhausted/critical/depleted transparent PNGs")
    ap.add_argument("--out", type=Path, default=PLUGIN / "assets" / "art-v7")
    args = ap.parse_args()
    result = {
        "schema": "agent-quota-chibi-v7",
        "archive": "DSH-Quota-v7.zip",
        "archive_sha256": ARCHIVE_SHA256,
        "art_source": "Provided by user, 2026-12-21; twenty-four 512x512 RGBA PNGs (four characters x six states); Codex fully redrawn as dragon-girl, Claude/Antigravity(Gemini)/GLM extended from v6 with calm and exhausted",
        "canvas": CANVAS,
        "visible": VISIBLE,
        "alpha_cutoff": ALPHA_CUTOFF,
        "format": "WebP q93, alpha_quality=100, exact, premultiplied resample",
        "states": list(STATES),
        "characters": {},
    }
    for ch in CHARS:
        result["characters"][ch] = {}
        for state in STATES:
            src, dst = args.source / ch / f"{state}.png", args.out / ch / f"{state}.webp"
            result["characters"][ch][state] = normalize(src, dst)
            print(ch, state, dst.stat().st_size, result["characters"][ch][state]["output"]["visible_width"], result["characters"][ch][state]["output"]["visible_height"])
    (args.out / "manifest.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
