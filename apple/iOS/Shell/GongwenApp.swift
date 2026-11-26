import SwiftUI
import UserNotifications

@MainActor
final class PushDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static weak var model: AppModel?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let env = ProcessInfo.processInfo.environment
        let args = ProcessInfo.processInfo.arguments
        let isTest = env["XCTestConfigurationFilePath"] != nil
            || args.contains("-UITestMockMode")
            || args.contains("-MockUnpaired")
            || !MockScenario.parse(arguments: args).isEmpty
        if !isTest {
            UNUserNotificationCenter.current().delegate = self
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in
            PushDelegate.model?.didRegister(token: deviceToken)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let kind = response.notification.request.content.userInfo["kind"] as? String
        let id = response.notification.request.content.userInfo["id"] as? String
        Task { @MainActor in
            PushDelegate.model?.handlePush(["kind": kind ?? "", "id": id ?? ""])
        }
        completionHandler()
    }
}

@main
struct GongwenApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var delegate
    @StateObject private var model: AppModel

    private let isRunningUnitTests: Bool

    init() {
        let isTestHost = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        self.isRunningUnitTests = isTestHost
        if isTestHost {
            _model = StateObject(wrappedValue: MockEnvironment.makeAppModel(
                arguments: ["-UITestMockMode", "-SkipBiometricLock", "-ResetMockState"]
            ))
        } else {
            _model = StateObject(wrappedValue: MockEnvironment.makeAppModelIfRequested() ?? AppModel())
        }
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if isRunningUnitTests {
                    Color.clear
                } else if model.paired {
                    AssistantLockView {
                        MainShellView()
                    }
                } else {
                    PairingView()
                }
            }
            .environmentObject(model)
            .environment(\.oaTheme, model.theme)
            .environment(\.oaTokens, model.theme.tokens)
            .preferredColorScheme(model.theme.colorScheme)
            .tint(model.theme.tokens.accent)
            .onAppear {
                guard !isRunningUnitTests else { return }
                if !model.isMockMode {
                    PushDelegate.model = model
                }
            }
        }
    }
}
