import CryptoKit
import Foundation
import XCTest
@testable import GongwenIOS

final class DeviceKeysBiometricTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!
    private var cache: ProtectedCacheStore!
    private var keys: InMemoryDeviceKeysProvider!

    override func setUp() {
        super.setUp()
        suiteName = "DeviceKeysBiometricTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("oa-bio-\(UUID().uuidString)", isDirectory: true)
        cache = ProtectedCacheStore(directory: dir, ttl: 86_400)
        keys = InMemoryDeviceKeysProvider()
    }

    override func tearDown() {
        MockURLProtocol.handler = nil
        cache.clear()
        defaults.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    private func makeClient(biometric: any BiometricAuthProviding) -> APIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let client = APIClient(
            sessionConfiguration: config,
            userDefaults: defaults,
            cache: cache,
            deviceKeys: keys,
            biometricAuth: biometric
        )
        _ = try? keys.generate()
        client.pairing = Pairing(baseURL: "https://oa.example.com", deviceId: "dev_bio_1", user: "tester@example.com")
        return client
    }

    func testApproveChallengeBiometricSuccessSignsWithApprovalKeyAndConfirms() async throws {
        let client = makeClient(biometric: MockBiometricAuthProvider())
        let challengePayload = #"{"v":1,"challenge_id":"ch_1","preview_id":"pv_1"}"#
        var confirmCalled = false

        MockURLProtocol.handler = { req, body in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            switch req.url?.path {
            case "/api/v1/approve/challenge":
                let payload = """
                {
                  "challenge": { "challenge_id": "ch_1", "payload": \(String(data: try JSONEncoder().encode(challengePayload), encoding: .utf8)!), "expires_at": 9999999999999 },
                  "items": [{ "card_id": "c1", "request_id": "101", "title": "文件1", "opinion": "已阅。" }],
                  "rejected": []
                }
                """
                return (resp, Data(payload.utf8))
            case "/api/v1/approve/confirm":
                confirmCalled = true
                let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])
                XCTAssertEqual(obj["challenge_id"] as? String, "ch_1")
                let sigB64 = try XCTUnwrap(obj["signature"] as? String)
                let der = try XCTUnwrap(Data(base64Encoded: sigB64))
                let sig = try P256.Signing.ECDSASignature(derRepresentation: der)
                XCTAssertTrue(self.keys.approvalKey.publicKey.isValidSignature(sig, for: Data(challengePayload.utf8)))
                XCTAssertFalse(self.keys.requestKey.publicKey.isValidSignature(sig, for: Data(challengePayload.utf8)))
                return (resp, Data(#"{"preview_id":"pv_1","count":1}"#.utf8))
            default:
                XCTFail("Unexpected path \(req.url?.path ?? "")")
                return (resp, Data())
            }
        }

        let (result, rejected) = try await client.approve(cardIds: ["c1"]) { _ in "批准公文" }
        XCTAssertTrue(confirmCalled)
        XCTAssertEqual(result?.preview_id, "pv_1")
        XCTAssertEqual(result?.count, 1)
        XCTAssertTrue(rejected.isEmpty)
    }

    func testApproveAbortsWithoutCallingConfirmWhenBiometricAuthFails() async throws {
        let client = makeClient(biometric: MockBiometricAuthProvider(errorToThrow: DeviceKeyError.sign("未通过身份验证，已取消批准")))
        var confirmCalled = false

        MockURLProtocol.handler = { req, _ in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if req.url?.path == "/api/v1/approve/challenge" {
                return (resp, Data(#"{"challenge":{"challenge_id":"ch_2","payload":"payload","expires_at":9999999999999},"items":[],"rejected":[]}"#.utf8))
            }
            if req.url?.path == "/api/v1/approve/confirm" {
                confirmCalled = true
            }
            return (resp, Data())
        }

        do {
            _ = try await client.approve(cardIds: ["c1"]) { _ in "批准公文" }
            XCTFail("Expected biometric cancellation error")
        } catch let error as DeviceKeyError {
            XCTAssertEqual(error.errorDescription, "未通过身份验证，已取消批准")
        }
        XCTAssertFalse(confirmCalled)
    }
}
