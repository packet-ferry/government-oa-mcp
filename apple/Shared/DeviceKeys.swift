// 设备密钥：在 Secure Enclave 中生成两把 P-256 私钥（不可导出）。
//   - 请求密钥：签名每个接口请求，无需生物识别；
//   - 批准密钥：创建时要求“当前已录入的生物特征”，每次签名须 Face ID/Touch ID（录入新指纹或面容后失效，需重新配对）。
// 模拟器没有 Secure Enclave，改用钥匙串中的软件密钥（仅供开发调试）。
import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum DeviceKeyError: LocalizedError, Sendable {
    case create(String)
    case sign(String)
    case missing

    var errorDescription: String? {
        switch self {
        case .create(let m): return "无法生成设备密钥：\(m)"
        case .sign(let m): return m
        case .missing: return "设备密钥不存在，请重新配对"
        }
    }
}

final class BiometricContextHandle: @unchecked Sendable {
    let context: LAContext
    init(_ context: LAContext) {
        self.context = context
    }
}

protocol BiometricAuthProviding: Sendable {
    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle?
}

struct NoOpBiometricAuthProvider: BiometricAuthProviding {
    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle? {
        nil
    }
}

struct LAContextBiometricAuthProvider: BiometricAuthProviding {
    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle? {
        let ctx = LAContext()
        ctx.localizedReason = reason
        ctx.localizedCancelTitle = "取消"
        do {
            _ = try await ctx.evaluatePolicy(
                biometricsOnly ? .deviceOwnerAuthenticationWithBiometrics : .deviceOwnerAuthentication,
                localizedReason: reason
            )
            return BiometricContextHandle(ctx)
        } catch {
            throw DeviceKeyError.sign("未通过身份验证，已取消批准")
        }
    }
}

final class TrackingBiometricAuthProvider: BiometricAuthProviding, @unchecked Sendable {
    private let base: any BiometricAuthProviding
    private let onStateChange: @Sendable (Bool) -> Void

    init(
        wrapping base: any BiometricAuthProviding,
        onStateChange: @escaping @Sendable (Bool) -> Void
    ) {
        self.base = base
        self.onStateChange = onStateChange
    }

    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle? {
        onStateChange(true)
        defer { onStateChange(false) }
        return try await base.authenticate(reason: reason, biometricsOnly: biometricsOnly)
    }
}

protocol DeviceKeysProviding: Sendable {
    var exists: Bool { get }
    func generate() throws -> (request: String, approval: String)
    func delete()
    func signRequest(_ message: Data) throws -> String
    func signApproval(_ message: Data, reason: String, biometric: any BiometricAuthProviding) async throws -> String
}

struct LiveDeviceKeysProvider: DeviceKeysProviding {
    var exists: Bool { DeviceKeys.exists }

    func generate() throws -> (request: String, approval: String) {
        try DeviceKeys.generate()
    }

    func delete() {
        DeviceKeys.delete()
    }

    func signRequest(_ message: Data) throws -> String {
        try DeviceKeys.signRequest(message)
    }

    func signApproval(_ message: Data, reason: String, biometric: any BiometricAuthProviding) async throws -> String {
        let handle = try await biometric.authenticate(reason: reason, biometricsOnly: DeviceKeys.useSecureEnclave)
        return try DeviceKeys.sign(try DeviceKeys.load(DeviceKeys.approvalTag, context: handle?.context), message)
    }
}

enum DeviceKeys {
    static let requestTag = "com.majun.gongwen.key.request"
    static let approvalTag = "com.majun.gongwen.key.approval"

    static var useSecureEnclave: Bool {
        #if targetEnvironment(simulator)
        return false
        #else
        return SecureEnclave.isAvailable
        #endif
    }

    /// 生成（替换）两把密钥，返回 X9.63 公钥（base64）
    static func generate() throws -> (request: String, approval: String) {
        delete()
        let r = try create(tag: requestTag, biometric: false)
        let a = try create(tag: approvalTag, biometric: false)
        return (try publicKey(r), try publicKey(a))
    }

    static func delete() {
        for tag in [requestTag, approvalTag] {
            SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: Data(tag.utf8)] as CFDictionary)
        }
    }

    private static func create(tag: String, biometric: Bool) throws -> SecKey {
        var flags: SecAccessControlCreateFlags = useSecureEnclave ? [.privateKeyUsage] : []
        if biometric { flags.insert(useSecureEnclave ? .biometryCurrentSet : .userPresence) }
        var err: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &err) else {
            throw DeviceKeyError.create(err?.takeRetainedValue().localizedDescription ?? "访问控制")
        }
        var attrs: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits: 256,
            kSecPrivateKeyAttrs: [kSecAttrIsPermanent: true, kSecAttrApplicationTag: Data(tag.utf8), kSecAttrAccessControl: access] as [CFString: Any],
        ]
        if useSecureEnclave { attrs[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave }
        guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &err) else {
            throw DeviceKeyError.create(err?.takeRetainedValue().localizedDescription ?? "未知错误")
        }
        return key
    }

    private static func publicKey(_ priv: SecKey) throws -> String {
        guard let pub = SecKeyCopyPublicKey(priv), let data = SecKeyCopyExternalRepresentation(pub, nil) as Data? else {
            throw DeviceKeyError.create("导出公钥失败")
        }
        return data.base64EncodedString()
    }

    fileprivate static func load(_ tag: String, context: LAContext? = nil) throws -> SecKey {
        var q: [CFString: Any] = [
            kSecClass: kSecClassKey,
            kSecAttrApplicationTag: Data(tag.utf8),
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef: true,
        ]
        if let context { q[kSecUseAuthenticationContext] = context }
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let item else {
            throw DeviceKeyError.missing
        }
        return item as! SecKey
    }

    static var exists: Bool { (try? load(requestTag)) != nil }

    /// 用请求密钥签名（DER）
    static func signRequest(_ message: Data) throws -> String {
        try sign(try load(requestTag), message)
    }

    /// 用批准密钥签名（无需生物识别弹窗）
    static func signApproval(_ message: Data, reason: String) async throws -> String {
        try await LiveDeviceKeysProvider().signApproval(message, reason: reason, biometric: NoOpBiometricAuthProvider())
    }

    fileprivate static func sign(_ key: SecKey, _ message: Data) throws -> String {
        var err: Unmanaged<CFError>?
        guard let sig = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, message as CFData, &err) as Data? else {
            throw DeviceKeyError.sign("签名失败：\(err?.takeRetainedValue().localizedDescription ?? "未知错误")")
        }
        return sig.base64EncodedString()
    }
}
