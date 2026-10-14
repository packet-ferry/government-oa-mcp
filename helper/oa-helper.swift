// oa-helper：本地离线能力（Apple Vision OCR、PDFKit 文字层/渲染、图片裁剪缩放、Touch ID 确认）。
// 所有输出为单个 JSON 对象写到 stdout；错误写入 JSON 并以非零退出码结束。不访问网络。
import AppKit
import Foundation
import LocalAuthentication
import PDFKit
import Vision

let HELPER_VERSION = "oa-helper/1.0.0"

func emit(_ obj: [String: Any], exit code: Int32 = 0) -> Never {
    var out = obj
    out["helper_version"] = HELPER_VERSION
    if let data = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    }
    exit(code)
}

func fail(_ code: String, _ message: String, exit status: Int32 = 2) -> Never {
    emit(["ok": false, "error": ["code": code, "message": message]], exit: status)
}

// 简单参数解析：--key value 与位置参数
struct Args {
    var options: [String: String] = [:]
    var positional: [String] = []
    init(_ raw: [String]) {
        var i = 0
        while i < raw.count {
            let a = raw[i]
            if a.hasPrefix("--"), i + 1 < raw.count {
                options[String(a.dropFirst(2))] = raw[i + 1]
                i += 2
            } else {
                positional.append(a)
                i += 1
            }
        }
    }
}

func loadCGImage(_ path: String) throws -> CGImage {
    guard FileManager.default.fileExists(atPath: path) else {
        throw NSError(domain: "oa-helper", code: 404, userInfo: [NSLocalizedDescriptionKey: "file not found"])
    }
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "oa-helper", code: 415, userInfo: [NSLocalizedDescriptionKey: "cannot decode image"])
    }
    return img
}

/// 非白像素比例（基于缩小后的灰度图），用于区分空白页。
func inkRatio(_ image: CGImage) -> Double {
    let w = 200, h = max(1, Int(Double(image.height) * 200.0 / Double(max(1, image.width))))
    var pixels = [UInt8](repeating: 255, count: w * h)
    guard let ctx = CGContext(data: &pixels, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                              space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return -1 }
    ctx.setFillColor(gray: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    var dark = 0
    for p in pixels where p < 200 { dark += 1 }
    return Double(dark) / Double(w * h)
}

func writePNG(_ image: CGImage, to path: String) throws {
    let url = URL(fileURLWithPath: path)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
        throw NSError(domain: "oa-helper", code: 500, userInfo: [NSLocalizedDescriptionKey: "cannot create png"])
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        throw NSError(domain: "oa-helper", code: 500, userInfo: [NSLocalizedDescriptionKey: "png write failed"])
    }
}

// MARK: - 未识别墨迹检测

