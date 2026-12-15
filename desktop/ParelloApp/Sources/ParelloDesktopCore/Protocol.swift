import Foundation
import CoreFoundation

public struct DictationProtocolError: Error, Equatable, LocalizedError, Sendable {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

public enum DictationProtocolConstants {
    /// JSON sequence numbers stay within JavaScript's exact integer range.
    public static let maxSequence: UInt64 = 9_007_199_254_740_991
}

private struct DynamicCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init(_ stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(stringValue: String) {
        self.init(stringValue)
    }

    init?(intValue: Int) {
        self.stringValue = String(intValue)
        self.intValue = intValue
    }
}

private enum EnvelopeWireValidation {
    private static let keys: Set<String> = ["version", "session_id", "seq", "type", "payload"]

    static func object(from data: Data, label: String) throws -> [String: Any] {
        guard
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            Set(object.keys) == keys
        else {
            throw DictationProtocolError("invalid_envelope", "\(label) must contain exactly the v1 envelope fields")
        }
        return object
    }

    static func uuid(_ string: String) -> UUID? {
        let bytes = Array(string.utf8)
        guard bytes.count == 36 else { return nil }
        for index in bytes.indices {
            if [8, 13, 18, 23].contains(index) {
                guard bytes[index] == 45 else { return nil }
            } else {
                let byte = bytes[index]
                guard (48...57).contains(byte) || (65...70).contains(byte) || (97...102).contains(byte) else {
                    return nil
                }
            }
        }
        return UUID(uuidString: string)
    }

    static func integerToken(_ value: Any?, maximum: UInt64, field: String, errorCode: String? = nil) throws -> UInt64 {
        let code = errorCode ?? "invalid_\(field)"
        guard
            let number = value as? NSNumber,
            CFGetTypeID(number) != CFBooleanGetTypeID()
        else {
            throw DictationProtocolError(code, "\(field) must be an unsigned integer")
        }
        let numberType = String(cString: number.objCType)
        guard
            numberType != "f",
            numberType != "d",
            let integer = UInt64(number.stringValue),
            integer <= maximum
        else {
            throw DictationProtocolError(code, "\(field) must be an exact unsigned integer in range")
        }
        return integer
    }

    static func validateWireFields(in object: [String: Any]) throws {
        let version = try integerToken(object["version"], maximum: UInt64.max, field: "version", errorCode: "unsupported_version")
        guard version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        _ = try integerToken(object["seq"], maximum: DictationProtocolConstants.maxSequence, field: "sequence")
        guard let value = object["session_id"] as? String, uuid(value) != nil else {
            throw DictationProtocolError("invalid_session_id", "session_id must use canonical UUID formatting")
        }
    }
}

public enum DictationState: String, CaseIterable, Sendable {
    case idle, loading, ready, capturing, transcribing, cleaning, inserting, completed, cancelled, failed

    public var isTerminal: Bool {
        self == .completed || self == .cancelled || self == .failed
    }
}

public enum DictationCommandType: String, Codable, CaseIterable, Sendable {
    case start, stop, cancel
}

public enum ServerEventType: String, Codable, CaseIterable, Sendable {
    case loading, ready, partial, transcribing, cleaning, result, cancelled, error
}

public enum LanguageOutcome: String, Codable, CaseIterable, Sendable {
    case detected, explicit, unsupported, unknown
}

public enum ModelStatus: String, Codable, CaseIterable, Sendable {
    case loading, ready, missing, unsupported, failed
}

public enum CleanupStatus: String, Codable, CaseIterable, Sendable {
    case skipped, completed, failed, pending
}

public enum PasteStatus: String, Codable, CaseIterable, Sendable {
    case notAttempted = "not_attempted"
    case dispatched
    case verified
    case copied
    case failed
}

public enum SessionReducer {
    private static let knownEvents: Set<String> = Set(
        DictationCommandType.allCases.map(\.rawValue)
        + ServerEventType.allCases.map(\.rawValue)
        + ["audio", "inserted"]
    )

