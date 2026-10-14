"""PaddleOCR 实测脚本（评估用）：对一张图片运行 PP-OCRv5 通用识别与 PP-StructureV3 版面/表格解析，输出 JSON 摘要。
用法：ocr/.venv/bin/python -I ocr/paddle_probe.py <image> [ocr|structure|both]
"""
import json
import sys
import time


def run_ocr(path):
    from paddleocr import PaddleOCR

    t0 = time.time()
    ocr = PaddleOCR(use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False)
    t1 = time.time()
    res = ocr.predict(path)
    t2 = time.time()
    lines = []
    for r in res:
        d = r.json["res"] if hasattr(r, "json") else r
        for text, score, box in zip(d["rec_texts"], d["rec_scores"], d.get("rec_boxes", [])):
            lines.append({"text": text, "score": round(float(score), 3), "box": [int(v) for v in box]})
    return {"engine": "PP-OCRv5", "load_s": round(t1 - t0, 2), "infer_s": round(t2 - t1, 2), "lines": lines}


def run_structure(path):
    from paddleocr import PPStructureV3

    t0 = time.time()
    p = PPStructureV3(use_doc_orientation_classify=False, use_doc_unwarping=False, use_formula_recognition=False, use_chart_recognition=False)
    t1 = time.time()
    res = p.predict(path)
    t2 = time.time()
    out = []
    for r in res:
        md = r.markdown if hasattr(r, "markdown") else None
        text = md.get("markdown_texts") if isinstance(md, dict) else str(md)
        out.append(text)
    return {"engine": "PP-StructureV3", "load_s": round(t1 - t0, 2), "infer_s": round(t2 - t1, 2), "markdown": out}


if __name__ == "__main__":
    img = sys.argv[1]
    mode = sys.argv[2] if len(sys.argv) > 2 else "both"
    result = {}
    if mode in ("ocr", "both"):
        result["ocr"] = run_ocr(img)
    if mode in ("structure", "both"):
        result["structure"] = run_structure(img)
    print("@@JSON@@" + json.dumps(result, ensure_ascii=False))
