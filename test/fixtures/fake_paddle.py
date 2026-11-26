"""测试用假 PaddleOCR 进程：协议与 ocr/paddle_worker.py 相同。FAKE_PADDLE_MODE=ok|crash|slow|noready|stubborn
stubborn：忽略 SIGTERM，读到 EOF 后也不退出（模拟卡死，只能 SIGKILL）。"""
import json, os, signal, sys, time
mode = os.environ.get("FAKE_PADDLE_MODE", "ok")
if mode == "stubborn":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "noready":
    print(json.dumps({"ready": False, "error": "model dir missing"}), flush=True); sys.exit(2)
print(json.dumps({"ready": True, "engine": "fake", "models": ["fake"], "load_s": 0.01}), flush=True)
for raw in sys.stdin:
    req = json.loads(raw)
    if mode == "crash":
        sys.exit(3)
    if mode == "slow":
        time.sleep(30)
    res = []
    for p in req["images"]:
        if not os.path.isfile(p):
            res.append({"path": p, "ok": False, "error": "file not found"}); continue
        res.append({"path": p, "ok": True, "width": 100, "height": 100, "lines": [
            {"text": "测试市人民政府文件处理专用单", "confidence": 0.99, "box": [0.1, 0.05, 0.6, 0.03]},
            {"text": "领导批示：同意。", "confidence": 0.86, "box": [0.1, 0.2, 0.4, 0.03]},
            {"text": "某某 9/10", "confidence": 0.55, "box": [0.5, 0.25, 0.2, 0.03]}]})
    print(json.dumps({"id": req["id"], "results": res}, ensure_ascii=False), flush=True)
if mode == "stubborn":
    while True:
        time.sleep(1)
