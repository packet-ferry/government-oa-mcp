#!/usr/bin/env python3
"""OFD / image to PDF converter for document preview.
Outputs a single JSON line on stdout: {"ok": true, "path": "..."} or {"ok": false, "error": "..."}.
"""
import argparse
import base64
import json
import os
import sys
from pathlib import Path


def emit(obj: dict, code: int = 0) -> None:
    print(json.dumps(obj, ensure_ascii=False))
    sys.exit(code)


def convert_images_to_pdf(out_path: str, image_paths: list[str]) -> None:
    from PIL import Image

    if not image_paths:
        emit({"ok": False, "error": "没有可合成的图片"}, 1)
    imgs = []
    try:
        for p in image_paths:
            im = Image.open(p)
            if im.mode != "RGB":
                im = im.convert("RGB")
            imgs.append(im)
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        first, rest = imgs[0], imgs[1:]
        first.save(out_path, "PDF", resolution=150.0, save_all=True, append_images=rest)
        emit({"ok": True, "path": out_path, "pages": len(imgs)})
    except Exception as e:
        emit({"ok": False, "error": str(e)}, 1)
    finally:
        for im in imgs:
            try:
                im.close()
            except Exception:
                pass


def _install_easyofd_patches() -> None:
    """Optimize easyofd for Linux containers:
    1. Register STSong-Light CID font and redirect unknown ReportLab font names
       (such as '宋体' hardcoded by easyofd without Windows simsun.ttc) to STSong-Light.
    2. Bypass FontTool.register_font (which spends minutes repacking embedded OFD subset
       TTFs that easyofd's draw_chars never references anyway).
    3. Re-encode large opaque PIL images as JPEG before passing to ReportLab drawImage so
       ReportLab uses compact /DCTDecode streams instead of multi-megabyte raw bitmaps.
    """
    from io import BytesIO
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.pdfgen import canvas as rl_canvas

    fallback = "STSong-Light"
    try:
        pdfmetrics.getFont(fallback)
    except Exception:
        pdfmetrics.registerFont(UnicodeCIDFont(fallback))

    if not getattr(rl_canvas.Canvas.setFont, "_oa_cjk_patched", False):
        orig_set_font = rl_canvas.Canvas.setFont
        std_fonts = set(pdfmetrics.standardFonts)

        def safe_set_font(self, psfontname, size, leading=None):
            # O(1) check against already-registered fonts; calling pdfmetrics.getFont()
            # triggers an expensive disk AFM scan for every missing font name (e.g. '宋体').
            if psfontname in pdfmetrics._fonts or psfontname in std_fonts:
                return orig_set_font(self, psfontname, size, leading)
            return orig_set_font(self, fallback, size, leading)

        safe_set_font._oa_cjk_patched = True  # type: ignore[attr-defined]
        rl_canvas.Canvas.setFont = safe_set_font

    if not getattr(rl_canvas.Canvas.drawImage, "_oa_img_patched", False):
        orig_draw_image = rl_canvas.Canvas.drawImage

        def fast_draw_image(self, image, x, y, width=None, height=None, mask=None, *args, **kwargs):
            try:
                pil_img = getattr(image, "_image", None)
                if pil_img is not None and pil_img.size[0] * pil_img.size[1] > 400_000:
                    has_alpha = pil_img.mode in ("RGBA", "LA") or (pil_img.mode == "P" and "transparency" in pil_img.info)
                    if not has_alpha:
                        rgb = pil_img if pil_img.mode == "RGB" else pil_img.convert("RGB")
                        # Cap extreme scans to ~2200px long edge for crisp yet mobile-friendly PDFs
                        max_edge = max(rgb.size)
                        if max_edge > 2200:
                            scale = 2200.0 / max_edge
                            rgb = rgb.resize((int(rgb.size[0] * scale), int(rgb.size[1] * scale)))
                        buf = BytesIO()
                        rgb.save(buf, format="JPEG", quality=85, optimize=True)
                        buf.seek(0)
                        return orig_draw_image(self, ImageReader(buf), x, y, width, height, None, *args, **kwargs)
            except Exception:
                pass
            return orig_draw_image(self, image, x, y, width, height, mask, *args, **kwargs)

        fast_draw_image._oa_img_patched = True  # type: ignore[attr-defined]
        rl_canvas.Canvas.drawImage = fast_draw_image

    try:
        from easyofd.draw.font_tools import FontTool

        FontTool.register_font = lambda self, *a, **kw: None  # type: ignore[method-assign]
    except Exception:
        pass


def convert_ofd_to_pdf(ofd_path: str, out_path: str) -> None:
    if not os.path.isfile(ofd_path):
        emit({"ok": False, "error": f"OFD 文件不存在: {ofd_path}"}, 1)
    try:
        _install_easyofd_patches()
        from easyofd.ofd import OFD
    except Exception as e:
        emit({"ok": False, "error": f"easyofd 未安装: {e}"}, 1)

    orig_stdout = sys.stdout
    try:
        # easyofd prints noisy debug lines to stdout; redirect to stderr so stdout stays pure JSON.
        sys.stdout = sys.stderr
        raw = Path(ofd_path).read_bytes()
        b64 = base64.b64encode(raw).decode("ascii")
        ofd = OFD()
        ofd.read(b64, save_xml=False)
        pdf_bytes = ofd.to_pdf()
        ofd.del_data()
    except Exception as e:
        sys.stdout = orig_stdout
        emit({"ok": False, "error": str(e)}, 1)
    finally:
        sys.stdout = orig_stdout

    try:
        if not pdf_bytes or not isinstance(pdf_bytes, (bytes, bytearray)) or not pdf_bytes.startswith(b"%PDF"):
            emit({"ok": False, "error": "easyofd 输出不是有效 PDF"}, 1)
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        Path(out_path).write_bytes(pdf_bytes)
        emit({"ok": True, "path": out_path, "bytes": len(pdf_bytes)})
    except Exception as e:
        emit({"ok": False, "error": str(e)}, 1)


def main() -> None:
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--ofd-to-pdf", nargs=2, metavar=("IN_OFD", "OUT_PDF"))
    group.add_argument("--images-to-pdf", nargs="+", metavar="OUT_PDF_AND_IMAGES")
    args = parser.parse_args()
    if args.ofd_to_pdf:
        convert_ofd_to_pdf(args.ofd_to_pdf[0], args.ofd_to_pdf[1])
    else:
        out_pdf = args.images_to_pdf[0]
        imgs = args.images_to_pdf[1:]
        convert_images_to_pdf(out_pdf, imgs)


if __name__ == "__main__":
    main()
