#!/usr/bin/env python3
"""从作者公开的 Q 版三视图里直接取正面半身，输出环心头像。

只裁切、去白底、加圆形窗口和缩放；不重画人物、不调用生图模型。
依赖：pillow、numpy、opencv-python。原图路径由 --source-dir 指定。
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
AUTHOR = "不愧是刘秀敏（X @BKSLXM）"
SOURCE_PAGE = "https://aigengtu.com/refs"
SOURCE_TWEET = "https://x.com/BKSLXM/status/2128125327897759786"
SOURCE_BASE = "https://img.aigengtu.com/refs/"

# 坐标均为原图像素：取正面角色的头肩， cx/cy 是圆形窗口圆心，radius 是半径。
SPECS = {
    "antigravity": {
        "file": "gj-gemini-qchibi-catstar.jpeg",
        "id": "gj-gemini-qchibi-catstar",
        "title": "Gemini 娘 · Q版猫耳星饰三视图",
        "cx": 338, "cy": 540, "radius": 302,
        "note": "Antigravity 的极其猫视觉沿用 Gemini 娘设定，属于推定映射。",
    },
    "glm": {
        "file": "gj-glm-qchibi-foxmaid.jpeg",
        "id": "gj-glm-qchibi-foxmaid",
        "title": "GLM 娘 · Q版狐耳睡眼罩女仆装三视图",
        "cx": 352, "cy": 535, "radius": 306,
        "note": "取正面；保留推到额前的眼罩、狐耳、困倦眼与右侧双铃。",
    },
    "deepseek": {
        "file": "gj-deepseek-qchibi-maid.jpeg",
        "id": "gj-deepseek-qchibi-maid",
        "title": "DeepSeek 娘 · Q版星纹女仆装三视图",
        "cx": 310, "cy": 535, "radius": 300,
        "note": "取正面；用于费用摘要行的 DeepSeek 辨识头像。",
    },
}


def isolate(rgb: np.ndarray, spec: dict, size: int):
    """去掉与图像边缘连通的近白背景，裁出圆形窗口内的头肩。"""
    h, w = rgb.shape[:2]
    mn = rgb.min(axis=2)
    mx = rgb.max(axis=2)
    # 近白且低色偏才算背景候选；衣服与头饰里的白色被线条包围，不会被误挖。
    candidate = ((mn >= 238) & ((mx.astype(np.int16) - mn.astype(np.int16)) <= 16)).astype(np.uint8)
    _, labels, _, _ = cv2.connectedComponentsWithStats(candidate, 4)
    edges = np.unique(np.concatenate([labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]]))
    background = np.isin(labels, edges[edges != 0])
    foreground = ~background
    # 剔除压缩噪点，保留主体和主体上脱离的大块细节。
    n, lab2, stats, _ = cv2.connectedComponentsWithStats(foreground.astype(np.uint8), 8)
    keep = np.zeros_like(foreground)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= 24:
            keep |= lab2 == i

    cx, cy, rad = spec["cx"], spec["cy"], spec["radius"]
    x0 = max(0, cx - rad - 8)
    x1 = min(w, cx + rad + 8)
    y0 = max(0, cy - rad - 8)
    y1 = min(h, cy + rad + 8)
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    circle = np.clip(rad + 0.5 - np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2), 0.0, 1.0)
    alpha = keep[y0:y1, x0:x1].astype(np.float32) * circle
    color = rgb[y0:y1, x0:x1].astype(np.float32)

    # 边缘半透明处用内侧实色补齐，避免 JPEG 的近白边在深色卡片上形成白边。
    solid = (alpha > 0.995).astype(np.uint8)
    rim = (alpha > 0) & (alpha < 0.995)
    fixed = color.copy()
    if rim.any():
        donors = cv2.inpaint(color.astype(np.uint8), ((solid == 0) & (alpha > 0)).astype(np.uint8) * 255, 2, cv2.INPAINT_TELEA)
        fixed[rim] = donors[rim].astype(np.float32)

    # 用预乘透明度降采样，透明区不混入白底；alpha 先还原到 0..255。
    premultiplied = np.dstack([fixed * alpha[..., None], alpha[..., None] * 255.0])
    small = cv2.resize(premultiplied, (size, size), interpolation=cv2.INTER_AREA)
    out_a = np.clip(small[..., 3:4], 0, 255)
    out_rgb = np.divide(small[..., :3], out_a / 255.0, out=np.zeros_like(small[..., :3]), where=out_a > 0)
    return Image.fromarray(np.clip(np.concatenate([out_rgb, out_a], axis=2), 0, 255).astype(np.uint8), "RGBA")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source-dir", required=True, type=Path, help="存有原始 jpeg 的目录")
    ap.add_argument("--out-dir", type=Path, default=ROOT / "assets" / "avatars")
    ap.add_argument("--preview-dir", type=Path, default=ROOT / "preview" / "q-avatar-crops")
    args = ap.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    args.preview_dir.mkdir(parents=True, exist_ok=True)
    manifest = {"source_page": SOURCE_PAGE, "source_tweet": SOURCE_TWEET, "author": AUTHOR,
                "license_note": "图库标注：作者原帖声明可自取二创；按转载口径保留署名与出处。", "avatars": {}}
    for name, spec in SPECS.items():
        source = args.source_dir / spec["file"]
        raw = source.read_bytes()
        rgb = np.array(Image.open(source).convert("RGB"))
        small = isolate(rgb, spec, 256)
        large = isolate(rgb, spec, 512)
        dest = args.out_dir / f"{name}.webp"
        small.save(dest, "WEBP", quality=95, method=6)
        large.save(args.preview_dir / f"{name}-512.png")
        manifest["avatars"][name] = {
            "title": spec["title"], "source_id": spec["id"], "source_url": SOURCE_BASE + spec["file"],
            "source_sha256": hashlib.sha256(raw).hexdigest(), "source_size": [rgb.shape[1], rgb.shape[0]],
            "crop_circle_px": [spec["cx"], spec["cy"], spec["radius"]], "output": f"assets/avatars/{name}.webp",
            "output_size": [256, 256], "bytes": dest.stat().st_size, "note": spec["note"],
        }
        print(f"{name}: {source.name} -> {dest.name} {dest.stat().st_size} bytes, alpha bounds {small.getbbox()}")
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
