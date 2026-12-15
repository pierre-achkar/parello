import XCTest
import Foundation
@testable import ParelloDesktopCore

private final class PasteAckURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private func requestBody(_ request: URLRequest) throws -> Data {
    if let body = request.httpBody { return body }
    let stream = try XCTUnwrap(request.httpBodyStream)
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count < 0 { throw stream.streamError ?? URLError(.cannotDecodeContentData) }
        if count == 0 { break }
        data.append(buffer, count: count)
    }
    return data
}

final class DictationTransportTests: XCTestCase {
    func testControlFramesAreTextWhileAudioFramesAreBinary() throws {
        let sessionID = UUID()
        var sequence = DictationOutboundSequencer(sessionID: sessionID)
        let commands: [(DictationCommandType, Data)] = try [
            (.start, sequence.command(.start, payload: ["language": .string("auto")])),
            (.stop, sequence.command(.stop, payload: [:])),
            (.cancel, sequence.command(.cancel, payload: [:])),
        ]

        for (expectedType, command) in commands {
            switch DictationWebSocketMessage.command(command) {
            case .string(let text):
                let decoded = try CommandEnvelope.decode(Data(text.utf8))
                XCTAssertEqual(decoded.type, expectedType)
                XCTAssertEqual(decoded.sessionID, sessionID)
            case .data:
                XCTFail("Control commands must use a JSON text frame.")
            @unknown default:
                XCTFail("Control commands must use a supported WebSocket frame.")
            }
        }

        let audio = try AudioFrame(sessionID: sessionID, sequence: 0, samples: [0.25]).encodeData()
        switch DictationWebSocketMessage.audio(audio) {
        case .data(let data):
            XCTAssertEqual(try AudioFrame.decode(data).samples, [0.25])
        case .string:
            XCTFail("Captured audio must remain a binary WebSocket frame.")
        @unknown default:
            XCTFail("Captured audio must use a supported WebSocket frame.")
        }
    }

    func testOutboundMessagesShareOneIncreasingSessionSequence() throws {
        let sessionID = UUID()
        var sequence = DictationOutboundSequencer(sessionID: sessionID)

        let start = try CommandEnvelope.decode(sequence.command(.start, payload: ["language": .string("auto")]))
        let capturedAudio = try AudioFrame(sessionID: sessionID, sequence: 0, samples: [0.25, -0.25]).encodeData()
        let audio = try AudioFrame.decode(sequence.audio(capturedAudio))
        let stop = try CommandEnvelope.decode(sequence.command(.stop, payload: [:]))

        XCTAssertEqual(start.sequence, 0)
        XCTAssertEqual(audio.sequence, 1)
        XCTAssertEqual(audio.samples, [0.25, -0.25])
        XCTAssertEqual(stop.sequence, 2)
    }

    func testOutboundSequencerRejectsAudioFromAnotherSession() throws {
        var sequence = DictationOutboundSequencer(sessionID: UUID())
        let foreignAudio = try AudioFrame(sessionID: UUID(), sequence: 0, samples: [0.5]).encodeData()

        XCTAssertThrowsError(try sequence.audio(foreignAudio))
    }

    func testHistoryPasteAcknowledgementUsesTheAuthenticatedLocalEndpoint() async throws {
        let recordID = UUID()
        let sessionID = UUID()
        let endpoint = BackendEndpoint(
            port: 45678,
            token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
            pid: 123
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PasteAckURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        PasteAckURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/api/dictation-history/\(recordID.uuidString.lowercased())/paste")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"),
                           "Bearer unit-test-token-abcdefghijklmnopqrstuvwxyz")
            let body = try requestBody(request)
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
            XCTAssertEqual(object["session_id"], sessionID.uuidString.lowercased())
            XCTAssertEqual(object["status"], "verified")
            XCTAssertEqual(object["reason"], "insertedVerified")
            return (HTTPURLResponse(url: request.url!, statusCode: 200,
                                    httpVersion: "HTTP/1.1", headerFields: nil)!, Data("{}".utf8))
        }

        let transport = try DictationSocketTransport(endpoint: endpoint, sessionID: sessionID,
                                                     urlSession: session)
        try await transport.acknowledgePaste(
            recordID: recordID,
            sessionID: sessionID,
            outcome: PasteOutcome(status: .verified, reason: .insertedVerified)
        )
        await transport.close()
        PasteAckURLProtocol.handler = nil
    }

    func testPasteAcknowledgementRequiresAnActuallySavedHistoryRecord() {
        let recordID = UUID()

        XCTAssertNil(savedHistoryRecordID(from: [
            "history_status": .string("disabled"),
            "history_id": .string(recordID.uuidString),
        ]))
        XCTAssertNil(savedHistoryRecordID(from: [
            "history_status": .string("saved"),
            "history_id": .string("not-a-uuid"),
        ]))
        XCTAssertEqual(savedHistoryRecordID(from: [
            "history_status": .string("saved"),
            "history_id": .string(recordID.uuidString),
        ]), recordID)
    }
}
