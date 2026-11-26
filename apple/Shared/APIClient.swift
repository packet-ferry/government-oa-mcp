// 接口客户端：每个请求用设备请求密钥签名（方法、路径、时间戳、随机数、正文哈希），经 Tailscale 访问 Mac 上的服务。
import CryptoKit
import Foundation

enum APIError: LocalizedError {
    case notPaired
    case server(code: String, message: String, status: Int)
    case network(String)
    var errorDescription: String? {
        switch self {
        case .notPaired: return "尚未配对，请在“我的”中扫码配对"
        case .server(_, let m, _): return m
        case .network(let m): return "无法连接到工作台（请确认已连上 Tailscale、Mac 已开机）：\(m)"
        }
    }
    var isLoginRequired: Bool { if case .server(let c, _, _) = self { return c == "LOGIN_REQUIRED" }; return false }
}

struct Pairing: Codable, Sendable {
    var baseURL: String
    var deviceId: String
    var user: String
}

final class APIClient: @unchecked Sendable {
    static let shared = APIClient()
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.urlCache = nil
        c.timeoutIntervalForRequest = 60
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c)
    }()

    var pairing: Pairing? {
        get { UserDefaults.standard.data(forKey: "pairing").flatMap { try? JSONDecoder().decode(Pairing.self, from: $0) } }
        set { UserDefaults.standard.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "pairing") }
    }

    var isPaired: Bool { pairing != nil && DeviceKeys.exists }

    // MARK: 配对
    func register(payload: PairingPayload, name: String) async throws {
        guard let url = URL(string: payload.url + "/api/v1/devices/register") else { throw APIError.network("配对地址无效") }
        let keys = try DeviceKeys.generate()
        #if os(iOS)
        let platform = "ios"
        #else
        let platform = "macos"
        #endif
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["code": payload.code, "name": name, "platform": platform, "request_key": keys.request, "approval_key": keys.approval])
        let r: RegisterResult = try await perform(req)
        pairing = Pairing(baseURL: payload.url, deviceId: r.device_id, user: r.user)
    }

    func unpair() {
        pairing = nil
        ProtectedCache.clear()
        DeviceKeys.delete()
    }

    // MARK: 签名请求
    private func signedRequest(_ path: String, body: [String: Any]? = nil, timeout: TimeInterval = 60) throws -> URLRequest {
        guard let p = pairing, let url = URL(string: p.baseURL + path) else { throw APIError.notPaired }
        let raw = try body.map { try JSONSerialization.data(withJSONObject: $0) } ?? Data()
        let method = body == nil ? "GET" : "POST"
        let ts = String(Int(Date().timeIntervalSince1970 * 1000))
        var nb = [UInt8](repeating: 0, count: 18)
        _ = SecRandomCopyBytes(kSecRandomDefault, nb.count, &nb)
        let nonce = Data(nb).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let pathWithQuery = url.path + (url.query.map { "?\($0)" } ?? "")
        let hash = SHA256.hash(data: raw).map { String(format: "%02x", $0) }.joined()
        let message = [method, pathWithQuery, ts, nonce, hash].joined(separator: "\n")
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue(p.deviceId, forHTTPHeaderField: "X-OA-Device")
        req.setValue(ts, forHTTPHeaderField: "X-OA-Timestamp")
        req.setValue(nonce, forHTTPHeaderField: "X-OA-Nonce")
        req.setValue(try DeviceKeys.signRequest(Data(message.utf8)), forHTTPHeaderField: "X-OA-Signature")
        if body != nil {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = raw
        }
        return req
    }

    private func perform<T: Decodable>(_ req: URLRequest) async throws -> T {
        let data: Data
        let resp: URLResponse
        do { (data, resp) = try await session.data(for: req) } catch { throw APIError.network(error.localizedDescription) }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            if status == 403 { ProtectedCache.clear() }
            let e = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let err = e?["error"] as? [String: Any]
            let msg = err?["message"] as? String ?? (String(data: data, encoding: .utf8).map { String($0.prefix(200)) } ?? "请求失败（\(status)）")
            throw APIError.server(code: err?["code"] as? String ?? "HTTP_\(status)", message: msg, status: status)
        }
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw APIError.network("返回格式无法解析：\(error.localizedDescription)") }
    }

    func get<T: Decodable>(_ path: String) async throws -> T { try await perform(try signedRequest("/api/v1" + path)) }
    func post<T: Decodable>(_ path: String, _ body: [String: Any] = [:], timeout: TimeInterval = 60) async throws -> T { try await perform(try signedRequest("/api/v1" + path, body: body, timeout: timeout)) }

    // MARK: 常用接口
    func me() async throws -> MeInfo { try await get("/me") }
    func batches() async throws -> BatchList { try await get("/batches") }
    func batch(_ id: String) async throws -> BatchDetail { try await get("/batches/\(id)") }
    func startBatch(limit: Int, skip: [String]) async throws -> BatchStarted { try await post("/batches", ["limit": limit, "skip": skip], timeout: 120) }
    func retry(_ batchId: String) async throws -> RetryCount { try await post("/batches/\(batchId)/retry", timeout: 120) }
    func saveOpinion(_ cardId: String, _ text: String) async throws -> CardRow { try await post("/cards/\(cardId)/opinion", ["opinion": text]) }
    func ask(_ cardId: String, _ q: String) async throws -> AskAnswer { try await post("/cards/\(cardId)/ask", ["question": q], timeout: 600) }
    func updateArchive(_ cardId: String, archive: Archive, excluded: Bool) async throws -> CardRow {
        let obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(archive))
        return try await post("/cards/\(cardId)/archive", ["archive": obj, "excluded": excluded])
    }
    func recheck(_ cardId: String) async throws -> CardRow { try await post("/cards/\(cardId)/recheck", timeout: 120) }
    func tasks(status: String) async throws -> TaskList { try await get("/tasks?status=\(status)") }
    func updateTask(_ id: String, progress: String?, status: String?) async throws -> TaskRow {
        var body: [String: Any] = [:]
        if let progress { body["progress"] = progress }
        if let status { body["status"] = status }
        return try await post("/tasks/\(id)", body)
    }
    func login(_ step: String, otp: String? = nil) async throws -> LoginResponse { try await post("/login/\(step)", otp.map { ["otp": $0] } ?? [:], timeout: 120) }
    func setPushToken(_ token: String, env: String) async throws { let _: OkResult = try await post("/push/token", ["token": token, "env": env]) }

    /// 批准：冻结 → Face ID 签名挑战 → 确认
    func approve(cardIds: [String], reason: @Sendable (ApproveChallenge) -> String) async throws -> (ConfirmResult?, [ApproveChallenge.Rejected]) {
        let ch: ApproveChallenge = try await post("/approve/challenge", ["card_ids": cardIds], timeout: 180)
        guard let c = ch.challenge else { return (nil, ch.rejected) }
        let sig = try await DeviceKeys.signApproval(Data(c.payload.utf8), reason: reason(ch))
        let r: ConfirmResult = try await post("/approve/confirm", ["challenge_id": c.challenge_id, "signature": sig])
        return (r, ch.rejected)
    }

    /// 事件流（SSE），断开后由调用方重连
    func events() throws -> AsyncThrowingStream<ServerEvent, Error> {
        let req = try signedRequest("/api/v1/events", timeout: 3600)
        let session = self.session
        return AsyncThrowingStream { cont in
            let task = Task {
                do {
                    let (bytes, _) = try await session.bytes(for: req)
                    for try await line in bytes.lines where line.hasPrefix("data: ") {
                        if let d = line.dropFirst(6).data(using: .utf8), let e = try? JSONDecoder().decode(ServerEvent.self, from: d) { cont.yield(e) }
                    }
                    cont.finish()
                } catch { cont.finish(throwing: error) }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}
