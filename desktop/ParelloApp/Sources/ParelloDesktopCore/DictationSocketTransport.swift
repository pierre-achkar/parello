import Foundation

enum DictationWebSocketMessage {
    static func command(_ data: Data) -> URLSessionWebSocketTask.Message {
        .string(String(decoding: data, as: UTF8.self))
    }

    static func audio(_ data: Data) -> URLSessionWebSocketTask.Message {
        .data(data)
    }
}

func savedHistoryRecordID(from payload: [String: JSONValue]) -> UUID? {
    guard payload["history_status"] == .string("saved"),
          case let .string(value)? = payload["history_id"] else {
        return nil
    }
    return UUID(uuidString: value)
}

struct DictationOutboundSequencer {
    let sessionID: UUID
    private var nextSequence: UInt64 = 0

    init(sessionID: UUID) {
        self.sessionID = sessionID
    }

    mutating func command(_ type: DictationCommandType, payload: [String: JSONValue]) throws -> Data {
        try CommandEnvelope(
            version: 1,
            sessionID: sessionID,
            sequence: takeSequence(),
            type: type,
            payload: payload
        ).encodeData()
    }

    mutating func audio(_ data: Data) throws -> Data {
        let frame = try AudioFrame.decode(data)
        guard frame.sessionID == sessionID else {
            throw DictationProtocolError("session_mismatch", "Audio belongs to another dictation session")
        }
        return try AudioFrame(sessionID: sessionID, sequence: takeSequence(), samples: frame.samples).encodeData()
    }

    private mutating func takeSequence() throws -> UInt64 {
        guard nextSequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("invalid_sequence", "The dictation session exceeded its sequence limit")
        }
        defer { nextSequence += 1 }
        return nextSequence
    }
}

actor DictationSocketTransport {
    private let sessionID: UUID
    private let endpoint: BackendEndpoint
    private let urlSession: URLSession
    private let socket: URLSessionWebSocketTask
    private var sequencer: DictationOutboundSequencer
    private var incomingSequence = SequenceTracker()

    init(endpoint: BackendEndpoint, sessionID: UUID, urlSession: URLSession = .shared) throws {
        self.sessionID = sessionID
        self.endpoint = endpoint
        self.urlSession = urlSession
        sequencer = DictationOutboundSequencer(sessionID: sessionID)
        socket = urlSession.webSocketTask(with: try endpoint.authorizedWebSocketRequest(path: "/api/dictation"))
    }

    /// `practice` sessions (setup's "Try it") are never saved to history or polished.
    func start(practice: Bool = false) async throws {
        socket.resume()
        let data = try sequencer.command(.start, payload: [
            "practice": .bool(practice),
            "language": .string("auto"),
            "preference": .string("fast"),
            "cleanup": .bool(true),
            "transform": .null,
        ])
        try await socket.send(DictationWebSocketMessage.command(data))
    }

    func sendAudio(_ capturedData: Data) async throws {
        let data = try sequencer.audio(capturedData)
        try await socket.send(DictationWebSocketMessage.audio(data))
    }

    func stop() async throws {
        let data = try sequencer.command(.stop, payload: [:])
        try await socket.send(DictationWebSocketMessage.command(data))
    }

    func cancel() async {
        if let data = try? sequencer.command(.cancel, payload: [:]) {
            try? await socket.send(DictationWebSocketMessage.command(data))
        }
        socket.cancel(with: .goingAway, reason: nil)
    }

    func receive() async throws -> EventEnvelope {
        let message = try await socket.receive()
        let data: Data
        switch message {
        case .data(let value): data = value
        case .string(let value): data = Data(value.utf8)
        @unknown default:
            NSLog("Parello: The local dictation service sent an unsupported message.")
            throw DictationProtocolError("invalid_event", "That dictation did not work. Try again.")
        }
        let event = try EventEnvelope.decode(data)
        guard event.sessionID == sessionID else {
            NSLog("Parello: The local dictation service returned another session.")
            throw DictationProtocolError("session_mismatch", "That dictation did not work. Try again.")
        }
        try incomingSequence.accept(sessionID: sessionID, sequence: event.sequence)
        return event
    }

    func acknowledgePaste(recordID: UUID, sessionID: UUID, outcome: PasteOutcome) async throws {
        guard sessionID == self.sessionID else {
            throw DictationProtocolError("invalid_history_ack", "Paste acknowledgement does not match this session")
        }
        var request = try endpoint.authorizedRequest(
            path: "/api/dictation-history/\(recordID.uuidString.lowercased())/paste"
        )
        request.httpMethod = "POST"
        request.timeoutInterval = 1.5
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "session_id": sessionID.uuidString.lowercased(),
            "status": outcome.status.rawValue,
            "reason": outcome.reason.rawValue,
        ])
        let (_, response) = try await urlSession.data(for: request)
        guard let response = response as? HTTPURLResponse, response.statusCode == 200 else {
            NSLog("Parello: The local service could not record the paste outcome.")
            throw DictationProtocolError("history_ack_failed", "That dictation did not work. Try again.")
        }
    }

    func close() {
        socket.cancel(with: .normalClosure, reason: nil)
    }
}