    private static let transitions: [String: DictationState] = [
        "idle:start": .loading,
        "idle:loading": .loading,
        "loading:loading": .loading,
        "loading:ready": .ready,
        "ready:audio": .capturing,
        "capturing:audio": .capturing,
        "capturing:partial": .capturing,
        "capturing:stop": .transcribing,
        "capturing:transcribing": .transcribing,
        "transcribing:transcribing": .transcribing,
        "transcribing:cleaning": .cleaning,
        "cleaning:cleaning": .cleaning,
        "transcribing:result": .inserting,
        "cleaning:result": .inserting,
        "inserting:inserted": .completed,
    ]

    public static func next(state: String, event: String) throws -> String {
        guard let current = DictationState(rawValue: state) else {
            throw DictationProtocolError("unknown_state", "Unknown dictation state: \(state)")
        }
        guard knownEvents.contains(event) else {
            throw DictationProtocolError("unknown_event", "Unknown dictation event: \(event)")
        }
        if current.isTerminal { return current.rawValue }
        if event == "cancel" || event == "cancelled" { return DictationState.cancelled.rawValue }
        if event == "error" { return DictationState.failed.rawValue }
        let key = "\(state):\(event)"
        guard let next = transitions[key] else {
            throw DictationProtocolError("invalid_transition", "Event \(event) is not allowed while session is \(state)")
        }
        return next.rawValue
    }
}

public indirect enum JSONValue: Codable, Equatable, Sendable {
    case object([String: JSONValue])
    case array([JSONValue])
    case string(String)
    case integer(Int64)
    case number(Double)
    case bool(Bool)
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.typeMismatch(
                JSONValue.self,
                .init(codingPath: decoder.codingPath, debugDescription: "Expected a JSON value")
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .integer(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

public struct CommandEnvelope: Codable, Equatable, Sendable {
    public let version: Int
    public let sessionID: UUID
    public let sequence: UInt64
    public let type: DictationCommandType
    public let payload: [String: JSONValue]

    enum CodingKeys: String, CodingKey {
        case version, sessionID = "session_id", sequence = "seq", type, payload
    }

    public static let maxEncodedBytes = 64 * 1024

    public init(
        version: Int,
        sessionID: UUID,
        sequence: UInt64,
        type: DictationCommandType,
        payload: [String: JSONValue]
    ) {
        self.version = version
        self.sessionID = sessionID
        self.sequence = sequence
        self.type = type
        self.payload = payload
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == ["version", "session_id", "seq", "type", "payload"] else {
            throw DictationProtocolError("invalid_envelope", "Command must contain exactly the v1 envelope fields")
        }
        version = try container.decode(Int.self, forKey: DynamicCodingKey("version"))
        guard version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        let sessionValue = try container.decode(String.self, forKey: DynamicCodingKey("session_id"))
        guard let parsedSessionID = EnvelopeWireValidation.uuid(sessionValue) else {
            throw DictationProtocolError("invalid_session_id", "session_id must use canonical UUID formatting")
        }
        sessionID = parsedSessionID
        sequence = try container.decode(UInt64.self, forKey: DynamicCodingKey("seq"))
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        type = try container.decode(DictationCommandType.self, forKey: DynamicCodingKey("type"))
        payload = try container.decode([String: JSONValue].self, forKey: DynamicCodingKey("payload"))
    }

    public static func decode(_ data: Data) throws -> CommandEnvelope {
        guard data.count <= maxEncodedBytes else {
            throw DictationProtocolError("control_too_large", "Control messages are limited to 64 KiB")
        }
        let object = try EnvelopeWireValidation.object(from: data, label: "Command")
        try EnvelopeWireValidation.validateWireFields(in: object)
        let command: CommandEnvelope
        do {
            command = try JSONDecoder().decode(CommandEnvelope.self, from: data)
        } catch {
            throw DictationProtocolError("invalid_envelope", "Command fields do not match the v1 envelope")
        }
        guard command.version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        return command
    }

    public func encodeData() throws -> Data {
        guard version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(self)
        guard data.count <= Self.maxEncodedBytes else {
            throw DictationProtocolError("control_too_large", "Control messages are limited to 64 KiB")
        }
        return data
    }
}

public struct EventEnvelope: Codable, Equatable, Sendable {
    public let version: Int
    public let sessionID: UUID
    public let sequence: UInt64
    public let type: ServerEventType
    public let payload: [String: JSONValue]

    enum CodingKeys: String, CodingKey {
        case version, sessionID = "session_id", sequence = "seq", type, payload
    }

    public static let maxResultEventBytes = 256 * 1024

    public init(
        version: Int,
        sessionID: UUID,
        sequence: UInt64,
        type: ServerEventType,
        payload: [String: JSONValue]
    ) {
        self.version = version
        self.sessionID = sessionID
        self.sequence = sequence
        self.type = type
        self.payload = payload
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        guard Set(container.allKeys.map(\.stringValue)) == ["version", "session_id", "seq", "type", "payload"] else {
            throw DictationProtocolError("invalid_envelope", "Event must contain exactly the v1 envelope fields")
        }
        version = try container.decode(Int.self, forKey: DynamicCodingKey("version"))
        guard version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        let sessionValue = try container.decode(String.self, forKey: DynamicCodingKey("session_id"))
        guard let parsedSessionID = EnvelopeWireValidation.uuid(sessionValue) else {
            throw DictationProtocolError("invalid_session_id", "session_id must use canonical UUID formatting")
        }
        sessionID = parsedSessionID
        sequence = try container.decode(UInt64.self, forKey: DynamicCodingKey("seq"))
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        type = try container.decode(ServerEventType.self, forKey: DynamicCodingKey("type"))
        payload = try container.decode([String: JSONValue].self, forKey: DynamicCodingKey("payload"))
    }

    public static func decode(_ data: Data) throws -> EventEnvelope {
        let object = try EnvelopeWireValidation.object(from: data, label: "Event")
        try EnvelopeWireValidation.validateWireFields(in: object)
        let event: EventEnvelope
        do {
            event = try JSONDecoder().decode(EventEnvelope.self, from: data)
        } catch {
            throw DictationProtocolError("invalid_envelope", "Event fields do not match the v1 envelope")
        }
        guard event.version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        if event.type == .result && data.count > maxResultEventBytes {
            throw DictationProtocolError("result_too_large", "Result events are limited to 256 KiB")
        }
        return event
    }

    public func encodeData() throws -> Data {
        guard version == 1 else {
            throw DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
        }
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(self)
        if type == .result && data.count > Self.maxResultEventBytes {
            throw DictationProtocolError("result_too_large", "Result events are limited to 256 KiB")
        }
        return data
    }
}

public struct SequenceTracker: Sendable {
    private var lastBySession: [UUID: UInt64] = [:]

    public init() {}

    public mutating func accept(sessionID: UUID, sequence: UInt64) throws {
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        if let previous = lastBySession[sessionID], sequence <= previous {
            throw DictationProtocolError("non_monotonic_sequence", "seq must increase within its session direction")
        }
        lastBySession[sessionID] = sequence
    }
}

public struct AudioFrame: Equatable, Sendable {
    public let sessionID: UUID
    public let sequence: UInt64
    public let samples: [Float]

    public static let sampleRate = 16_000
    public static let maxSamples = sampleRate

    public init(sessionID: UUID, sequence: UInt64, samples: [Float]) {
        self.sessionID = sessionID
        self.sequence = sequence
        self.samples = samples
    }

    public func encodeData() throws -> Data {
        guard (1...Self.maxSamples).contains(samples.count) else {
            throw DictationProtocolError("invalid_audio_sample_count", "Audio frames need 1..16000 samples")
        }
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        guard samples.allSatisfy(\.isFinite) else {
            throw DictationProtocolError("non_finite_audio_sample", "Audio samples must be finite float32 values")
        }

        var data = Data()
        var identifier = sessionID.uuid
        withUnsafeBytes(of: &identifier) { data.append(contentsOf: $0) }
        var littleEndianSequence = sequence.littleEndian
        withUnsafeBytes(of: &littleEndianSequence) { data.append(contentsOf: $0) }
        for sample in samples {
            var littleEndianBits = sample.bitPattern.littleEndian
            withUnsafeBytes(of: &littleEndianBits) { data.append(contentsOf: $0) }
        }
        return data
    }

    public static func decode(_ data: Data) throws -> AudioFrame {
        let headerBytes = 24
        guard data.count >= headerBytes + 4 else {
            throw DictationProtocolError("invalid_audio_frame", "Audio frame needs a header and at least one sample")
        }
        let pcmBytes = data.count - headerBytes
        guard pcmBytes.isMultiple(of: 4) else {
            throw DictationProtocolError("invalid_audio_frame", "Audio frame PCM must contain complete float32 samples")
        }
        let sampleCount = pcmBytes / 4
        guard sampleCount <= maxSamples else {
            throw DictationProtocolError("audio_frame_too_large", "Audio frames are limited to one second")
        }
        let startIndex = data.startIndex
        let sessionEnd = data.index(startIndex, offsetBy: 16)
        let bytes = Array(data[startIndex..<sessionEnd])
        let sessionID = UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
        ))
        let sequenceStart = data.index(startIndex, offsetBy: 16)
        let sequenceEnd = data.index(sequenceStart, offsetBy: 8)
        let sequence = data[sequenceStart..<sequenceEnd].enumerated().reduce(UInt64(0)) { value, item in
            value | (UInt64(item.element) << (item.offset * 8))
        }
        guard sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        }
        var samples: [Float] = []
        samples.reserveCapacity(sampleCount)
        let samplesStart = data.index(startIndex, offsetBy: headerBytes)
        for sampleOffset in 0..<sampleCount {
            let sampleStart = data.index(samplesStart, offsetBy: sampleOffset * 4)
            let sampleEnd = data.index(sampleStart, offsetBy: 4)
            let bits = data[sampleStart..<sampleEnd].enumerated().reduce(UInt32(0)) { value, item in
                value | (UInt32(item.element) << (item.offset * 8))
            }
            let sample = Float(bitPattern: bits)
            guard sample.isFinite else {
                throw DictationProtocolError("non_finite_audio_sample", "Audio samples must be finite float32 values")
            }
            samples.append(sample)
        }
        return AudioFrame(sessionID: sessionID, sequence: sequence, samples: samples)
    }
}

public struct AudioBudget: Sendable {
    public private(set) var acceptedSamples = 0
    public private(set) var queuedSamples = 0
    public private(set) var stopped = false

    public static let maxQueuedSamples = 16_000 * 5
    public static let maxSessionSamples = 16_000 * 120

    public init() {}

    public mutating func accept(sampleCount: Int) throws {
        guard !stopped else {
            throw DictationProtocolError("audio_stream_stopped", "Audio was rejected after the session budget stopped")
        }
        guard (1...16_000).contains(sampleCount) else {
            stopped = true
            throw DictationProtocolError("invalid_audio_sample_count", "Accepted frame sample count must be 1..16000")
        }
        guard acceptedSamples + sampleCount <= Self.maxSessionSamples else {
            stopped = true
            throw DictationProtocolError("session_audio_limit", "Dictation sessions are limited to 120 seconds")
        }
        guard queuedSamples + sampleCount <= Self.maxQueuedSamples else {
            stopped = true
            throw DictationProtocolError("audio_queue_overflow", "Audio queue exceeded five seconds; stop the session")
        }
        acceptedSamples += sampleCount
        queuedSamples += sampleCount
    }

    public mutating func release(sampleCount: Int) throws {
        guard sampleCount >= 0 && sampleCount <= queuedSamples else {
            throw DictationProtocolError("invalid_audio_release", "Cannot release more samples than are queued")
        }
        queuedSamples -= sampleCount
    }
}
