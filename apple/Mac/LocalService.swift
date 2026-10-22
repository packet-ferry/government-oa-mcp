// 与本机核心服务通信：读取本机令牌、调用接口、订阅事件流；管理 launchd 中的服务进程。
import Foundation

struct Summary: Decodable, Sendable {
    struct Reminders: Decodable, Sendable { let overdue: Int; let soon: Int; let open: Int }
    let ready: Int
    let unknown: Int
    let running_batch: String?
    let reminders: Reminders
    let model: String
    let push: Bool
    let devices: Int
}

struct ConnectionStatus: Decodable, Sendable {
    struct Login: Decodable, Sendable { let state: String }
    let overall: String
    let login: Login?
    let recommendations: [String]?
}

struct ServerEvent: Decodable, Sendable {
    let type: String
    let batch_id: String?
    let status: String?
    let message: String?
}

struct ApproveResult: Decodable, Sendable {
    struct Rejected: Decodable, Sendable { let card_id: String; let reason: String }
    let preview_id: String?
    let rejected: [Rejected]
}

enum ServiceError: LocalizedError {
    case tokenMissing(String)
    case http(Int, String)
    var errorDescription: String? {
        switch self {
        case .tokenMissing(let p): return "找不到本机令牌（\(p)）。请先启动一次核心服务。"
        case .http(let code, let msg): return msg.isEmpty ? "请求失败（\(code)）" : msg
        }
    }
}

/// 设置：项目目录（默认 ~/oa）与端口
enum Prefs {
    static var projectDir: String {
        get { UserDefaults.standard.string(forKey: "projectDir") ?? (NSHomeDirectory() + "/oa") }
        set { UserDefaults.standard.set(newValue, forKey: "projectDir") }
    }
    static var port: Int {
        get { let p = UserDefaults.standard.integer(forKey: "port"); return p > 0 ? p : 8765 }
        set { UserDefaults.standard.set(newValue, forKey: "port") }
    }
    static var showInDock: Bool {
        get { UserDefaults.standard.object(forKey: "showInDock") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "showInDock") }
    }
    static let launchLabel = "com.government-oa.web"
}

final class LocalService: @unchecked Sendable {
    static let shared = LocalService()

    var baseURL: URL { URL(string: "http://127.0.0.1:\(Prefs.port)")! }

    func token() throws -> String {
        let path = Prefs.projectDir + "/data/secrets/local-token"
        guard let t = try? String(contentsOfFile: path, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else {
            throw ServiceError.tokenMissing(path)
        }
        return t
    }

    private func request(_ path: String, body: Any? = nil, timeout: TimeInterval = 30) throws -> URLRequest {
        var r = URLRequest(url: baseURL.appendingPathComponent(String(path.dropFirst())), timeoutInterval: timeout)
        r.setValue(try token(), forHTTPHeaderField: "X-OA-Local-Token")
        if let body {
            r.httpMethod = "POST"
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return r
    }

    func call<T: Decodable>(_ path: String, body: Any? = nil, timeout: TimeInterval = 30) async throws -> T {
        let (data, resp) = try await URLSession.shared.data(for: try request(path, body: body, timeout: timeout))
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else {
            let msg = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]).flatMap { ($0["error"] as? [String: Any])?["message"] as? String } ?? ""
            throw ServiceError.http(code, msg)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func summary() async throws -> Summary { try await call("/api/summary", timeout: 10) }
    func status() async throws -> ConnectionStatus { try await call("/api/status", timeout: 90) }
    func approve(cardIds: [String]) async throws -> ApproveResult { try await call("/api/local/approve", body: ["card_ids": cardIds], timeout: 120) }

    /// 事件流（SSE）：断开后由调用方重连
    func events() throws -> AsyncThrowingStream<ServerEvent, Error> {
        let req = try request("/api/events", timeout: 3600)
        return AsyncThrowingStream { cont in
            let task = Task {
                do {
                    let (bytes, _) = try await URLSession.shared.bytes(for: req)
                    for try await line in bytes.lines where line.hasPrefix("data: ") {
                        if let d = line.dropFirst(6).data(using: .utf8), let e = try? JSONDecoder().decode(ServerEvent.self, from: d) { cont.yield(e) }
                    }
                    cont.finish()
                } catch { cont.finish(throwing: error) }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: launchd 服务管理
    @discardableResult
    private func launchctl(_ args: [String]) -> (Int32, String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        do { try p.run() } catch { return (-1, error.localizedDescription) }
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        p.waitUntilExit()
        return (p.terminationStatus, out)
    }

    var domain: String { "gui/\(getuid())/\(Prefs.launchLabel)" }

    func serviceRunning() -> Bool {
        let (code, out) = launchctl(["print", domain])
        return code == 0 && out.contains("state = running")
    }

    /// 重启核心服务：有批次运行或有件正在提交时拒绝
    func restartService() async throws {
        if let s = try? await summary(), s.running_batch != nil { throw ServiceError.http(409, "有批次正在批阅，完成后再重启") }
        let (code, out) = launchctl(["kickstart", "-k", domain])
        if code != 0 { throw ServiceError.http(Int(code), "重启失败：\(out)") }
    }
}
