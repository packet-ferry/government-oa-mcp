import SwiftUI

enum OATheme: String, CaseIterable, Identifiable, Sendable {
    case frost
    case sage
    case dark

    static let storageKey = "oa_theme"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .frost: return "晴空蓝"
        case .sage: return "温润青黛"
        case .dark: return "静谧深色"
        }
    }

    var shortLabel: String {
        switch self {
        case .frost: return "晴空蓝"
        case .sage: return "青黛"
        case .dark: return "深色"
        }
    }

    var settingsTitle: String {
        switch self {
        case .frost: return "晴空蓝（默认）"
        case .sage: return "温润青黛"
        case .dark: return "静谧深色"
        }
    }

    var settingsSubtitle: String {
        switch self {
        case .frost: return "清爽瓷白底色 + 现代靛蓝强调"
        case .sage: return "自然雾白 + 护眼墨绿青黛"
        case .dark: return "深灰炭黑 + 柔和玻璃层次"
        }
    }

    var switchToastMessage: String {
        "已切换至「\(displayName)」配色"
    }

    var colorScheme: ColorScheme {
        switch self {
        case .frost, .sage: return .light
        case .dark: return .dark
        }
    }

    var tokens: OAThemeTokens {
        OAThemeTokens.tokens(for: self)
    }

    static func load(from defaults: UserDefaults = .standard) -> OATheme {
        guard let raw = defaults.string(forKey: storageKey),
              let theme = OATheme(rawValue: raw) else {
            return .frost
        }
        return theme
    }

    func save(to defaults: UserDefaults = .standard) {
        defaults.set(rawValue, forKey: Self.storageKey)
    }
}

struct OAShadowToken: Sendable {
    let color: Color
    let radius: CGFloat
    let x: CGFloat
    let y: CGFloat
}

struct OAThemeTokens: Sendable {
    let theme: OATheme

    // 24 exact CSS design tokens from web/styles/tokens.css
    let bg: Color
    let surface: Color
    let surface2: Color
    let hover: Color
    let fg: Color
    let fg2: Color
    let muted: Color
    let line: Color
    let lineSubtle: Color

    let accent: Color
    let accentHover: Color
    let accentFg: Color
    let accentSoft: Color
    let accentRing: Color
    let gradStart: Color
    let gradEnd: Color

    let ok: Color
    let okSoft: Color
    let warn: Color
    let warnSoft: Color
    let bad: Color
    let badSoft: Color

    let glass: Color
    let backdrop: Color

    // Radii
    let radiusSm: CGFloat = 8
    let radiusMd: CGFloat = 12
    let radiusLg: CGFloat = 14
    let radiusModal: CGFloat = 16

    // Shadows
    let shadowSm: OAShadowToken
    let shadowMd: OAShadowToken
    let shadowLg: OAShadowToken

    // Swatch hex metadata for settings cards & unit verification
    let bgHex: String
    let surfaceHex: String
    let accentHex: String

