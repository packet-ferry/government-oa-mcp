// 菜单栏状态：定时取摘要、订阅事件流并发系统通知；登录项开关。
import AppKit
import Foundation
import ServiceManagement
import UserNotifications

@MainActor
final class AppState: ObservableObject {
    enum Health: Equatable { case unknown, ok, serviceDown, loginRequired, degraded(String), busy }

    @Published var summary: Summary?
    @Published var health: Health = .unknown
    @Published var lastError: String?
    @Published var launchAtLogin = SMAppService.mainApp.status == .enabled

    private var pollTask: Task<Void, Never>?
    private var eventTask: Task<Void, Never>?
    private let svc = LocalService.shared

    init() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        start()
    }

    func start() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.listen()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    func refresh() async {
        guard svc.serviceRunning() else {
            health = .serviceDown
            summary = nil
            return
        }
        do {
            let s = try await svc.summary()
            summary = s
            if health == .serviceDown || health == .unknown { health = .ok }
            if s.running_batch != nil { health = .busy } else if health == .busy { health = .ok }
            lastError = nil
            NSApp.dockTile.badgeLabel = s.ready > 0 ? "\(s.ready)" : nil
        } catch {
            lastError = error.localizedDescription
            health = .serviceDown
        }
    }

    /// 实查 OA 连接（会打开一个 OA 页面，约数秒）
    func checkConnection() async {
        do {
            let st = try await svc.status()
            if st.login?.state == "login_required" { health = .loginRequired }
            else if st.overall == "ok" { health = .ok }
            else { health = .degraded(st.recommendations?.first ?? st.overall) }
        } catch {
            health = .degraded(error.localizedDescription)
        }
    }

    private func listen() async {
        guard let stream = try? svc.events() else { return }
        do {
            for try await e in stream { await handle(e) }
        } catch {}
    }

    private func handle(_ e: ServerEvent) async {
        switch e.type {
        case "login_required":
            health = .loginRequired
            notify("OA 登录已失效", "点菜单栏“登录 OA”，在工作台输入手机动态密码。", id: "login")
        case "batch" where e.status == "done":
            await refresh()
            if let s = summary, s.ready > 0 { notify("批阅完成", "有 \(s.ready) 件待批准。", id: "batch-\(e.batch_id ?? "")") }
        case "submitted":
            let parts = (e.message ?? "").split(separator: "/").compactMap { Int($0) }
            if parts.count == 2 { notify(parts[0] == parts[1] ? "已提交并核验 \(parts[0]) 件" : "提交结果：\(parts[0])/\(parts[1]) 件成功", "签字意见已写入 OA。", id: "submit-\(Date().timeIntervalSince1970)") }
            await refresh()
        case "batch", "card":
            if e.type == "batch" { await refresh() }
        default: break
        }
    }

    func notify(_ title: String, _ body: String, id: String) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
    }

    func setLaunchAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            launchAtLogin = SMAppService.mainApp.status == .enabled
        } catch {
            lastError = "登录项设置失败：\(error.localizedDescription)（请把 App 放到“应用程序”文件夹后再试）"
            launchAtLogin = SMAppService.mainApp.status == .enabled
        }
    }

    func restartService() async {
        do {
            try await svc.restartService()
            health = .unknown
            try? await Task.sleep(for: .seconds(3))
            await refresh()
        } catch {
            lastError = error.localizedDescription
        }
    }

    var statusText: String {
        switch health {
        case .unknown: return "正在连接…"
        case .ok: return "服务正常"
        case .busy: return "正在批阅…"
        case .serviceDown: return "核心服务未运行"
        case .loginRequired: return "OA 未登录"
        case .degraded(let m): return "连接异常：\(m)"
        }
    }

    var symbol: String {
        switch health {
        case .ok: return (summary?.ready ?? 0) > 0 ? "doc.text.fill" : "doc.text"
        case .busy: return "hourglass"
        case .unknown: return "doc.text"
        case .serviceDown, .loginRequired, .degraded: return "exclamationmark.triangle.fill"
        }
    }
}