/// 深色、非红色像素（排除红色表格线与印章），去除长横/竖线（表格线），扣除已识别文字框后，
/// 统计成块的剩余墨迹区域。用于发现整块漏识别（常见于手写批示）。
func uncoveredInk(_ image: CGImage, boxes: [[Double]]) -> [String: Any] {
    let W = 600, H = max(1, Int(Double(image.height) * 600.0 / Double(max(1, image.width))))
    var px = [UInt8](repeating: 255, count: W * H * 4)
    guard let ctx = CGContext(data: &px, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W * 4,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return [:] }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: W, height: H))
    var dark = [Bool](repeating: false, count: W * H)
    for i in 0..<(W * H) {
        let r = Int(px[i * 4]), g = Int(px[i * 4 + 1]), b = Int(px[i * 4 + 2])
        let lum = (r * 299 + g * 587 + b * 114) / 1000
        let reddish = r - max(g, b) > 50
        dark[i] = lum < 150 && !reddish
    }
    // 位图内存第 0 行即图像顶部（与 Vision 归一化框转换后的左上角原点一致）
    func at(_ x: Int, _ y: Int) -> Int { y * W + x }
    // 去除长横线、长竖线
    var keep = dark
    let hMin = Int(Double(W) * 0.12), vMin = Int(Double(H) * 0.08)
    for y in 0..<H {
        var x = 0
        while x < W {
            if dark[at(x, y)] { var e = x; while e < W && dark[at(e, y)] { e += 1 }; if e - x >= hMin { for k in x..<e { keep[at(k, y)] = false } }; x = e } else { x += 1 }
        }
    }
    for x in 0..<W {
        var y = 0
        while y < H {
            if dark[at(x, y)] { var e = y; while e < H && dark[at(x, e)] { e += 1 }; if e - y >= vMin { for k in y..<e { keep[at(x, k)] = false } }; y = e } else { y += 1 }
        }
    }
    // 扣除已识别文字框（外扩一点）
    for b in boxes where b.count == 4 {
        let x0 = max(0, Int((b[0] - 0.01) * Double(W))), x1 = min(W, Int((b[0] + b[2] + 0.01) * Double(W)))
        let y0 = max(0, Int((b[1] - 0.008) * Double(H))), y1 = min(H, Int((b[1] + b[3] + 0.008) * Double(H)))
        if x0 >= x1 || y0 >= y1 { continue }
        for y in y0..<y1 { for x in x0..<x1 { keep[at(x, y)] = false } }
    }
    // 12px 网格聚合 → 连通块
    let C = 12, GW = (W + C - 1) / C, GH = (H + C - 1) / C
    var cell = [Int](repeating: 0, count: GW * GH)
    var total = 0
    for y in 0..<H { for x in 0..<W where keep[at(x, y)] { cell[(y / C) * GW + x / C] += 1; total += 1 } }
    var seen = [Bool](repeating: false, count: GW * GH)
    var regions: [[String: Any]] = []
    for i in 0..<(GW * GH) where cell[i] >= 6 && !seen[i] {
        var stack = [i]; seen[i] = true
        var minX = GW, minY = GH, maxX = 0, maxY = 0, ink = 0
        while let c = stack.popLast() {
            let cx = c % GW, cy = c / GW
            minX = min(minX, cx); maxX = max(maxX, cx); minY = min(minY, cy); maxY = max(maxY, cy); ink += cell[c]
            for (dx, dy) in [(1,0),(-1,0),(0,1),(0,-1),(1,1),(-1,-1),(1,-1),(-1,1)] {
                let nx = cx + dx, ny = cy + dy
                if nx < 0 || ny < 0 || nx >= GW || ny >= GH { continue }
                let n = ny * GW + nx
                if !seen[n] && cell[n] >= 6 { seen[n] = true; stack.append(n) }
            }
        }
        if ink >= 40 {
            let areaPx = Double((maxX - minX + 1) * C * (maxY - minY + 1) * C)
            regions.append(["density": Double(ink) / areaPx, "box": [Double(minX * C) / Double(W), Double(minY * C) / Double(H), Double((maxX - minX + 1) * C) / Double(W), Double((maxY - minY + 1) * C) / Double(H)], "ink": ink])
        }
    }
    return ["uncovered_ratio": Double(total) / Double(W * H), "regions": regions]
}

// MARK: - OCR

func ocrImage(_ path: String, languages: [String], correction: Bool) -> [String: Any] {
    do {
        let image = try loadCGImage(path)
        var lines: [[String: Any]] = []
        var requestError: Error?
        let request = VNRecognizeTextRequest { req, err in
            if let err = err { requestError = err; return }
            for obs in (req.results as? [VNRecognizedTextObservation]) ?? [] {
                guard let cand = obs.topCandidates(1).first else { continue }
                let b = obs.boundingBox // 归一化、左下角原点 → 转为左上角原点
                lines.append([
                    "text": cand.string,
                    "confidence": Double(cand.confidence),
                    "box": [b.minX, 1.0 - b.maxY, b.width, b.height],
                ])
            }
        }
        request.recognitionLevel = .accurate
        request.recognitionLanguages = languages
        request.usesLanguageCorrection = correction
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        if let e = requestError { throw e }
        return [
            "path": path, "ok": true, "width": image.width, "height": image.height,
            "ink_ratio": inkRatio(image), "lines": lines,
            "uncovered": uncoveredInk(image, boxes: lines.compactMap { ($0["box"] as? [CGFloat])?.map { Double($0) } }),
            "params": ["level": "accurate", "languages": languages, "language_correction": correction,
                       "revision": request.revision],
        ]
    } catch {
        return ["path": path, "ok": false, "error": error.localizedDescription]
    }
}

