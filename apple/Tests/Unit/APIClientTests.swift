import CryptoKit
import Foundation
import XCTest
@testable import GongwenIOS

final class MockURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest, Data?) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        let body = Self.readBody(from: request)
        do {
            let (resp, data) = try handler(request, body)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data? {
        if let data = request.httpBody { return data }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var out = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buf, maxLength: buf.count)
            if n <= 0 { break }
            out.append(buf, count: n)
        }
        return out
    }
}

final class InMemoryDeviceKeysProvider: DeviceKeysProviding, @unchecked Sendable {
    var requestKey = P256.Signing.PrivateKey()
    var approvalKey = P256.Signing.PrivateKey()
    var hasKeys = false

    var exists: Bool { hasKeys }

    func generate() throws -> (request: String, approval: String) {
        requestKey = P256.Signing.PrivateKey()
        approvalKey = P256.Signing.PrivateKey()
        hasKeys = true
        return (
            requestKey.publicKey.x963Representation.base64EncodedString(),
            approvalKey.publicKey.x963Representation.base64EncodedString()
        )
    }

    func delete() {
        hasKeys = false
    }

    func signRequest(_ message: Data) throws -> String {
        guard hasKeys else { throw DeviceKeyError.missing }
        return try requestKey.signature(for: message).derRepresentation.base64EncodedString()
    }

    func signApproval(_ message: Data, reason: String, biometric: any BiometricAuthProviding) async throws -> String {
        guard hasKeys else { throw DeviceKeyError.missing }
        _ = try await biometric.authenticate(reason: reason, biometricsOnly: false)
        return try approvalKey.signature(for: message).derRepresentation.base64EncodedString()
    }
}

struct MockBiometricAuthProvider: BiometricAuthProviding {
    let errorToThrow: Error?
    init(errorToThrow: Error? = nil) {
        self.errorToThrow = errorToThrow
    }

    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle? {
        if let errorToThrow { throw errorToThrow }
        return nil
    }
}

