"""PaddleOCR 常驻识别进程（本地离线）。

协议：stdin 每行一个 JSON 请求 {"id": str, "images": [path, ...]}；
      stdout 每行一个 JSON 响应 {"id": str, "results": [{"path", "ok", "width", "height", "lines": [{"text", "confidence", "box": [x, y, w, h]}], "error"?}]}；
      启动完成后先输出 {"ready": true, "engine": ..., "models": ...}。box 为归一化坐标、左上角原点（与 oa-helper 一致）。
只从本地模型目录加载（--models），不下载、不联网；不监听任何端口。日志写 stderr。
"""
import argparse
import json
import os
import signal
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def install_exit_handlers():
    def _exit(signum, _frame):
        os._exit(0)  # 不走解释器清理：避免 Paddle 析构阶段再出问题

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, _exit)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True, help="包含 PP-OCRv6_medium_det / PP-OCRv6_medium_rec 的目录")
    ap.add_argument("--det", default="PP-OCRv6_medium_det")
    ap.add_argument("--rec", default="PP-OCRv6_medium_rec")
    args = ap.parse_args()

    det_dir = os.path.join(args.models, args.det)
    rec_dir = os.path.join(args.models, args.rec)
    for d in (det_dir, rec_dir):
        if not os.path.isdir(d):
            emit({"ready": False, "error": f"model dir missing: {d}"})
            return 2

    # 禁止模型源连通性检查与自动下载
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
    t0 = time.time()
    from paddleocr import PaddleOCR
    import cv2

    ocr = PaddleOCR(
        text_detection_model_name=args.det,
        text_detection_model_dir=det_dir,
        text_recognition_model_name=args.rec,
        text_recognition_model_dir=rec_dir,
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
    )
    # Paddle 内置的 glog 会接管 SIGTERM 等信号并打印调用栈，打印时自身段错误，进程卡死或被记为崩溃
    # （macOS 弹出“Python 意外退出”）。加载完成后把 SIGTERM/SIGINT 改回直接退出。
    install_exit_handlers()
    emit({"ready": True, "engine": "paddleocr", "models": [args.det, args.rec], "load_s": round(time.time() - t0, 2)})

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except Exception as e:  # noqa: BLE001
            emit({"id": None, "error": f"bad request: {e}"})
            continue
        results = []
        for path in req.get("images", []):
            try:
                if not os.path.isfile(path):
                    raise FileNotFoundError("file not found")
                img = cv2.imread(path)
                if img is None:
                    raise ValueError("cannot decode image")
                h, w = img.shape[:2]
                lines = []
                for r in ocr.predict(img):
                    d = r.json["res"] if hasattr(r, "json") else r
                    for text, score, box in zip(d["rec_texts"], d["rec_scores"], d.get("rec_boxes", [])):
                        x1, y1, x2, y2 = [float(v) for v in box]
                        lines.append({"text": text, "confidence": round(float(score), 4), "box": [x1 / w, y1 / h, (x2 - x1) / w, (y2 - y1) / h]})
                results.append({"path": path, "ok": True, "width": w, "height": h, "lines": lines})
            except Exception as e:  # noqa: BLE001
                results.append({"path": path, "ok": False, "error": str(e)[:200]})
        emit({"id": req.get("id"), "results": results})
    return 0


if __name__ == "__main__":
    sys.exit(main())
