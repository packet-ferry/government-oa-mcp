// Core shared models for authentication, status, SSE events, errors, and generic JSON preservation.
import Foundation

/// Arbitrary JSON value used to preserve unedited fields across round-trips.
enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    var numberValue: Double? {
        if case .number(let d) = self { return d }
        return nil
    }

    var intValue: Int? {
        if case .number(let d) = self { return Int(d) }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }
}

/// Helper for POST patch fields where `nil` means "clear field" (`null`) and `.unchanged` omits the key.
enum PatchValue<T: Encodable & Sendable>: Sendable {
    case unchanged
    case null
    case value(T)
}

struct APIErrorPayload: Codable, Hashable, Sendable {
    let code: String
    let message: String
    let retryable: Bool?
    let needs_user_action: Bool?
    let details: [String: JSONValue]?
}

struct APIErrorEnvelope: Codable, Sendable {
    let error: APIErrorPayload
}

/// 配对二维码内容
struct PairingPayload: Codable, Hashable, Sendable {
    let v: Int
    let url: String
    let code: String
}

struct Pairing: Codable, Hashable, Sendable {
    var baseURL: String
    var deviceId: String
    var user: String
}

struct RegisterResult: Codable, Sendable {
    let device_id: String
    let user: String
}

struct ServerEvent: Codable, Hashable, Sendable {
    let type: String
    let batch_id: String?
    let card_id: String?
    let status: String?
    let message: String?
    let state: String?
}

struct Reminders: Codable, Hashable, Sendable {
    let overdue: Int
    let soon: Int
    let open: Int
}

struct MeInfo: Codable, Hashable, Sendable {
    struct Device: Codable, Hashable, Sendable {
        let device_id: String
        let name: String
        let platform: String
    }

    let user: String
    let device: Device
    let model: String
    let running_batch: String?
    let reminders: Reminders
}

struct SummaryInfo: Codable, Hashable, Sendable {
    let ready: Int
    let unknown: Int
    let running_batch: String?
    let reminders: Reminders
    let model: String
    let push: Bool
    let devices: Int
}

/// Named `OAConnectionStatus` to avoid colliding with `GongwenMac`'s `LocalService.ConnectionStatus`.
struct OAConnectionStatus: Codable, Hashable, Sendable {
    struct AccountInfo: Codable, Hashable, Sendable {
        let id: String?
        let name: String?
        let verified: Bool?
        let source: String?
    }

    struct LayerStatus: Codable, Hashable, Sendable {
        let name: String
        let ok: Bool
        let code: String?
    }

    let overall: String
    let login: LoginStep?
    let account: AccountInfo?
    let recommendations: [String]?
    let layers: [LayerStatus]?
}

struct LoginStep: Codable, Hashable, Sendable {
    let state: String
    let message: String?
    let otp_sent: Bool?
}

struct LoginResponse: Codable, Sendable {
    let login: LoginStep?
}

struct OkResult: Codable, Sendable {
    let ok: Bool?
}

struct RetryCount: Codable, Sendable {
    let count: Int
}

struct BatchStarted: Codable, Sendable {
    let batch_id: String
}

struct ConfirmResult: Codable, Sendable {
    let preview_id: String
    let count: Int
}

struct TokenUsage: Codable, Hashable, Sendable {
    let input: Int
    let output: Int
}
