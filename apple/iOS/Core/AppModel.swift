import Foundation
import SwiftUI
import UserNotifications

enum OATab: String, CaseIterable, Identifiable, Sendable {
    case review
    case tasks
    case assistant
    case kb
    case weekly
    case settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .review: return "批阅"
        case .tasks: return "督办"
        case .assistant: return "素材与录音"
        case .kb: return "知识库"
        case .weekly: return "周报"
        case .settings: return "设置"
        }
    }

    var shortTitle: String {
        switch self {
        case .review: return "批阅"
        case .tasks: return "督办"
        case .assistant: return "素材"
        case .kb: return "知识库"
        case .weekly: return "周报"
        case .settings: return "设置"
        }
    }

    var systemImage: String {
        switch self {
        case .review: return "doc.text"
        case .tasks: return "checklist"
        case .assistant: return "mic"
        case .kb: return "books.vertical"
        case .weekly: return "chart.bar"
        case .settings: return "gearshape"
        }
    }

    var accessibilityId: String {
        "oa.tab.\(rawValue)"
    }
}

enum OAConnectionBadgeState: Equatable, Sendable {
    case checking
    case connected(accountName: String?)
    case loginRequired
    case error(String)

    var label: String {
        switch self {
        case .checking:
            return "检查中…"
        case .connected(let accountName):
            if let accountName, !accountName.isEmpty {
                return "已连接 · \(accountName)"
            }
            return "已连接 OA"
        case .loginRequired:
            return "需登录 OA"
        case .error:
            return "连接异常"
        }
    }

    var tone: OABadgeTone {
        switch self {
        case .checking: return .warn
        case .connected: return .ok
        case .loginRequired: return .warn
        case .error: return .bad
        }
    }
}

@MainActor
final class AppModel: ObservableObject {
    static let cacheEnabledStorageKey = "oa_cache_enabled"

    // MARK: - Injected Dependencies
    let api: any APIClientProtocol
    let biometricAuth: any BiometricAuthProviding
    let deviceKeys: any DeviceKeysProviding
    let cache: ProtectedCacheStore
    let userDefaults: UserDefaults
    let isMockMode: Bool
    let skipBiometricLock: Bool

    private let registerRemoteNotifications: Bool
    private let reminderInterval: Duration

    // MARK: - Auth & Connection
    @Published var paired: Bool
    @Published var showLogin = false
    @Published var connectionState: OAConnectionBadgeState = .checking
    @Published private(set) var isBiometricAuthenticating = false
    @Published var cacheEnabled: Bool

    // MARK: - Navigation & Theme
    @Published var tab: OATab = .review
    @Published var pendingSectionAnchor: String?
    @Published var theme: OATheme

    // MARK: - Domain State
    @Published var me: MeInfo?
    @Published var batches: [BatchInfo] = []
    @Published var running: String?
    @Published var currentBatch: BatchDetail?
    @Published var tasks: [TaskRow] = []
    @Published var units: [String] = []
    @Published var openCardId: String?
    @Published var error: String?

    // MARK: - Global Reminder Center
    @Published var dueSummary: Reminders?
    @Published var assistantReminders: [AssistantReminder] = []
    @Published var remindersLoading = false
    @Published var showReminderCenter = false

    // MARK: - Feedback & Modals
    @Published var toasts: [OAToastItem] = []
    @Published var pendingConfirm: OAConfirmRequest?

    // MARK: - Internal Tasks
    private(set) var isStarted = false
    private var biometricAuthDepth = 0
    private var startupTask: Task<Void, Never>?
    private var eventTask: Task<Void, Never>?
    private var reminderPollTask: Task<Void, Never>?
    private var toastDismissTasks: [UUID: Task<Void, Never>] = [:]
    private var confirmContinuation: CheckedContinuation<Bool, Never>?

    init(
        api: any APIClientProtocol = APIClient.shared,
        biometricAuth: any BiometricAuthProviding = NoOpBiometricAuthProvider(),
        deviceKeys: any DeviceKeysProviding = LiveDeviceKeysProvider(),
        cache: ProtectedCacheStore = .shared,
        userDefaults: UserDefaults = .standard,
        isMockMode: Bool = false,
        skipBiometricLock: Bool = true,
        registerRemoteNotifications: Bool = true,
        reminderInterval: Duration = .seconds(300)
    ) {
        self.api = api
        self.biometricAuth = biometricAuth
        self.deviceKeys = deviceKeys
        self.cache = cache
        self.userDefaults = userDefaults
        self.isMockMode = isMockMode
        self.skipBiometricLock = skipBiometricLock
        self.registerRemoteNotifications = registerRemoteNotifications
        self.reminderInterval = reminderInterval
        self.paired = api.isPaired
        self.theme = OATheme.load(from: userDefaults)
        self.cacheEnabled = userDefaults.object(forKey: Self.cacheEnabledStorageKey) as? Bool ?? true
    }