func cmdOCR(_ args: Args) -> Never {
    let langs = (args.options["lang"] ?? "zh-Hans,en-US").split(separator: ",").map(String.init)
    let correction = (args.options["correction"] ?? "1") == "1"
    if args.positional.isEmpty { fail("INVALID_ARGUMENT", "no images") }
    let results = args.positional.map { ocrImage($0, languages: langs, correction: correction) }
    let allOK = results.allSatisfy { ($0["ok"] as? Bool) == true }
    emit(["ok": allOK, "results": results], exit: allOK ? 0 : 3)
}

// MARK: - PDF

func openPDF(_ path: String) -> PDFDocument {
    guard FileManager.default.fileExists(atPath: path) else { fail("NOT_FOUND", "pdf not found") }
    guard let doc = PDFDocument(url: URL(fileURLWithPath: path)) else { fail("UNREADABLE", "cannot open pdf") }
    if doc.isLocked { fail("ENCRYPTED", "pdf is locked") }
    return doc
}

func cmdPDFText(_ args: Args) -> Never {
    guard let path = args.positional.first else { fail("INVALID_ARGUMENT", "no pdf") }
    let doc = openPDF(path)
    var pages: [[String: Any]] = []
    for i in 0..<doc.pageCount {
        guard let page = doc.page(at: i) else { pages.append(["index": i + 1, "ok": false]); continue }
        let text = page.string ?? ""
        let bounds = page.bounds(for: .mediaBox)
        pages.append(["index": i + 1, "ok": true, "text": text, "width": bounds.width, "height": bounds.height,
                      "rotation": page.rotation])
    }
    emit(["ok": true, "page_count": doc.pageCount, "pages": pages])
}

func renderPage(_ page: PDFPage, dpi: Double) -> CGImage? {
    let bounds = page.bounds(for: .mediaBox)
    let rotated = page.rotation % 180 != 0
    let wPt = rotated ? bounds.height : bounds.width, hPt = rotated ? bounds.width : bounds.height
    let scale = dpi / 72.0
    let w = Int(wPt * scale), h = Int(hPt * scale)
    guard w > 0, h > 0, w * h < 120_000_000,
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: scale, y: scale)
    page.draw(with: .mediaBox, to: ctx)
    return ctx.makeImage()
}

func cmdPDFRender(_ args: Args) -> Never {
    guard args.positional.count >= 2 else { fail("INVALID_ARGUMENT", "usage: pdf-render <pdf> <outdir> --pages 1,2 --dpi 200") }
    let doc = openPDF(args.positional[0])
    let outDir = args.positional[1]
    let dpi = Double(args.options["dpi"] ?? "200") ?? 200
    let pageList = (args.options["pages"] ?? "").split(separator: ",").compactMap { Int($0) }
    var results: [[String: Any]] = []
    var allOK = true
    for n in pageList {
        guard n >= 1, n <= doc.pageCount, let page = doc.page(at: n - 1), let img = renderPage(page, dpi: dpi) else {
            results.append(["index": n, "ok": false, "error": "render failed"]); allOK = false; continue
        }
        let out = (outDir as NSString).appendingPathComponent(String(format: "page-%05d.png", n))
        do {
            try writePNG(img, to: out)
            results.append(["index": n, "ok": true, "path": out, "width": img.width, "height": img.height, "ink_ratio": inkRatio(img)])
        } catch {
            results.append(["index": n, "ok": false, "error": error.localizedDescription]); allOK = false
        }
    }
    emit(["ok": allOK, "page_count": doc.pageCount, "results": results], exit: allOK ? 0 : 3)
}

// MARK: - 图片裁剪/缩放（证据图）