final class APIClientTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!
    private var cacheDir: URL!
    private var cache: ProtectedCacheStore!
    private var keys: InMemoryDeviceKeysProvider!
    private var client: APIClient!

    override func setUp() {
        super.setUp()
        suiteName = "APIClientTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        cacheDir = FileManager.default.temporaryDirectory.appendingPathComponent("oa-cache-test-\(UUID().uuidString)", isDirectory: true)
        cache = ProtectedCacheStore(directory: cacheDir, ttl: 86_400)
        keys = InMemoryDeviceKeysProvider()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        client = APIClient(
            sessionConfiguration: config,
            userDefaults: defaults,
            cache: cache,
            deviceKeys: keys,
            biometricAuth: MockBiometricAuthProvider()
        )
    }

    override func tearDown() {
        MockURLProtocol.handler = nil
        cache.clear()
        defaults.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    private func pairClient() async throws {
        MockURLProtocol.handler = { req, _ in
            XCTAssertEqual(req.httpMethod, "POST")
            XCTAssertEqual(req.url?.path, "/api/v1/devices/register")
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"device_id":"dev_test_1","user":"tester@example.com"}"#.utf8))
        }
        try await client.register(payload: PairingPayload(v: 1, url: "https://oa.example.com/", code: "CODE123"), name: "Unit Test Phone")
        XCTAssertEqual(client.pairing?.baseURL, "https://oa.example.com")
        XCTAssertEqual(client.pairing?.deviceId, "dev_test_1")
        XCTAssertTrue(client.isPaired)
    }

    private func verifyRequestSignature(_ req: URLRequest, body: Data?) throws {
        let device = req.value(forHTTPHeaderField: "X-OA-Device")
        let ts = req.value(forHTTPHeaderField: "X-OA-Timestamp")
        let nonce = req.value(forHTTPHeaderField: "X-OA-Nonce")
        let sigB64 = req.value(forHTTPHeaderField: "X-OA-Signature")
        XCTAssertEqual(device, "dev_test_1")
        XCTAssertNotNil(ts)
        XCTAssertNotNil(nonce)
        XCTAssertNotNil(sigB64)
        let url = try XCTUnwrap(req.url)
        let pathWithQuery = url.path + (url.query.map { "?\($0)" } ?? "")
        let bodyData = body ?? Data()
        let hash = SHA256.hash(data: bodyData).map { String(format: "%02x", $0) }.joined()
        let canonical = [req.httpMethod ?? "", pathWithQuery, ts!, nonce!, hash].joined(separator: "\n")
        let der = try XCTUnwrap(Data(base64Encoded: sigB64!))
        let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
        XCTAssertTrue(keys.requestKey.publicKey.isValidSignature(signature, for: Data(canonical.utf8)))
    }

    func testMutationsStrictlyUsePostWithValidP256CanonicalSignature() async throws {
        try await pairClient()

        var seenMethods: [(String, String)] = []
        MockURLProtocol.handler = { req, body in
            try self.verifyRequestSignature(req, body: body)
            seenMethods.append((req.httpMethod ?? "", req.url?.path ?? ""))
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if req.url?.path == "/api/v1/tasks/t_1" {
                let jsonObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])
                XCTAssertTrue(jsonObj["deadline"] is NSNull)
                return (resp, Data(#"{"ok":true}"#.utf8))
            }
            if req.url?.path == "/api/v1/assistant/audio/local" {
                return (resp, Data(#"{"text":"你好","duration_s":1.2,"save_id":"s_1"}"#.utf8))
            }
            if req.url?.path == "/api/v1/settings/key" {
                return (resp, Data(#"{"llm":{"provider":"anthropic","model":"m","base_url":"","api_key_env":"ANTHROPIC_API_KEY","max_steps":10,"tool_result_chars":8000,"total_chars":100000,"claude_code":{"cli_path":"a","model":"","timeout_ms":60000,"use_subscription":true},"antigravity":{"cli_path":"b","model":"","timeout_ms":60000}},"keys":{"ANTHROPIC_API_KEY":"saved"},"context":{"role":"r","supervised_units":["u"],"domains":["d"],"style_rules":[],"default_opinion_when_no_task":"已阅。"},"ocr":{"paddle":{"enabled":true,"max_pages_per_attachment":20,"available":true}},"readonly":{"allowed_logins":[],"allowed_origins":[],"oa_base_url":"https://oa","cdp_endpoint":"http://127.0.0.1:9222","data_dir":"/d","config_file":"/c"},"system":{"security":{"enabled":false,"processing_mode":"non_sensitive","trusted_devices_count":0,"public_sources_count":0},"internal_llm":{"configured":false,"base_url":"","model":""},"audio":{"enabled":false,"inboxes":[],"ffprobe_exists":false},"asr":{"python_configured":false,"python_exists":false,"models_exists":false},"cloud":{"enabled":false,"collection":"c"},"scheduler":{"enabled":false},"reminders":{"enabled":false,"daily_at":"09:00","advance_days":3,"meeting_minutes":30},"push":{"enabled":false,"daily_at":"09:00"},"backup":{"keep":30}},"status":{"claude_cli_exists":false,"agy_cli_exists":false,"reviewer":"m"}}"#.utf8))
            }
            if req.url?.path == "/api/v1/devices/d_2/revoke" {
                return (resp, Data(#"{"ok":true}"#.utf8))
            }
            return (resp, Data(#"{"card_id":"c1","batch_id":"b1","seq":1,"request_id":"101","title":"t","received_at":null,"sender":null,"status":"ready","card":null,"draft_opinion":null,"final_opinion":"已阅。","error":null,"operation_id":null,"usage":null,"archive":null,"archive_status":"none","updated_at":1}"#.utf8))
        }

        _ = try await client.saveOpinion("c1", "已阅。")
        _ = try await client.updateArchive("c1", archive: Archive(handling: ["info"], domains: [], tasks: []), excluded: false)
        _ = try await client.updateTaskItem("t_1", status: "done", deadline: .null, progress: "完成")
        _ = try await client.transcribeLocalAudio(base64Audio: "AAAA", format: "m4a", name: "a.m4a")
        _ = try await client.setApiKey(env: "ANTHROPIC_API_KEY", key: "k")
        _ = try await client.revokeDevice("d_2")

        XCTAssertEqual(seenMethods.count, 6)
        for (method, _) in seenMethods {
            XCTAssertEqual(method, "POST")
        }
    }

    func testServerErrorDecodingAnd403WipesCacheAndGetDataReturnsBinary() async throws {
        try await pairClient()
        try cache.save(Data("sensitive".utf8), name: "draft_1")
        XCTAssertNotNil(cache.load(name: "draft_1"))

        MockURLProtocol.handler = { req, _ in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
            let payload = #"{"error":{"code":"POLICY_DENIED","message":"权限不足","retryable":false,"needs_user_action":true}}"#
            return (resp, Data(payload.utf8))
        }

        do {
            let _: MeInfo = try await client.me()
            XCTFail("Expected APIError.server")
        } catch let error as APIError {
            XCTAssertEqual(error.errorCode, "POLICY_DENIED")
            XCTAssertFalse(error.retryable)
            XCTAssertTrue(error.needsUserAction)
        }
        XCTAssertNil(cache.load(name: "draft_1"))

        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        MockURLProtocol.handler = { req, _ in
            XCTAssertEqual(req.httpMethod, "GET")
            XCTAssertEqual(req.url?.path, "/api/v1/cards/c1/evidence")
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "image/png"])!
            return (resp, pngBytes)
        }
        let fetched = try await client.cardEvidenceImage("c1", attachmentId: "101:a1", unit: "p1")
        XCTAssertEqual(fetched, pngBytes)
    }

    func testBuildPathPercentEncodesLiteralPlusAsPercent2B() async throws {
        try await pairClient()
        var capturedQuery: String?
        MockURLProtocol.handler = { req, body in
            try self.verifyRequestSignature(req, body: body)
            capturedQuery = req.url?.query
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"results":[]}"#.utf8))
        }
        _ = try await client.kbSearch(query: "A+B", includeInactive: false)
        XCTAssertEqual(capturedQuery, "q=A%2BB&inactive=0")
    }
}
