#!/usr/bin/env python3
"""Cross-platform Linux fallback for oa-helper (PDF, image crop, and Tesseract OCR).
Matches the JSON stdout protocol of helper/oa-helper.swift.
"""
import argparse
import csv
import io
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image


def emit(obj: dict, code: int = 0) -> None:
    print(json.dumps(obj, ensure_ascii=False))
    sys.exit(code)


def fail(code_str: str, message: str, exit_code: int = 1) -> None:
    emit({"ok": False, "error": {"code": code_str, "message": message}}, exit_code)


def compute_ink_ratio(img: Image.Image) -> float:
    gray = img.convert("L")
    # Downsample for fast ink ratio estimation
    w, h = gray.size
    if w * h > 400_000:
        scale = (400_000 / (w * h)) ** 0.5
        gray = gray.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.BILINEAR)
    pixels = gray.getdata()
    total = len(pixels)
    if total == 0:
        return 0.0
    dark = sum(1 for p in pixels if p < 240)
    return round(dark / total, 6)


def cmd_version() -> None:
    emit({"ok": True, "helper_version": "linux-helper-1.0"})


def cmd_pdf_text(file_path: str) -> None:
    if not os.path.isfile(file_path):
        fail("FILE_NOT_FOUND", f"PDF 文件不存在: {file_path}")
    info = subprocess.run(["pdfinfo", file_path], capture_output=True, text=True)
    if info.returncode != 0:
        fail("PDF_OPEN_FAILED", (info.stderr or info.stdout or "pdfinfo failed").strip())
    m = re.search(r"^Pages:\s+(\d+)", info.stdout, re.MULTILINE)
    if not m:
        fail("PDF_OPEN_FAILED", "无法解析 PDF 页数")
    page_count = int(m.group(1))

    txt = subprocess.run(["pdftotext", "-enc", "UTF-8", file_path, "-"], capture_output=True, text=True)
    if txt.returncode != 0:
        fail("PDF_TEXT_FAILED", (txt.stderr or "pdftotext failed").strip())
    chunks = txt.stdout.split("\f")
    pages = []
    for i in range(page_count):
        pages.append({
            "index": i + 1,
            "ok": True,
            "text": chunks[i] if i < len(chunks) else "",
        })
    emit({"ok": True, "page_count": page_count, "pages": pages})


def cmd_pdf_render(file_path: str, out_dir: str, pages_arg: str, dpi: int) -> None:
    if not os.path.isfile(file_path):
        fail("FILE_NOT_FOUND", f"PDF 文件不存在: {file_path}")
    os.makedirs(out_dir, exist_ok=True)
    page_nums = [int(x.strip()) for x in pages_arg.split(",") if x.strip()]
    results = []
    for p in page_nums:
        prefix = os.path.join(out_dir, f"page-{p}")
        out_png = f"{prefix}.png"
        res = subprocess.run(
            ["pdftoppm", "-png", "-r", str(dpi), "-f", str(p), "-l", str(p), "-singlefile", file_path, prefix],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or not os.path.isfile(out_png):
            results.append({"index": p, "ok": False, "error": (res.stderr or "pdftoppm failed").strip()})
            continue
        try:
            with Image.open(out_png) as im:
                w, h = im.size
                ink = compute_ink_ratio(im)
            results.append({"index": p, "ok": True, "path": out_png, "width": w, "height": h, "ink_ratio": ink})
        except Exception as e:
            results.append({"index": p, "ok": False, "error": str(e)})
    emit({"ok": True, "results": results})


def cmd_image_crop(input_path: str, output_path: str, max_edge: int, box_arg: str | None) -> None:
    if not os.path.isfile(input_path):
        fail("FILE_NOT_FOUND", f"图片不存在: {input_path}")
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with Image.open(input_path) as im:
        w, h = im.size
        if box_arg:
            parts = [float(x) for x in box_arg.split(",")]
            if len(parts) != 4:
                fail("INVALID_BOX", "box 参数必须为 x,y,w,h")
            bx, by, bw, bh = parts
            left = max(0, min(w - 1, int(round(bx * w))))
            top = max(0, min(h - 1, int(round(by * h))))
            right = max(left + 1, min(w, int(round((bx + bw) * w))))
            bottom = max(top + 1, min(h, int(round((by + bh) * h))))
            im = im.crop((left, top, right, bottom))
        cw, ch = im.size
        if max_edge > 0 and max(cw, ch) > max_edge:
            scale = max_edge / max(cw, ch)
            im = im.resize((max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))), Image.Resampling.LANCZOS)
        if im.mode in ("RGBA", "P") and output_path.lower().endswith((".jpg", ".jpeg")):
            im = im.convert("RGB")
        im.save(output_path)
        fw, fh = im.size
    emit({"ok": True, "width": fw, "height": fh})


