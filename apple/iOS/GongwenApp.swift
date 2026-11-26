// iOS App 入口：未配对时显示配对页；已配对时三个页签（批阅、督办、我的）。
import SwiftUI
import UserNotifications

final class PushDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static var model: AppModel?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushDelegate.model?.didRegister(token: deviceToken) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound, .list])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let kind = response.notification.request.content.userInfo["kind"] as? String
        let id = response.notification.request.content.userInfo["id"] as? String
        Task { @MainActor in PushDelegate.model?.handlePush(["kind": kind ?? "", "id": id ?? ""]) }
        completionHandler()
    }
}

@main
struct GongwenApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var delegate
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            Group {
                if model.paired {
                    AssistantLockView { MainTabs() }
                } else {
                    PairingView()
                }
            }
            .environmentObject(model)
            .tint(Theme.red)
            .onAppear {
                PushDelegate.model = model
                model.start()
            }
        }
    }
}

struct MainTabs: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        TabView(selection: $model.tab) {
            NavigationStack { BatchView() }
                .tabItem { Label("批阅", systemImage: "doc.text") }
                .tag(0)
            NavigationStack { TasksView() }
                .tabItem { Label("督办", systemImage: "checklist") }
                .badge((model.me?.reminders.overdue ?? 0) + (model.me?.reminders.soon ?? 0))
                .tag(1)
            NavigationStack { ContentInboxView() }
                .tabItem { Label("助理", systemImage: "tray.full") }
                .tag(3)
            NavigationStack { MeView() }
                .tabItem { Label("我的", systemImage: "person.crop.circle") }
                .tag(2)
        }
        .sheet(isPresented: $model.showLogin) { LoginView() }
    }
}