    // MARK: - Computed Badges

    var overdueCount: Int {
        max(0, dueSummary?.overdue ?? me?.reminders.overdue ?? 0)
    }

    var soonCount: Int {
        max(0, dueSummary?.soon ?? me?.reminders.soon ?? 0)
    }

    var dueCount: Int {
        overdueCount + soonCount
    }

    var localReminderCount: Int {
        assistantReminders.count
    }

    var totalNotificationCount: Int {
        dueCount + localReminderCount
    }

    var showTasksMobileDot: Bool {
        dueCount > 0
    }

    var reviewBadgeCount: Int {
        currentBatch?.cards.filter { $0.status == "ready" || $0.status == "submit_failed" }.count ?? 0
    }

    // MARK: - Lifecycle

    func start() {
        guard paired, !isStarted else { return }
        isStarted = true
        stopBackgroundLoops()

        startupTask = Task { [weak self] in
            guard let self else { return }
            async let allTask: Void = self.refreshAll()
            async let remTask: Void = self.refreshReminders()
            async let badgeTask: Void = self.refreshSettingsBadge()
            _ = await (allTask, remTask, badgeTask)
        }

        eventTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.listen()
                if Task.isCancelled { break }
                try? await Task.sleep(for: .seconds(5))
            }
        }

        let interval = reminderInterval
        reminderPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled else { break }
                await self?.refreshReminders()
            }
        }

        if registerRemoteNotifications {
            registerPush()
        }
    }

    func stop() {
        isStarted = false
        stopBackgroundLoops()
        for (_, task) in toastDismissTasks {
            task.cancel()
        }
        toastDismissTasks.removeAll()
    }

    // MARK: - Biometric Lock & Cache Preferences

    func setBiometricAuthenticating(_ active: Bool) {
        if active {
            biometricAuthDepth += 1
        } else {
            biometricAuthDepth = max(0, biometricAuthDepth - 1)
        }
        isBiometricAuthenticating = biometricAuthDepth > 0
    }

    func withBiometricAuth<T>(_ operation: () async throws -> T) async rethrows -> T {
        setBiometricAuthenticating(true)
        defer { setBiometricAuthenticating(false) }
        return try await operation()
    }

    func authenticateForUnlock() async throws {
        try await withBiometricAuth {
            _ = try await biometricAuth.authenticate(reason: "解锁工作台与本机缓存", biometricsOnly: false)
        }
    }

    func approveCards(
        _ cardIds: [String],
        reason: @escaping @Sendable (ApproveChallenge) -> String
    ) async throws -> (ConfirmResult?, [ApproveChallenge.Rejected]) {
        try await withBiometricAuth {
            try await api.approve(cardIds: cardIds, reason: reason)
        }
    }

    static func shouldLockOnScenePhase(
        _ phase: ScenePhase,
        isBiometricAuthenticating: Bool,
        skipBiometricLock: Bool
    ) -> Bool {
        !skipBiometricLock && phase == .background && !isBiometricAuthenticating
    }

    static func shouldShowPrivacyCover(
        phase: ScenePhase,
        unlocked: Bool,
        isBiometricAuthenticating: Bool,
        skipBiometricLock: Bool
    ) -> Bool {
        !skipBiometricLock && unlocked && phase == .inactive && !isBiometricAuthenticating
    }

    func setCacheEnabled(_ enabled: Bool) {
        cacheEnabled = enabled
        userDefaults.set(enabled, forKey: Self.cacheEnabledStorageKey)
        if !enabled {
            cache.clear()
        }
    }

    private func stopBackgroundLoops() {
        startupTask?.cancel()
        startupTask = nil
        eventTask?.cancel()
        eventTask = nil
        reminderPollTask?.cancel()
        reminderPollTask = nil
    }

    // MARK: - Theme & Navigation

    func setTheme(_ newTheme: OATheme, showToast shouldToast: Bool = true) {
        theme = newTheme
        newTheme.save(to: userDefaults)
        if shouldToast {
            showToast(newTheme.switchToastMessage, tone: .info)
        }
    }

    func navigate(to tab: OATab, sectionAnchor: String? = nil) {
        self.tab = tab
        self.pendingSectionAnchor = sectionAnchor
    }

    // MARK: - Toasts & Modals

    func showToast(
        _ message: String,
        tone: OAToastTone = .ok,
        actionLabel: String? = nil,
        durationMs: Int? = nil,
        onAction: (@MainActor @Sendable () -> Void)? = nil
    ) {
        let existingId: UUID?
        if let existingIndex = toasts.firstIndex(where: {
            $0.message == message && $0.tone == tone && $0.actionLabel == actionLabel
        }) {
            let id = toasts[existingIndex].id
            toastDismissTasks.removeValue(forKey: id)?.cancel()
            toasts.remove(at: existingIndex)
            existingId = id
        } else {
            existingId = nil
        }

        let item = OAToastItem(
            id: existingId ?? UUID(),
            message: message,
            tone: tone,
            actionLabel: actionLabel,
            durationMs: durationMs,
            onAction: onAction
        )
        toasts.append(item)

        let ms = item.durationMs
        let id = item.id
        toastDismissTasks[id] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(ms))
            guard !Task.isCancelled else { return }
            self?.dismissToast(id)
        }
    }

    func dismissToast(_ id: UUID) {
        toastDismissTasks.removeValue(forKey: id)?.cancel()
        toasts.removeAll { $0.id == id }
    }

    func triggerToastAction(_ id: UUID) {
        guard let item = toasts.first(where: { $0.id == id }) else { return }
        item.onAction?()
        dismissToast(id)
    }

    func confirm(
        title: String = "请确认",
        subtitle: String? = nil,
        message: String,
        confirmLabel: String = "确认",
        cancelLabel: String = "取消",
        danger: Bool = false
    ) async -> Bool {
        if confirmContinuation != nil {
            resolveConfirm(false)
        }
        return await withCheckedContinuation { continuation in
            self.confirmContinuation = continuation
            self.pendingConfirm = OAConfirmRequest(
                title: title,
                subtitle: subtitle,
                message: message,
                confirmLabel: confirmLabel,
                cancelLabel: cancelLabel,
                isDanger: danger
            )
        }
    }

    func resolveConfirm(_ accepted: Bool) {
        let cont = confirmContinuation
        confirmContinuation = nil
        pendingConfirm = nil
        cont?.resume(returning: accepted)
    }

    // MARK: - Data Loading & Connection Status

    func refreshAll() async {
        await run {
            self.me = try await self.api.me()
            let b = try await self.api.batches()
            self.batches = b.batches
            self.running = b.running
            if let id = self.currentBatch?.batch.batch_id ?? b.running ?? b.batches.first?.batch_id {
                self.currentBatch = try await self.api.batch(id)
            }
        }
    }

    func loadBatch(_ id: String) async {
        await run {
            self.currentBatch = try await self.api.batch(id)
        }
    }

    func loadTasks(_ status: String = "open") async {
        await run {
            let r = try await self.api.tasks(status: status, direction: nil, unit: nil)
            self.tasks = r.tasks
            self.units = r.units
        }
    }

    func ensureUnits() async {
        guard units.isEmpty, let r = try? await api.tasks(status: "open", direction: nil, unit: nil) else { return }
        units = r.units
    }

    func refreshSettingsBadge() async {
        await checkConnectionStatus(silent: true)
    }

    func checkConnectionStatus(silent: Bool = false) async {
        if !silent {
            showToast("正在检查连接…", tone: .info)
            connectionState = .checking
        } else if case .connected = connectionState {
            // Preserve .connected during silent refresh so SSE hello is not overwritten
        } else {
            connectionState = .checking
        }
        do {
            let st = try await api.status()
            if st.login?.state == "login_required" || st.overall == "login_required" {
                connectionState = .loginRequired
                showLogin = true
                if !silent {
                    showToast(st.login?.message ?? "OA 登录已失效，请重新登录", tone: .warn)
                }
            } else if st.overall == "ok" {
                connectionState = .connected(accountName: st.account?.name)
                if !silent {
                    showToast("连接正常", tone: .ok)
                }
            } else {
                let msg = st.recommendations?.first ?? "连接异常"
                connectionState = .error(msg)
                if !silent {
                    showToast(msg.contains("连接异常") ? msg : "连接异常：\(msg)", tone: .bad)
                }
            }
        } catch is CancellationError {
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            return
        } catch let e as APIError where e.isLoginRequired {
            connectionState = .loginRequired
            showLogin = true
            if !silent {
                showToast(e.localizedDescription, tone: .warn)
            }
        } catch {
            connectionState = .error(error.localizedDescription)
            if !silent {
                showToast(error.localizedDescription, tone: .bad)
            }
        }
    }

    // MARK: - Global Reminder Center (F7)

    func refreshReminders() async {
        remindersLoading = true
        defer { remindersLoading = false }

        enum FetchResult<T: Sendable>: Sendable {
            case success(T)
            case failure(Error)
        }

        let apiClient = self.api
        async let dueTask: FetchResult<Reminders> = {
            do { return .success(try await apiClient.reminders()) }
            catch { return .failure(error) }
        }()
        async let localTask: FetchResult<AssistantRemindersResponse> = {
            do { return .success(try await apiClient.assistantReminders()) }
            catch { return .failure(error) }
        }()

        let (dueRes, localRes) = await (dueTask, localTask)
        if case .success(let summary) = dueRes {
            self.dueSummary = summary
        }
        if case .success(let resp) = localRes {
            self.assistantReminders = resp.reminders
        }
    }

    func ackAssistantReminder(_ eventId: String) async {
        do {
            _ = try await api.ackAssistantReminder(eventId)
            assistantReminders.removeAll { $0.event_id == eventId }
            showToast("已标记为已查看", tone: .ok)
        } catch is CancellationError {
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            return
        } catch let e as APIError where e.isLoginRequired {
            showLogin = true
            connectionState = .loginRequired
            showToast(e.localizedDescription, tone: .bad)
        } catch {
            showToast(error.localizedDescription, tone: .bad)
        }
    }

    // MARK: - Unified Error Runner

    func run(_ operation: @MainActor () async throws -> Void) async {
        do {
            try await operation()
            error = nil
        } catch is CancellationError {
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            return
        } catch let e as APIError where e.isLoginRequired {
            showLogin = true
            connectionState = .loginRequired
            error = e.localizedDescription
            showToast(e.localizedDescription, tone: .bad)
        } catch {
            self.error = error.localizedDescription
            showToast(error.localizedDescription, tone: .bad)
        }
    }

    // MARK: - SSE Event Loop

    private func listen() async {
        guard let stream = try? api.events() else { return }
        do {
            for try await e in stream {
                if Task.isCancelled { break }
                switch e.type {
                case "hello":
                    if connectionState == .checking {
                        connectionState = .connected(accountName: me?.user)
                    }
                case "login_required":
                    showLogin = true
                    connectionState = .loginRequired
                case "login":
                    if e.state == "logged_in" {
                        showLogin = false
                        connectionState = .connected(accountName: me?.user)
                        await refreshAll()
                    }
                case "card":
                    if let id = currentBatch?.batch.batch_id, e.batch_id == nil || e.batch_id == id {
                        await loadBatch(id)
                    }
                case "batch":
                    if let id = currentBatch?.batch.batch_id, e.batch_id == nil || e.batch_id == id {
                        await loadBatch(id)
                    }
                    await refreshAll()
                    await refreshReminders()
                case "submitted":
                    if let id = currentBatch?.batch.batch_id, e.batch_id == nil || e.batch_id == id {
                        await loadBatch(id)
                    }
                    await refreshReminders()
                default:
                    break
                }
            }
        } catch {
            // Stream closed; outer loop will reconnect after backoff
        }
    }

    // MARK: - Push & Unpair

    func registerPush() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { ok, _ in
            if ok {
                DispatchQueue.main.async {
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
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

    func handlePush(_ info: [AnyHashable: Any]) {
        switch info["kind"] as? String {
        case "batch":
            navigate(to: .review)
            if let id = info["id"] as? String, !id.isEmpty {
                Task { await loadBatch(id) }
            }
        case "tasks":
            navigate(to: .tasks)
        case "login":
            showLogin = true
        case "assistant", "reminder":
            showReminderCenter = true
            Task { await refreshReminders() }
        default:
            break
        }
    }

    func unpair() {
        stop()
        api.unpair()
        cache.clear()
        paired = false
        showLogin = false
        connectionState = .checking
        me = nil
        batches = []
        running = nil
        currentBatch = nil
        tasks = []
        units = []
        openCardId = nil
        dueSummary = nil
        assistantReminders = []
        showReminderCenter = false
        error = nil
        toasts = []
        resolveConfirm(false)
    }
}