def cmd_ocr(paths: list[str]) -> None:
    tesseract = shutil.which("tesseract")
    results = []
    for img_path in paths:
        if not os.path.isfile(img_path):
            results.append({"path": img_path, "ok": False, "error": "文件不存在"})
            continue
        try:
            with Image.open(img_path) as im:
                w, h = im.size
                ink = compute_ink_ratio(im)
        except Exception as e:
            results.append({"path": img_path, "ok": False, "error": str(e)})
            continue
        if not tesseract:
            results.append({"path": img_path, "ok": False, "width": w, "height": h, "ink_ratio": ink, "error": "tesseract 未安装且未启用 PaddleOCR"})
            continue
        proc = subprocess.run(
            [tesseract, img_path, "stdout", "-l", "chi_sim+eng", "tsv"],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            results.append({"path": img_path, "ok": False, "width": w, "height": h, "ink_ratio": ink, "error": (proc.stderr or "tesseract failed").strip()})
            continue
        lines_map: dict[tuple[str, str, str, str], dict] = {}
        reader = csv.DictReader(io.StringIO(proc.stdout), delimiter="\t")
        for row in reader:
            txt = (row.get("text") or "").strip()
            if not txt:
                continue
            try:
                conf = float(row.get("conf") or -1)
            except ValueError:
                conf = -1.0
            if conf < 0:
                continue
            key = (row.get("block_num", "0"), row.get("par_num", "0"), row.get("line_num", "0"), row.get("page_num", "1"))
            x = int(row.get("left") or 0)
            y = int(row.get("top") or 0)
            bw = int(row.get("width") or 0)
            bh = int(row.get("height") or 0)
            entry = lines_map.get(key)
            if not entry:
                lines_map[key] = {"words": [txt], "confs": [conf / 100.0], "x1": x, "y1": y, "x2": x + bw, "y2": y + bh}
            else:
                entry["words"].append(txt)
                entry["confs"].append(conf / 100.0)
                entry["x1"] = min(entry["x1"], x)
                entry["y1"] = min(entry["y1"], y)
                entry["x2"] = max(entry["x2"], x + bw)
                entry["y2"] = max(entry["y2"], y + bh)
        ocr_lines = []
        for entry in lines_map.values():
            avg_conf = sum(entry["confs"]) / len(entry["confs"])
            ocr_lines.append({
                "text": " ".join(entry["words"]),
                "confidence": round(max(0.0, min(1.0, avg_conf)), 4),
                "box": [
                    round(entry["x1"] / max(1, w), 5),
                    round(entry["y1"] / max(1, h), 5),
                    round((entry["x2"] - entry["x1"]) / max(1, w), 5),
                    round((entry["y2"] - entry["y1"]) / max(1, h), 5),
                ],
            })
        results.append({"path": img_path, "ok": True, "width": w, "height": h, "ink_ratio": ink, "lines": ocr_lines})
    emit({"ok": True, "results": results})


def main() -> None:
    if len(sys.argv) < 2:
        fail("INVALID_ARGUMENT", "缺少子命令")
    sub = sys.argv[1]
    if sub == "version":
        cmd_version()
    elif sub == "pdf-text":
        cmd_pdf_text(sys.argv[2])
    elif sub == "pdf-render":
        parser = argparse.ArgumentParser()
        parser.add_argument("file")
        parser.add_argument("out_dir")
        parser.add_argument("--pages", required=True)
        parser.add_argument("--dpi", type=int, default=200)
        args = parser.parse_args(sys.argv[2:])
        cmd_pdf_render(args.file, args.out_dir, args.pages, args.dpi)
    elif sub == "image-crop":
        parser = argparse.ArgumentParser()
        parser.add_argument("input")
        parser.add_argument("output")
        parser.add_argument("--max-edge", type=int, default=1600)
        parser.add_argument("--box", default=None)
        args = parser.parse_args(sys.argv[2:])
        cmd_image_crop(args.input, args.output, args.max_edge, args.box)
    elif sub == "ocr":
        parser = argparse.ArgumentParser()
        parser.add_argument("--lang", default="")
        parser.add_argument("--correction", default="0")
        parser.add_argument("paths", nargs="*")
        args = parser.parse_args(sys.argv[2:])
        cmd_ocr(args.paths)
    else:
        fail("INVALID_ARGUMENT", f"不支持的子命令: {sub}")


if __name__ == "__main__":
    main()
