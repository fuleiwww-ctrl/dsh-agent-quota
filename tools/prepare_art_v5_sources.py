#!/usr/bin/env python3
"""Prepare the user-supplied 2026-12-17 RGBA sheets as per-state source PNGs.

The uploads are copied byte-for-byte to assets/art-v5/uploads. This script does
not paint, colour-correct, rescale, or remove backgrounds: the uploads already
contain RGBA transparency. It only separates the four supplied grids, pairs
each state with the user's chosen single replacement, and adds transparent
padding so build_chibi_assets.py can normalize the visible outline uniformly.
Codex is unchanged from round 6 and is copied from art-v4/source/codex.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent
ART = PLUGIN / "assets" / "art-v5"
UPLOADS = ART / "uploads"
SOURCE = ART / "source"
V4_CODEX = PLUGIN / "assets" / "art-v4" / "source" / "codex"
MOODS = ("healthy", "medium", "low", "dead")
PAD = 20

# Expected SHA-256 and size of the eight files copied verbatim from the user's
# local attachment store. File names here are internal descriptive aliases.
INPUTS = {
    "01-glm-grid.png": ("f9da36d3cbbec1f75485d40eb37b7eb1b3701aa92c0ba16c6f4bcad298af782d", (1254, 1254)),
    "02-antigravity-grid.png": ("c199a3c47fcc4a0887334b951bde038526b430fb9acd138e51556e7dd960ef13", (1254, 1254)),
    "03-claude-grid.png": ("1593934b537fd7408cb38bc51ecae8ef59309c59248ca3dd3a586e60c0385c5d", (1254, 1254)),
    "04-antigravity-single.png": ("bd1efaa6f5472ef57db4f6bfa521def5efc12b35c1b75c37d06b12a1d8f21391", (1254, 1254)),
    "05-claude-book-single.png": ("d78338f80ec874b9d2ae12e1af7147c2fd8d2c24af6c2d0d0ccb9e1e6f7fec04", (1254, 1254)),
    "06-claude-dead-single.png": ("4aaf226053ade70dc3b38a93ff205c8110210b13d6479e8fb3eb42fe885bfce1", (1254, 1254)),
    "07-deepseek-grid.png": ("c764c4b7a6caf07c47c20ba1d8827f99f5dc08407640538751f47d64bfca058d", (1268, 1241)),
    "08-deepseek-single.png": ("68ecd6e29eea857732e0dfb74e1c2b2acdbb6ba0f5307c85101e07b5bfd7c8e4", (1254, 1254)),
}

# The 2×2 grids are healthy, medium, low, dead in reading order. For GLM the
# upper-right tail extends slightly across the canvas midpoint, so each row's
# cut is placed in the measured transparent gutter. Other grids have wide
# empty midlines. Single replacements override the entire named state.
PLAN = {
    "antigravity": {
        "grid": "02-antigravity-grid.png", "cuts": ((627, 627),),
        "single": {"medium": "04-antigravity-single.png"},
    },
    "glm": {
        "grid": "01-glm-grid.png", "cuts": ((620, 627), (637, 627)),
        "single": {},
    },
    "claude": {
        "grid": "03-claude-grid.png", "cuts": ((627, 627),),
        "single": {"medium": "05-claude-book-single.png", "dead": "06-claude-dead-single.png"},
    },
    "deepseek": {
        "grid": "07-deepseek-grid.png", "cuts": ((634, 620),),
        "single": {"medium": "08-deepseek-single.png"},
    },
}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def square_with_margin(im: Image.Image) -> Image.Image:
    if im.mode != "RGBA":
        raise ValueError("expected RGBA")
    box = im.getchannel("A").getbbox()
    if not box:
        raise ValueError("empty alpha channel")
    cut = im.crop(box)
    side = max(cut.size) + 2 * PAD
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.alpha_composite(cut, ((side - cut.width) // 2, (side - cut.height) // 2))
    return canvas


def grid_cells(im: Image.Image, cuts: tuple[tuple[int, int], ...]) -> list[Image.Image]:
    # Each quadrant gets its own cut so a tail cannot be clipped by the other
    # row's gutter. All cut coordinates were measured from the supplied files.
    (top_x, _), (bottom_x, split_y) = cuts if len(cuts) == 2 else (cuts[0], cuts[0])
    w, h = im.size
    return [im.crop(r) for r in ((0, 0, top_x, split_y), (top_x, 0, w, split_y), (0, split_y, bottom_x, h), (bottom_x, split_y, w, h))]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--uploads", type=Path, default=UPLOADS)
    ap.add_argument("--out", type=Path, default=SOURCE)
    args = ap.parse_args()
    report = {"source": "user-supplied round-7 aliases", "inputs": {}, "states": {}}
    for name, (expected_hash, expected_size) in INPUTS.items():
        path = args.uploads / name
        if sha256(path) != expected_hash:
            raise ValueError(f"upload hash mismatch: {path}")
        with Image.open(path) as im:
            if im.mode != "RGBA" or im.size != expected_size:
                raise ValueError(f"unexpected format for {name}: {im.mode} {im.size}")
        report["inputs"][name] = {"sha256": expected_hash, "width": expected_size[0], "height": expected_size[1], "bytes": path.stat().st_size}
    for ch, plan in PLAN.items():
        report["states"][ch] = {}
        grid = Image.open(args.uploads / plan["grid"])
        cells = dict(zip(MOODS, grid_cells(grid, plan["cuts"])))
        for mood in MOODS:
            src = args.uploads / plan["single"][mood] if mood in plan["single"] else None
            piece = Image.open(src) if src else cells[mood]
            # Each state records its actual immediate input; the produced PNG
            # is an uncut, padded pixel copy of that input or grid quadrant.
            dst = args.out / ch / f"{mood}.png"
            dst.parent.mkdir(parents=True, exist_ok=True)
            square_with_margin(piece).save(dst, "PNG", optimize=True)
            report["states"][ch][mood] = {"input": src.name if src else plan["grid"], "region": "single" if src else mood, "source_sha256": sha256(src) if src else INPUTS[plan["grid"]][0]}
    report["states"]["codex"] = {}
    for mood in MOODS:
        dst = args.out / "codex" / f"{mood}.png"
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(V4_CODEX / f"{mood}.png", dst)
        report["states"]["codex"][mood] = {"input": "assets/art-v4/source/codex/" + mood + ".png", "region": "unchanged codex"}
    (ART / "sources.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"characters": list(report["states"]), "uploads_verified": len(report["inputs"]), "source_pngs": sum(len(x) for x in report["states"].values())}))


if __name__ == "__main__":
    main()
