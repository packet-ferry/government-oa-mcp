import SwiftUI
import UIKit
import XCTest
@testable import GongwenIOS

@MainActor
final class ThemeTests: XCTestCase {
    private func makeFixture() -> (suiteName: String, defaults: UserDefaults, cacheDir: URL) {
        let suiteName = "ThemeTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-theme-tests-\(UUID().uuidString)", isDirectory: true)
        return (suiteName, defaults, cacheDir)
    }

    private func assertColor(
        _ color: Color,
        hex: UInt32,
        alpha: Double = 1.0,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        XCTAssertTrue(UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a), file: file, line: line)
        let expR = Double((hex >> 16) & 0xFF) / 255.0
        let expG = Double((hex >> 8) & 0xFF) / 255.0
        let expB = Double(hex & 0xFF) / 255.0
        XCTAssertEqual(Double(r), expR, accuracy: 0.005, file: file, line: line)
        XCTAssertEqual(Double(g), expG, accuracy: 0.005, file: file, line: line)
        XCTAssertEqual(Double(b), expB, accuracy: 0.005, file: file, line: line)
        XCTAssertEqual(Double(a), alpha, accuracy: 0.005, file: file, line: line)
    }

    func testThreeThemesTokensColorSchemeAndStoragePersistence() {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        XCTAssertEqual(OATheme.allCases, [.frost, .sage, .dark])
        XCTAssertEqual(OATheme.storageKey, "oa_theme")
        XCTAssertEqual(OATheme.load(from: defaults), .frost)

        XCTAssertEqual(OATheme.frost.displayName, "晴空蓝")
        XCTAssertEqual(OATheme.sage.displayName, "温润青黛")
        XCTAssertEqual(OATheme.dark.displayName, "静谧深色")

        XCTAssertEqual(OATheme.frost.shortLabel, "晴空蓝")
        XCTAssertEqual(OATheme.sage.shortLabel, "青黛")
        XCTAssertEqual(OATheme.dark.shortLabel, "深色")

        XCTAssertEqual(OATheme.frost.settingsTitle, "晴空蓝（默认）")
        XCTAssertEqual(OATheme.sage.settingsTitle, "温润青黛")
        XCTAssertEqual(OATheme.dark.settingsTitle, "静谧深色")
        XCTAssertFalse(OATheme.frost.settingsSubtitle.isEmpty)
        XCTAssertFalse(OATheme.sage.settingsSubtitle.isEmpty)
        XCTAssertFalse(OATheme.dark.settingsSubtitle.isEmpty)

        XCTAssertEqual(OATheme.frost.colorScheme, .light)
        XCTAssertEqual(OATheme.sage.colorScheme, .light)
        XCTAssertEqual(OATheme.dark.colorScheme, .dark)

        XCTAssertEqual(OATheme.frost.tokens.bgHex, "#f5f7fb")
        XCTAssertEqual(OATheme.frost.tokens.surfaceHex, "#ffffff")
        XCTAssertEqual(OATheme.frost.tokens.accentHex, "#2563eb")
        XCTAssertEqual(OATheme.sage.tokens.bgHex, "#f4f7f6")
        XCTAssertEqual(OATheme.sage.tokens.surfaceHex, "#ffffff")
        XCTAssertEqual(OATheme.sage.tokens.accentHex, "#0f766e")
        XCTAssertEqual(OATheme.dark.tokens.bgHex, "#0b0e14")
        XCTAssertEqual(OATheme.dark.tokens.surfaceHex, "#131722")
        XCTAssertEqual(OATheme.dark.tokens.accentHex, "#3b82f6")

        XCTAssertEqual(OATheme.frost.tokens.radiusSm, 8)
        XCTAssertEqual(OATheme.frost.tokens.radiusMd, 12)
        XCTAssertEqual(OATheme.frost.tokens.radiusLg, 14)
        XCTAssertEqual(OATheme.frost.tokens.radiusModal, 16)

        OATheme.sage.save(to: defaults)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "sage")
        XCTAssertEqual(OATheme.load(from: defaults), .sage)

        defaults.set("invalid_theme", forKey: "oa_theme")
        XCTAssertEqual(OATheme.load(from: defaults), .frost)
    }

    func testAll24ColorTokensAndShadowsAcrossAllThreeThemes() {
        let frost = OATheme.frost.tokens
        assertColor(frost.bg, hex: 0xF5F7FB)
        assertColor(frost.surface, hex: 0xFFFFFF)
        assertColor(frost.surface2, hex: 0xF8FAFC)
        assertColor(frost.hover, hex: 0xF1F5F9)
        assertColor(frost.fg, hex: 0x0F172A)
        assertColor(frost.fg2, hex: 0x334155)
        assertColor(frost.muted, hex: 0x64748B)
        assertColor(frost.line, hex: 0xE2E8F0)
        assertColor(frost.lineSubtle, hex: 0xEDF2F7)
        assertColor(frost.accent, hex: 0x2563EB)
        assertColor(frost.accentHover, hex: 0x1D4ED8)
        assertColor(frost.accentFg, hex: 0xFFFFFF)
        assertColor(frost.accentSoft, hex: 0x2563EB, alpha: 0.10)
        assertColor(frost.accentRing, hex: 0x2563EB, alpha: 0.22)
        assertColor(frost.gradStart, hex: 0x2563EB)
        assertColor(frost.gradEnd, hex: 0x4F46E5)
        assertColor(frost.ok, hex: 0x059669)
        assertColor(frost.okSoft, hex: 0x059669, alpha: 0.11)
        assertColor(frost.warn, hex: 0xD97706)
        assertColor(frost.warnSoft, hex: 0xD97706, alpha: 0.12)
        assertColor(frost.bad, hex: 0xE11D48)
        assertColor(frost.badSoft, hex: 0xE11D48, alpha: 0.10)
        assertColor(frost.glass, hex: 0xFFFFFF, alpha: 0.86)
        assertColor(frost.backdrop, hex: 0x0F172A, alpha: 0.44)
        XCTAssertEqual(frost.shadowSm.radius, 3)
        XCTAssertEqual(frost.shadowSm.y, 1)
        XCTAssertEqual(frost.shadowMd.radius, 12)
        XCTAssertEqual(frost.shadowMd.y, 4)
        XCTAssertEqual(frost.shadowLg.radius, 24)
        XCTAssertEqual(frost.shadowLg.y, 10)

        let sage = OATheme.sage.tokens
        assertColor(sage.bg, hex: 0xF4F7F6)
        assertColor(sage.surface, hex: 0xFFFFFF)
        assertColor(sage.surface2, hex: 0xF7FAF9)
        assertColor(sage.hover, hex: 0xEDF3F1)
        assertColor(sage.fg, hex: 0x10211D)
        assertColor(sage.fg2, hex: 0x2F453F)
        assertColor(sage.muted, hex: 0x5D736D)
        assertColor(sage.line, hex: 0xDCE6E3)
        assertColor(sage.lineSubtle, hex: 0xE9F0EE)
        assertColor(sage.accent, hex: 0x0F766E)
        assertColor(sage.accentHover, hex: 0x0D5E58)
        assertColor(sage.accentFg, hex: 0xFFFFFF)
        assertColor(sage.accentSoft, hex: 0x0F766E, alpha: 0.10)
        assertColor(sage.accentRing, hex: 0x0F766E, alpha: 0.22)
        assertColor(sage.gradStart, hex: 0x0F766E)
        assertColor(sage.gradEnd, hex: 0x059669)
        assertColor(sage.ok, hex: 0x059669)
        assertColor(sage.okSoft, hex: 0x059669, alpha: 0.11)
        assertColor(sage.warn, hex: 0xC27803)
        assertColor(sage.warnSoft, hex: 0xC27803, alpha: 0.12)
        assertColor(sage.bad, hex: 0xDC2626)
        assertColor(sage.badSoft, hex: 0xDC2626, alpha: 0.10)
        assertColor(sage.glass, hex: 0xFFFFFF, alpha: 0.88)
        assertColor(sage.backdrop, hex: 0x10211D, alpha: 0.44)
        XCTAssertEqual(sage.shadowSm.radius, 3)
        XCTAssertEqual(sage.shadowMd.radius, 12)
        XCTAssertEqual(sage.shadowLg.radius, 24)

        let dark = OATheme.dark.tokens
        assertColor(dark.bg, hex: 0x0B0E14)
        assertColor(dark.surface, hex: 0x131722)
        assertColor(dark.surface2, hex: 0x181E2C)
        assertColor(dark.hover, hex: 0x1F2637)
        assertColor(dark.fg, hex: 0xF1F5F9)
        assertColor(dark.fg2, hex: 0xCBD5E1)
        assertColor(dark.muted, hex: 0x8B9BB4)
        assertColor(dark.line, hex: 0xFFFFFF, alpha: 0.095)
        assertColor(dark.lineSubtle, hex: 0xFFFFFF, alpha: 0.055)
        assertColor(dark.accent, hex: 0x3B82F6)
        assertColor(dark.accentHover, hex: 0x60A5FA)
        assertColor(dark.accentFg, hex: 0xFFFFFF)
        assertColor(dark.accentSoft, hex: 0x3B82F6, alpha: 0.16)
        assertColor(dark.accentRing, hex: 0x3B82F6, alpha: 0.30)
        assertColor(dark.gradStart, hex: 0x3B82F6)
        assertColor(dark.gradEnd, hex: 0x6366F1)
        assertColor(dark.ok, hex: 0x34D399)
        assertColor(dark.okSoft, hex: 0x34D399, alpha: 0.15)
        assertColor(dark.warn, hex: 0xFBBF24)
        assertColor(dark.warnSoft, hex: 0xFBBF24, alpha: 0.15)
        assertColor(dark.bad, hex: 0xFB7185)
        assertColor(dark.badSoft, hex: 0xFB7185, alpha: 0.16)
        assertColor(dark.glass, hex: 0x131722, alpha: 0.84)
        assertColor(dark.backdrop, hex: 0x04060C, alpha: 0.64)
        XCTAssertEqual(dark.shadowSm.radius, 2)
        XCTAssertEqual(dark.shadowMd.radius, 13)
        XCTAssertEqual(dark.shadowLg.radius, 28)
    }

    func testAppModelSetThemePersistsAndEmitsSwitchToast() {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let model = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { model.stop() }
        XCTAssertEqual(model.theme, .frost)

        model.setTheme(.sage, showToast: false)
        XCTAssertEqual(model.theme, .sage)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "sage")
        XCTAssertTrue(model.toasts.isEmpty)

        model.setTheme(.dark)
        XCTAssertEqual(model.theme, .dark)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "dark")
        XCTAssertEqual(model.toasts.last?.message, "已切换至「静谧深色」配色")
        XCTAssertEqual(model.toasts.last?.tone, .info)

        let reloaded = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { reloaded.stop() }
        XCTAssertEqual(reloaded.theme, .dark)
    }
}
