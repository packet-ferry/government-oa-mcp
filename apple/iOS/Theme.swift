// 党政风配色：深红、金线、纸色底；标题宋体、意见楷体（系统自带字体）。
import SwiftUI

enum Theme {
    static let red = Color(red: 0.651, green: 0.106, blue: 0.106)
    static let deepRed = Color(red: 0.549, green: 0.082, blue: 0.082)
    static let gold = Color(red: 0.788, green: 0.643, blue: 0.361)
    static let paper = Color(light: Color(red: 0.984, green: 0.973, blue: 0.945), dark: Color(red: 0.10, green: 0.086, blue: 0.078))
    static let card = Color(light: Color(red: 1.0, green: 0.992, blue: 0.973), dark: Color(red: 0.141, green: 0.118, blue: 0.106))
    static let ok = Color(red: 0.184, green: 0.435, blue: 0.227)
    static let warn = Color(red: 0.63, green: 0.36, blue: 0.0)

    static func title(_ size: CGFloat = 17) -> Font { .custom("Songti SC", size: size).weight(.bold) }
    static func opinion(_ size: CGFloat = 17) -> Font { .custom("Kaiti SC", size: size) }
}

extension Color {
    init(light: Color, dark: Color) {
        self.init(UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : UIColor(light) })
    }
}

struct Badge: View {
    let text: String
    var color: Color = Theme.red
    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .foregroundStyle(color)
            .overlay(RoundedRectangle(cornerRadius: 3).stroke(color, lineWidth: 1))
    }
}

func statusColor(_ s: String) -> Color {
    switch s {
    case "ready": return Theme.red
    case "submitted": return Theme.ok
    case "unknown", "reviewing", "submitting", "queued": return Theme.warn
    default: return .secondary
    }
}