func cmdImageCrop(_ args: Args) -> Never {
    guard args.positional.count >= 2 else { fail("INVALID_ARGUMENT", "usage: image-crop <in> <out> --box x,y,w,h --max-edge 1600") }
    do {
        var img = try loadCGImage(args.positional[0])
        if let box = args.options["box"] {
            let v = box.split(separator: ",").compactMap { Double($0) }
            if v.count == 4 {
                let r = CGRect(x: v[0] * Double(img.width), y: v[1] * Double(img.height),
                               width: v[2] * Double(img.width), height: v[3] * Double(img.height)).integral
                if let c = img.cropping(to: r) { img = c }
            }
        }
        let maxEdge = Double(args.options["max-edge"] ?? "1600") ?? 1600
        let s = min(1.0, maxEdge / Double(max(img.width, img.height)))
        if s < 1.0 {
            let w = Int(Double(img.width) * s), h = Int(Double(img.height) * s)
            if let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                   space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) {
                ctx.interpolationQuality = .high
                ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
                if let r = ctx.makeImage() { img = r }
            }
        }
        try writePNG(img, to: args.positional[1])
        emit(["ok": true, "path": args.positional[1], "width": img.width, "height": img.height])
    } catch {
        fail("IMAGE_ERROR", error.localizedDescription)
    }
}

// MARK: - 人工确认（Touch ID / 登录密码）

func evaluate(_ ctx: LAContext, _ policy: LAPolicy, _ reason: String) -> (Bool, LAError.Code?, String) {
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    var code: LAError.Code?
    var msg = ""
    ctx.evaluatePolicy(policy, localizedReason: reason) { success, e in
        ok = success
        if let le = e as? LAError { code = le.code }
        msg = e?.localizedDescription ?? ""
        sem.signal()
    }
    // 留出主运行循环以显示系统对话框
    while sem.wait(timeout: .now() + 0.05) == .timedOut {
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
    }
    return (ok, code, msg)
}

func biometryStatus() -> [String: Any] {
    let ctx = LAContext()
    var err: NSError?
    let ok = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err)
    let type: String
    switch ctx.biometryType {
    case .touchID: type = "touchid"
    case .none: type = "none"
    default: type = "other"
    }
    return ["available": ok, "hardware": type, "reason": err?.localizedDescription ?? ""]
}

/// 优先 Touch ID；不可用、用户选择“使用密码”或指纹失败时，回退到登录密码（系统认证）。
func cmdConfirm(_ args: Args) -> Never {
    let reason = args.options["reason"] ?? "批准提交公文意见"
    let bio = biometryStatus()
    if (bio["available"] as? Bool) == true {
        let ctx = LAContext()
        ctx.localizedFallbackTitle = "使用密码"
        let (ok, code, msg) = evaluate(ctx, .deviceOwnerAuthenticationWithBiometrics, reason)
        if ok { emit(["ok": true, "method": "touchid"]) }
        if code == .userCancel || code == .systemCancel || code == .appCancel { fail("DENIED", msg.isEmpty ? "用户取消" : msg, exit: 1) }
        // userFallback / biometryLockout / authenticationFailed 等 → 回退密码
    }
    let ctx = LAContext()
    var err: NSError?
    guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
        fail("UNAVAILABLE", err?.localizedDescription ?? "authentication unavailable", exit: 4)
    }
    let (ok, _, msg) = evaluate(ctx, .deviceOwnerAuthentication, reason)
    if ok { emit(["ok": true, "method": "password", "touchid": bio]) }
    fail("DENIED", msg.isEmpty ? "authentication denied" : msg, exit: 1)
}

func cmdAuthInfo() -> Never {
    emit(["ok": true, "touchid": biometryStatus()])
}

// MARK: - main

var argv = Array(CommandLine.arguments.dropFirst())
guard let cmd = argv.first else { fail("INVALID_ARGUMENT", "usage: oa-helper <ocr|pdf-text|pdf-render|image-crop|confirm|version>") }
argv.removeFirst()
let parsed = Args(argv)
switch cmd {
case "version": emit(["ok": true])
case "ocr": cmdOCR(parsed)
case "pdf-text": cmdPDFText(parsed)
case "pdf-render": cmdPDFRender(parsed)
case "image-crop": cmdImageCrop(parsed)
case "auth-info": cmdAuthInfo()
case "confirm":
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    cmdConfirm(parsed)
default: fail("INVALID_ARGUMENT", "unknown command \(cmd)")
}
