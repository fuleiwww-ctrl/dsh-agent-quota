#!/usr/bin/env python3
"""Build DeepSeek peak/valley price chibi sprites (art-v8-price).

Input: user-provided 1774x887 RGBA dual sheet
  - Left half  (0..887):   pouting chibi holding orange sun purse -> peak
  - Right half (887..1774): happy cheering chibi with green sparkles -> valley

This script preserves the original artwork, colors, white headdress/apron/eye
highlights, hair tips, whale tail, orange sun emblem, and green sparkles.
It performs only:
  1. Exact split along the transparent center gap (x=887).
  2. Gentle alpha floor/ceiling cleanup (a<=4 -> 0, a>=250 -> 255) preserving
     the full anti-aliased edge ramp (5..249).
  3. Premultiplied-alpha Lanczos resampling to uniform 512x512 RGBA PNG and
     256x256 transparent WebP (longest visible outline = 248px, bottom-aligned
     center of gravity so peak/valley swap without visual jump).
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
DEFAULT_SHEET = PLUGIN / "assets" / "art-v8-price" / "source" / "deepseek-price-source-sheet.png"  # pass --sheet to point at the original 1774x887 archive
EXPECTED_SHEET_SHA256 = "cb200da79fc455c2ee63ecf0613b8dd5f71ba3a1d3cd007b692604f54ca7f891"
CANVAS_PNG = 512
VISIBLE_PNG = 496
CANVAS_WEBP = 256
VISIBLE_WEBP = 248
ALPHA_CUTOFF = 16


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def clean_alpha(im: Image.Image) -> Image.Image:
    """Clean tiny background alpha noise (<=4) and snap solid body (>=250) to 255."""
    arr = np.asarray(im.convert("RGBA")).copy()
    a = arr[..., 3]
    arr[a <= 4, :] = 0
    arr[a >= 250, 3] = 255
    return Image.fromarray(arr, "RGBA")


def outline(im: Image.Image) -> tuple[int, int, int, int]:
    a = np.asarray(im.convert("RGBA").getchannel("A"))
    ys, xs = np.nonzero(a >= ALPHA_CUTOFF)
    if not len(xs):
        raise ValueError("empty alpha channel")
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def premult_resize(im: Image.Image, nw: int, nh: int) -> Image.Image:
    arr = np.asarray(im.convert("RGBA"), dtype=np.float32) / 255.0
    arr[..., :3] *= arr[..., 3:4]
    channels = [
        Image.fromarray(arr[..., i], mode="F").resize((nw, nh), Image.Resampling.LANCZOS)
        for i in range(4)
    ]
    res = np.stack([np.asarray(c) for c in channels], axis=-1)
    alpha = np.clip(res[..., 3:4], 0.0, 1.0)
    rgb = np.where(alpha > 1e-5, res[..., :3] / np.maximum(alpha, 1e-5), 0.0)
    rgba = np.concatenate([np.clip(rgb, 0.0, 1.0), alpha], axis=-1)
    rgba8 = np.rint(rgba * 255.0).astype(np.uint8)
    # Remove any sub-threshold dust created by ringing
    rgba8[rgba8[..., 3] <= 2, :] = 0
    return Image.fromarray(rgba8, "RGBA")


def place_on_canvas(crop: Image.Image, canvas_size: int, visible_size: int) -> Image.Image:
    w, h = crop.size
    scale = visible_size / max(w, h)
    nw, nh = round(w * scale), round(h * scale)
    resized = premult_resize(crop, nw, nh)
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    # Horizontal center; vertical centered with slight bottom anchor so both sit evenly in footer
    pad = (canvas_size - visible_size) // 2
    x = (canvas_size - nw) // 2
    y = canvas_size - pad - nh if nh < visible_size else (canvas_size - nh) // 2
    canvas.alpha_composite(resized, (x, y))
    return canvas


def build_variant(raw_half: Image.Image, out_dir: Path, name: str, side: str) -> dict:
    src_dir = out_dir / "source"
    src_dir.mkdir(parents=True, exist_ok=True)
    src_png = src_dir / f"deepseek-{name}.png"
    raw_half.save(src_png, "PNG", optimize=True)

    cleaned = clean_alpha(raw_half)
    box = outline(cleaned)
    crop = cleaned.crop(box)

    clean_png = out_dir / f"deepseek-{name}-clean.png"
    png512 = place_on_canvas(crop, CANVAS_PNG, VISIBLE_PNG)
    png512.save(clean_png, "PNG", optimize=True)

    webp_path = out_dir / f"deepseek-{name}.webp"
    webp256 = place_on_canvas(crop, CANVAS_WEBP, VISIBLE_WEBP)
    webp256.save(webp_path, "WEBP", quality=93, method=6, alpha_quality=100, exact=True)

    back_webp = Image.open(webp_path).convert("RGBA")
    wb = outline(back_webp)
    back_png = Image.open(clean_png).convert("RGBA")
    pb = outline(back_png)
    arr_w = np.asarray(back_webp)
    a_w = arr_w[..., 3]
    ys, xs = np.nonzero(a_w >= ALPHA_CUTOFF)
    cx = float(xs.mean()) / CANVAS_WEBP
    cy = float(ys.mean()) / CANVAS_WEBP

    return {
        "side": side,
        "meaning": "峰价（左边鼓嘴捧橙色太阳圆牌）" if name == "peak" else "谷价（右边举手开心笑带绿色闪光）",
        "source_png": {
            "path": f"source/deepseek-{name}.png",
            "width": raw_half.width,
            "height": raw_half.height,
            "alpha_bbox": list(box),
            "visible_width": box[2] - box[0],
            "visible_height": box[3] - box[1],
            "bytes": src_png.stat().st_size,
            "sha256": sha256(src_png),
        },
        "clean_png": {
            "path": f"deepseek-{name}-clean.png",
            "width": CANVAS_PNG,
            "height": CANVAS_PNG,
            "visible_bbox": list(pb),
            "visible_width": pb[2] - pb[0],
            "visible_height": pb[3] - pb[1],
            "bytes": clean_png.stat().st_size,
            "sha256": sha256(clean_png),
        },
        "output": {
            "path": f"deepseek-{name}.webp",
            "width": CANVAS_WEBP,
            "height": CANVAS_WEBP,
            "visible_bbox": list(wb),
            "visible_width": wb[2] - wb[0],
            "visible_height": wb[3] - wb[1],
            "centroid_norm": [round(cx, 4), round(cy, 4)],
            "transparent_ratio": round(float((a_w == 0).mean()), 4),
            "opaque_ratio": round(float((a_w >= 250).mean()), 4),
            "bytes": webp_path.stat().st_size,
            "sha256": sha256(webp_path),
        },
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sheet", type=Path, default=DEFAULT_SHEET, help="original 1774x887 dual sheet PNG")
    ap.add_argument("--out", type=Path, default=PLUGIN / "assets" / "art-v8-price")
    args = ap.parse_args()

    out_dir = args.out
    out_dir.mkdir(parents=True, exist_ok=True)

    sheet_meta = {
        "file": args.sheet.name,
        "sha256": EXPECTED_SHEET_SHA256,
        "width": 1774,
        "height": 887,
        "split_x": 887,
    }

    if args.sheet.exists():
        actual_sha = sha256(args.sheet)
        if actual_sha != EXPECTED_SHEET_SHA256:
            raise ValueError(f"source sheet hash mismatch: {actual_sha} != {EXPECTED_SHEET_SHA256}")
        sheet = Image.open(args.sheet).convert("RGBA")
        if sheet.size != (1774, 887):
            raise ValueError(f"unexpected source sheet size: {sheet.size}")
        left = sheet.crop((0, 0, 887, 887))
        right = sheet.crop((887, 0, 1774, 887))
    else:
        left = Image.open(out_dir / "source" / "deepseek-peak.png").convert("RGBA")
        right = Image.open(out_dir / "source" / "deepseek-valley.png").convert("RGBA")

    manifest = {
        "schema": "agent-quota-deepseek-price-v8",
        "art_source": "Provided by user on 2026-12-17 (1774x887 RGBA dual sheet); left=peak (pouting with orange sun purse), right=valley (happy cheering with green sparkles). Original artwork preserved without redraw.",
        "source_sheet": sheet_meta,
        "canvas": CANVAS_WEBP,
        "visible": VISIBLE_WEBP,
        "alpha_cutoff": ALPHA_CUTOFF,
        "format": "WebP q93, alpha_quality=100, exact, premultiplied Lanczos resample",
        "neutral_fallback": "assets/art-v6/deepseek/healthy.webp",
        "variants": {
            "peak": build_variant(left, out_dir, "peak", "left"),
            "valley": build_variant(right, out_dir, "valley", "right"),
        },
    }

    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for k, v in manifest["variants"].items():
        o = v["output"]
        print(f"{k}: webp={o['bytes']}B bbox={o['visible_bbox']} wh={o['visible_width']}x{o['visible_height']} centroid={o['centroid_norm']} sha={o['sha256'][:12]}")


if __name__ == "__main__":
    main()