    var gradient: LinearGradient {
        LinearGradient(
            colors: [gradStart, gradEnd],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
    }

    static func tokens(for theme: OATheme) -> OAThemeTokens {
        switch theme {
        case .frost:
            return OAThemeTokens(
                theme: .frost,
                bg: Color(oaHex: 0xF5F7FB),
                surface: Color(oaHex: 0xFFFFFF),
                surface2: Color(oaHex: 0xF8FAFC),
                hover: Color(oaHex: 0xF1F5F9),
                fg: Color(oaHex: 0x0F172A),
                fg2: Color(oaHex: 0x334155),
                muted: Color(oaHex: 0x64748B),
                line: Color(oaHex: 0xE2E8F0),
                lineSubtle: Color(oaHex: 0xEDF2F7),
                accent: Color(oaHex: 0x2563EB),
                accentHover: Color(oaHex: 0x1D4ED8),
                accentFg: Color(oaHex: 0xFFFFFF),
                accentSoft: Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255, opacity: 0.10),
                accentRing: Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255, opacity: 0.22),
                gradStart: Color(oaHex: 0x2563EB),
                gradEnd: Color(oaHex: 0x4F46E5),
                ok: Color(oaHex: 0x059669),
                okSoft: Color(red: 5 / 255, green: 150 / 255, blue: 105 / 255, opacity: 0.11),
                warn: Color(oaHex: 0xD97706),
                warnSoft: Color(red: 217 / 255, green: 119 / 255, blue: 6 / 255, opacity: 0.12),
                bad: Color(oaHex: 0xE11D48),
                badSoft: Color(red: 225 / 255, green: 29 / 255, blue: 72 / 255, opacity: 0.10),
                glass: Color(red: 1, green: 1, blue: 1, opacity: 0.86),
                backdrop: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.44),
                shadowSm: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.04), radius: 3, x: 0, y: 1),
                shadowMd: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.07), radius: 12, x: 0, y: 4),
                shadowLg: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.16), radius: 24, x: 0, y: 10),
                bgHex: "#f5f7fb",
                surfaceHex: "#ffffff",
                accentHex: "#2563eb"
            )
        case .sage:
            return OAThemeTokens(
                theme: .sage,
                bg: Color(oaHex: 0xF4F7F6),
                surface: Color(oaHex: 0xFFFFFF),
                surface2: Color(oaHex: 0xF7FAF9),
                hover: Color(oaHex: 0xEDF3F1),
                fg: Color(oaHex: 0x10211D),
                fg2: Color(oaHex: 0x2F453F),
                muted: Color(oaHex: 0x5D736D),
                line: Color(oaHex: 0xDCE6E3),
                lineSubtle: Color(oaHex: 0xE9F0EE),
                accent: Color(oaHex: 0x0F766E),
                accentHover: Color(oaHex: 0x0D5E58),
                accentFg: Color(oaHex: 0xFFFFFF),
                accentSoft: Color(red: 15 / 255, green: 118 / 255, blue: 110 / 255, opacity: 0.10),
                accentRing: Color(red: 15 / 255, green: 118 / 255, blue: 110 / 255, opacity: 0.22),
                gradStart: Color(oaHex: 0x0F766E),
                gradEnd: Color(oaHex: 0x059669),
                ok: Color(oaHex: 0x059669),
                okSoft: Color(red: 5 / 255, green: 150 / 255, blue: 105 / 255, opacity: 0.11),
                warn: Color(oaHex: 0xC27803),
                warnSoft: Color(red: 194 / 255, green: 120 / 255, blue: 3 / 255, opacity: 0.12),
                bad: Color(oaHex: 0xDC2626),
                badSoft: Color(red: 220 / 255, green: 38 / 255, blue: 38 / 255, opacity: 0.10),
                glass: Color(red: 1, green: 1, blue: 1, opacity: 0.88),
                backdrop: Color(red: 16 / 255, green: 33 / 255, blue: 29 / 255, opacity: 0.44),
                shadowSm: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.04), radius: 3, x: 0, y: 1),
                shadowMd: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.07), radius: 12, x: 0, y: 4),
                shadowLg: OAShadowToken(color: Color(red: 15 / 255, green: 23 / 255, blue: 42 / 255, opacity: 0.16), radius: 24, x: 0, y: 10),
                bgHex: "#f4f7f6",
                surfaceHex: "#ffffff",
                accentHex: "#0f766e"
            )
        case .dark:
            return OAThemeTokens(
                theme: .dark,
                bg: Color(oaHex: 0x0B0E14),
                surface: Color(oaHex: 0x131722),
                surface2: Color(oaHex: 0x181E2C),
                hover: Color(oaHex: 0x1F2637),
                fg: Color(oaHex: 0xF1F5F9),
                fg2: Color(oaHex: 0xCBD5E1),
                muted: Color(oaHex: 0x8B9BB4),
                line: Color(red: 1, green: 1, blue: 1, opacity: 0.095),
                lineSubtle: Color(red: 1, green: 1, blue: 1, opacity: 0.055),
                accent: Color(oaHex: 0x3B82F6),
                accentHover: Color(oaHex: 0x60A5FA),
                accentFg: Color(oaHex: 0xFFFFFF),
                accentSoft: Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255, opacity: 0.16),
                accentRing: Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255, opacity: 0.30),
                gradStart: Color(oaHex: 0x3B82F6),
                gradEnd: Color(oaHex: 0x6366F1),
                ok: Color(oaHex: 0x34D399),
                okSoft: Color(red: 52 / 255, green: 211 / 255, blue: 153 / 255, opacity: 0.15),
                warn: Color(oaHex: 0xFBBF24),
                warnSoft: Color(red: 251 / 255, green: 191 / 255, blue: 36 / 255, opacity: 0.15),
                bad: Color(oaHex: 0xFB7185),
                badSoft: Color(red: 251 / 255, green: 113 / 255, blue: 133 / 255, opacity: 0.16),
                glass: Color(red: 19 / 255, green: 23 / 255, blue: 34 / 255, opacity: 0.84),
                backdrop: Color(red: 4 / 255, green: 6 / 255, blue: 12 / 255, opacity: 0.64),
                shadowSm: OAShadowToken(color: Color.black.opacity(0.28), radius: 2, x: 0, y: 1),
                shadowMd: OAShadowToken(color: Color.black.opacity(0.38), radius: 13, x: 0, y: 5),
                shadowLg: OAShadowToken(color: Color.black.opacity(0.64), radius: 28, x: 0, y: 12),
                bgHex: "#0b0e14",
                surfaceHex: "#131722",
                accentHex: "#3b82f6"
            )
        }
    }
}

enum OATypography {
    static let body = Font.system(size: 14.5, weight: .regular)
    static let small = Font.system(size: 13, weight: .regular)
    static let meta = Font.system(size: 12, weight: .regular)
    static let cardTitle = Font.system(size: 15.5, weight: .semibold)
    static let sectionTitle = Font.system(size: 18, weight: .semibold)
    static let kpi = Font.system(size: 26, weight: .bold)
    static let mono = Font.system(size: 12.5, weight: .regular, design: .monospaced)
}

extension Animation {
    static var oaFadeUp: Animation {
        .easeOut(duration: 0.18)
    }

    static var oaInteractive: Animation {
        .easeInOut(duration: 0.15)
    }
}

extension AnyTransition {
    static var oaFadeUp: AnyTransition {
        .asymmetric(
            insertion: .opacity.combined(with: .offset(y: 6)),
            removal: .opacity
        )
    }
}

private struct OAThemeKey: EnvironmentKey {
    static let defaultValue: OATheme = .frost
}

private struct OATokensKey: EnvironmentKey {
    static let defaultValue: OAThemeTokens = OATheme.frost.tokens
}

extension EnvironmentValues {
    var oaTheme: OATheme {
        get { self[OAThemeKey.self] }
        set { self[OAThemeKey.self] = newValue }
    }

    var oaTokens: OAThemeTokens {
        get { self[OATokensKey.self] }
        set { self[OATokensKey.self] = newValue }
    }
}

extension Color {
    init(oaHex hex: UInt32, opacity: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, opacity: opacity)
    }
}

extension View {
    func oaShadow(_ token: OAShadowToken) -> some View {
        shadow(color: token.color, radius: token.radius, x: token.x, y: token.y)
    }
}
