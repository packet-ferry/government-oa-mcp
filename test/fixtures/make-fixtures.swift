// 测试夹具生成（仅测试用，内容为虚构脱敏文字）：
//   text.pdf    3 页带文字层
//   scan.pdf    2 页纯图片（模拟扫描件）
//   mixed.pdf   第1页文字层、第2页扫描图、第3页空白
//   scan.png    一张含中文的图片
import AppKit
import CoreText
import Foundation

let outDir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "."
let A4 = CGRect(x: 0, y: 0, width: 595, height: 842)

func drawText(_ ctx: CGContext, _ lines: [String], size: CGFloat = 16) {
    let font = CTFontCreateWithName("PingFang SC" as CFString, size, nil)
    var y = A4.height - 80
    for line in lines {
        let attr = NSAttributedString(string: line, attributes: [.font: font, .foregroundColor: NSColor.black])
        let ctLine = CTLineCreateWithAttributedString(attr)
        ctx.textPosition = CGPoint(x: 60, y: y)
        CTLineDraw(ctLine, ctx)
        y -= size * 1.8
    }
}

func textImage(_ lines: [String], scale: CGFloat = 2) -> CGImage {
    let w = Int(A4.width * scale), h = Int(A4.height * scale)
    let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: scale, y: scale)
    drawText(ctx, lines)
    return ctx.makeImage()!
}

func makePDF(_ name: String, _ pages: [(kind: String, lines: [String])]) {
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(name) as CFURL
    var box = A4
    let ctx = CGContext(url, mediaBox: &box, nil)!
    for p in pages {
        ctx.beginPDFPage(nil)
        switch p.kind {
        case "text": drawText(ctx, p.lines)
        case "scan": ctx.draw(textImage(p.lines), in: A4)
        default: break // blank
        }
        ctx.endPDFPage()
    }
    ctx.closePDF()
}

let p1 = ["测试市住房和城乡建设局文件", "关于开展物业服务质量专项检查的通知", "各相关单位：", "请物业服务中心于2026年10月31日前完成辖区小区检查，", "并报送检查台账。村镇办配合做好农村房屋安全排查。"]
let p2 = ["第二页：工作要求", "一、提高认识，压实责任。", "二、房管所负责公房安全巡查，建立问题清单。", "三、按时报送，联系人：张三（虚构）。"]
let p3 = ["第三页：附则", "本通知自印发之日起施行。", "测试市住房和城乡建设局", "2026年10月10日"]

makePDF("text.pdf", [("text", p1), ("text", p2), ("text", p3)])
makePDF("scan.pdf", [("scan", p1), ("scan", p2)])
makePDF("mixed.pdf", [("text", p1), ("scan", p2), ("blank", [])])

let img = textImage(p2)
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outDir).appendingPathComponent("scan.png") as CFURL, "public.png" as CFString, 1, nil)!
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
print("fixtures written to \(outDir)")
