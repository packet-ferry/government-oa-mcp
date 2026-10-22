// Mac 客户端入口：菜单栏（状态、待批、快捷操作）+ 工作台窗口。
import AppKit
import SwiftUI

/// 菜单栏可能被刘海遮住：默认同时显示程序坞图标（带待批数角标），点程序坞图标打开工作台
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    static var openWorkbench: (() -> Void)?
    func applicationDidFinishLaunching(_ n: Notification) {
        NSApp.setActivationPolicy(Prefs.showInDock ? .regular : .accessory)
        if !Prefs.showInDock { NSApp.windows.filter { $0.identifier?.rawValue.contains("workbench") == true }.forEach { $0.close() } }
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { AppDelegate.openWorkbench?() }
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

@main
struct GongwenMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var state = AppState()
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        Window("公文批阅工作台", id: "workbench") {
            WorkbenchView()
                .frame(minWidth: 900, minHeight: 640)
                .onAppear { AppDelegate.openWorkbench = { openWindow(id: "workbench"); NSApp.activate(ignoringOtherApps: true) } }
        }
        .commands {
            CommandGroup(after: .appInfo) {
                Button("刷新状态") { Task { await state.refresh() } }
            }
        }
        .defaultSize(width: 1280, height: 860)


        MenuBarExtra {
            MenuContent(state: state)
                .onAppear { AppDelegate.openWorkbench = { openWindow(id: "workbench"); NSApp.activate(ignoringOtherApps: true) } }
        } label: {
            Image(systemName: state.symbol)
            if let n = state.summary?.ready, n > 0 { Text("\(n)") }
        }
        .menuBarExtraStyle(.menu)

        Settings {
            SettingsView(state: state)
        }
    }
}

struct MenuContent: View {
    @ObservedObject var state: AppState
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Text(state.statusText)
        if let s = state.summary {
            Text("待批准 \(s.ready) 件\(s.unknown > 0 ? "，待核验 \(s.unknown) 件" : "")")
            if s.reminders.overdue + s.reminders.soon > 0 {
                Text("督办：逾期 \(s.reminders.overdue)，3 天内到期 \(s.reminders.soon)")
            }
            Text("模型：\(s.model)").foregroundStyle(.secondary)
        }
        if let e = state.lastError { Text(e).foregroundStyle(.red) }
        Divider()
        Button("打开工作台") { openWorkbench() }.keyboardShortcut("o")
        Button(state.health == .loginRequired ? "登录 OA…" : "检查 OA 连接") {
            if state.health == .loginRequired { openWorkbench() } else { Task { await state.checkConnection() } }
        }
        Button("刷新") { Task { await state.refresh() } }.keyboardShortcut("r")
        Divider()
        Button("重启核心服务") { Task { await state.restartService() } }
        Button("打开日志目录") { NSWorkspace.shared.open(URL(fileURLWithPath: Prefs.projectDir + "/data/logs")) }
        Toggle("开机自动启动", isOn: Binding(get: { state.launchAtLogin }, set: { state.setLaunchAtLogin($0) }))
        SettingsLink { Text("设置…") }
        Divider()
        Button("退出") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }

    private func openWorkbench() {
        openWindow(id: "workbench")
        NSApp.activate(ignoringOtherApps: true)
    }
}

struct SettingsView: View {
    @ObservedObject var state: AppState
    @State private var dir = Prefs.projectDir
    @State private var port = String(Prefs.port)
    @State private var showInDock = Prefs.showInDock

    var body: some View {
        Form {
            TextField("项目目录", text: $dir)
            TextField("服务端口", text: $port)
            Toggle("在程序坞显示图标（关闭后只在菜单栏显示）", isOn: $showInDock)
            Text("核心服务由 launchd（\(Prefs.launchLabel)）运行；本客户端只负责查看与管理。").font(.footnote).foregroundStyle(.secondary)
            Button("保存") {
                Prefs.projectDir = dir
                if let p = Int(port) { Prefs.port = p }
                Prefs.showInDock = showInDock
                NSApp.setActivationPolicy(showInDock ? .regular : .accessory)
                state.start()
            }
        }
        .padding()
        .frame(width: 460)
    }
}
