// 全局状态：配对、当前批次与卡片、督办、事件流、推送跳转、登录面板。
import Foundation
import SwiftUI
import UserNotifications

@MainActor
final class AppModel: ObservableObject {
    @Published var paired = APIClient.shared.isPaired
    @Published var me: MeInfo?
    @Published var batches: [BatchInfo] = []
    @Published var running: String?
    @Published var currentBatch: BatchDetail?
    @Published var tasks: [TaskRow] = []
    @Published var units: [String] = []
    @Published var error: String?
    @Published var toast: String?
    @Published var showLogin = false
    @Published var tab = 0
    @Published var openCardId: String?

    private let api = APIClient.shared
    private var eventTask: Task<Void, Never>?

    func start() {
        guard paired else { return }
        Task { await refreshAll() }
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.listen()
                try? await Task.sleep(for: .seconds(5))
            }
        }
        registerPush()
    }

    func refreshAll() async {
        await run {
            self.me = try await self.api.me()
            let b = try await self.api.batches()
            self.batches = b.batches
            self.running = b.running
            if let id = self.currentBatch?.batch.batch_id ?? b.running ?? b.batches.first?.batch_id { self.currentBatch = try await self.api.batch(id) }
        }
    }

    func loadBatch(_ id: String) async { await run { self.currentBatch = try await self.api.batch(id) } }

    func loadTasks(_ status: String = "open") async {
        await run {
            let r = try await self.api.tasks(status: status)
            self.tasks = r.tasks
            self.units = r.units
        }
    }

    /// 分管单位列表（归档编辑时快速选择责任单位用），未取到时顺带拉一次督办台账
    func ensureUnits() async {
        guard units.isEmpty, let r = try? await api.tasks(status: "open") else { return }
        units = r.units
    }

    /// 统一处理错误：登录失效时弹出登录面板
    func run(_ f: @escaping () async throws -> Void) async {
        do {
            try await f()
            error = nil
        } catch let e as APIError where e.isLoginRequired {
            showLogin = true
            error = e.localizedDescription
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func listen() async {
        guard let s = try? api.events() else { return }
        do {
            for try await e in s {
                switch e.type {
                case "login_required": showLogin = true
                case "card", "batch", "submitted":
                    if let id = currentBatch?.batch.batch_id, e.batch_id == nil || e.batch_id == id { await loadBatch(id) }
                    if e.type == "batch" { await refreshAll() }
                default: break
                }
            }
        } catch {}
    }

    // MARK: 推送
    func registerPush() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { ok, _ in
            if ok { DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() } }
        }
    }

    func didRegister(token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let env = "development"
        #else
        let env = "production"
        #endif
        Task { try? await api.setPushToken(hex, env: env) }
    }

    /// 点推送跳转
    func handlePush(_ info: [AnyHashable: Any]) {
        switch info["kind"] as? String {
        case "batch":
            tab = 0
            if let id = info["id"] as? String, !id.isEmpty { Task { await loadBatch(id) } }
        case "tasks": tab = 1
        case "login": showLogin = true
        default: break
        }
    }

    func unpair() {
        api.unpair()
        paired = false
        me = nil
        batches = []
        currentBatch = nil
        tasks = []
    }
}
