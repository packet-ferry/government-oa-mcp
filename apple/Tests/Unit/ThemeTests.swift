import SwiftUI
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

        XCTAssertEqual(OATheme.frost.colorScheme, .light)
        XCTAssertEqual(OATheme.sage.colorScheme, .light)
        XCTAssertEqual(OATheme.dark.colorScheme, .dark)

        XCTAssertEqual(OATheme.frost.tokens.bgHex, "#f5f7fb")
        XCTAssertEqual(OATheme.frost.tokens.accentHex, "#2563eb")
        XCTAssertEqual(OATheme.sage.tokens.bgHex, "#f4f7f6")
        XCTAssertEqual(OATheme.sage.tokens.accentHex, "#0f766e")
        XCTAssertEqual(OATheme.dark.tokens.bgHex, "#0b0e14")
        XCTAssertEqual(OATheme.dark.tokens.accentHex, "#3b82f6")

        XCTAssertEqual(OATheme.frost.tokens.radiusSm, 8)
        XCTAssertEqual(OATheme.frost.tokens.radiusMd, 12)
        XCTAssertEqual(OATheme.frost.tokens.radiusLg, 14)

        OATheme.sage.save(to: defaults)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "sage")
        XCTAssertEqual(OATheme.load(from: defaults), .sage)

        defaults.set("invalid_theme", forKey: "oa_theme")
        XCTAssertEqual(OATheme.load(from: defaults), .frost)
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

        model.setTheme(.sage)
        XCTAssertEqual(model.theme, .sage)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "sage")
        XCTAssertEqual(model.toasts.last?.message, "已切换至「温润青黛」配色")
        XCTAssertEqual(model.toasts.last?.tone, .info)

        model.setTheme(.dark)
        XCTAssertEqual(model.theme, .dark)
        XCTAssertEqual(defaults.string(forKey: "oa_theme"), "dark")
        XCTAssertEqual(model.toasts.last?.message, "已切换至「静谧深色」配色")

        let reloaded = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { reloaded.stop() }
        XCTAssertEqual(reloaded.theme, .dark)
    }
}
