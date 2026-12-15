import Foundation
import ParelloDesktopCore
import XCTest

final class ProtocolTests: XCTestCase {
    func testNativeDictationCommandsRoundTripWithASharedOutgoingSequence() throws {
        let sessionID = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
        let start = CommandEnvelope(
            version: 1,
            sessionID: sessionID,
            sequence: 0,
            type: .start,
            payload: ["language": .string("auto"), "preference": .string("fast"), "cleanup": .bool(true)]
        )
        let stop = CommandEnvelope(
            version: 1,
            sessionID: sessionID,
            sequence: 2,
            type: .stop,
            payload: [:]
        )

        XCTAssertEqual(try CommandEnvelope.decode(start.encodeData()), start)
        XCTAssertEqual(try CommandEnvelope.decode(stop.encodeData()), stop)
    }

    func testStateTransitionsMatchSharedFixtures() throws {
        let fixtures = try loadFixtures()
        for item in fixtures["transitions"] as! [[String: Any]] {
            XCTAssertEqual(
                try SessionReducer.next(state: item["state"] as! String, event: item["event"] as! String),
                item["next"] as! String
            )
        }
    }

    func testInvalidTransitionsAreRejected() throws {
        let fixtures = try loadFixtures()
        for item in fixtures["invalid_transitions"] as! [[String: String]] {
            XCTAssertThrowsError(try SessionReducer.next(state: item["state"]!, event: item["event"]!))
        }
    }

    func testTerminalStatesIgnoreLateEventsAndCannotRestart() throws {
        let fixtures = try loadFixtures()
        let events = Set(
            fixtures["commands"] as! [String]
            + (fixtures["server_events"] as! [String])
            + (fixtures["internal_events"] as! [String])
        )
        for state in fixtures["terminal_states"] as! [String] {
            for event in events {
                XCTAssertEqual(try SessionReducer.next(state: state, event: event), state)
            }
        }
    }

    func testCancelAndErrorCoverEveryPreterminalState() throws {
        let fixtures = try loadFixtures()
        let terminal = Set(fixtures["terminal_states"] as! [String])
        for state in Set(fixtures["states"] as! [String]).subtracting(terminal) {
            XCTAssertEqual(try SessionReducer.next(state: state, event: "cancel"), "cancelled")
            XCTAssertEqual(try SessionReducer.next(state: state, event: "cancelled"), "cancelled")
            XCTAssertEqual(try SessionReducer.next(state: state, event: "error"), "failed")
        }
    }

    func testCommandsMatchSharedValidAndInvalidFixtures() throws {
        let fixtures = try loadFixtures()
        for item in fixtures["command_cases"] as! [[String: Any]] {
            let data: Data
            if let wire = item["wire"] as? String {
                data = Data(wire.utf8)
            } else {
                let raw = item["raw"] as! [String: Any]
                data = try JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys])
            }
            if item["valid"] as! Bool {
                XCTAssertNoThrow(try CommandEnvelope.decode(data), item["name"] as! String)
            } else {
                XCTAssertThrowsError(try CommandEnvelope.decode(data), item["name"] as! String)
            }
        }
    }

    func testDirectCodableDecodingRejectsUnsupportedVersions() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        let raw: [String: Any] = [
            "version": 2,
            "session_id": sessionID.uuidString.lowercased(),
            "seq": 0,
            "type": "start",
            "payload": [:],
        ]
        let data = try JSONSerialization.data(withJSONObject: raw)
        XCTAssertThrowsError(try JSONDecoder().decode(CommandEnvelope.self, from: data))

        var event = raw
        event["type"] = "result"
        XCTAssertThrowsError(try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: event)))
    }

    func testSequencesAreStrictlyMonotonicPerSessionFixtures() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        for testCase in fixtures["sequence_cases"] as! [[String: Any]] {
            var tracker = SequenceTracker()
            var accepted = true
            let sequences = testCase["sequences"] as! [UInt64]
            let sessionIDs = (testCase["session_ids"] as? [String])
                .map { $0.compactMap(UUID.init(uuidString:)) }
                ?? Array(repeating: sessionID, count: sequences.count)
            for (currentSessionID, sequence) in zip(sessionIDs, sequences) {
                do {
                    try tracker.accept(sessionID: currentSessionID, sequence: sequence)
                } catch {
                    accepted = false
                    break
                }
            }
            XCTAssertEqual(accepted, testCase["valid"] as! Bool, testCase["name"] as! String)
        }
    }

    func testBinaryAudioFramesMatchSharedFixtures() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        for item in fixtures["audio_frame_cases"] as! [[String: Any]] {
            let data = makeAudioFrame(item, sessionID: sessionID)
            if item["valid"] as! Bool {
                let frame = try AudioFrame.decode(data)
                XCTAssertEqual(frame.sessionID, sessionID)
                XCTAssertEqual(frame.sequence, (item["sequence"] as? NSNumber)?.uint64Value ?? 0)
                XCTAssertEqual(frame.samples.count, item["sample_count"] as! Int)
                if let expected = item["sample_values"] as? [Double] {
                    XCTAssertEqual(frame.samples, expected.map(Float.init))
                }
            } else {
                XCTAssertThrowsError(try AudioFrame.decode(data), item["name"] as! String)
            }
        }
    }

    func testAudioFrameDecodeSupportsDataSlices() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        let item = try XCTUnwrap((fixtures["audio_frame_cases"] as! [[String: Any]])
            .first { $0["name"] as? String == "little endian samples and nonzero sequence" })
        let frameData = makeAudioFrame(item, sessionID: sessionID)
        var backing = Data([0xFF])
        backing.append(frameData)
        let slicedFrame = try AudioFrame.decode(backing.dropFirst())
        XCTAssertEqual(slicedFrame.sessionID, sessionID)
        XCTAssertEqual(slicedFrame.sequence, 7)
        XCTAssertEqual(slicedFrame.samples, [0.25, -0.5, 0.125])
    }

    func testControlMessageByteLimitMatchesSharedFixtures() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        for item in fixtures["control_size_cases"] as! [[String: Any]] {
            let raw: [String: Any] = [
                "version": 1,
                "session_id": sessionID.uuidString.lowercased(),
                "seq": 0,
                "type": "start",
                "payload": ["text": String(repeating: "x", count: item["payload_bytes"] as! Int)],
            ]
            let data = try JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys])
            if item["valid"] as! Bool {
                XCTAssertNoThrow(try CommandEnvelope.decode(data), item["name"] as! String)
            } else {
                XCTAssertThrowsError(try CommandEnvelope.decode(data), item["name"] as! String)
            }
        }
    }

    func testResultEventHasItsOwnEncodedLimit() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        for item in fixtures["event_size_cases"] as! [[String: Any]] {
            let event = EventEnvelope(
                version: 1,
                sessionID: sessionID,
                sequence: 0,
                type: .result,
                payload: ["text": .string(String(repeating: "x", count: item["text_bytes"] as! Int))]
            )
            if item["valid"] as! Bool {
                let data = try event.encodeData()
                XCTAssertEqual(try EventEnvelope.decode(data), event, item["name"] as! String)
            } else {
                XCTAssertThrowsError(try event.encodeData(), item["name"] as! String)
            }
        }
    }

    func testEventDecoderRejectsWrongVersionAndOversizedResult() throws {
        let fixtures = try loadFixtures()
        let sessionID = try XCTUnwrap(UUID(uuidString: fixtures["session_id"] as! String))
        let wrongVersion: [String: Any] = [
            "version": 2,
            "session_id": sessionID.uuidString.lowercased(),
            "seq": 0,
            "type": "result",
            "payload": [:],
        ]
        let wrongVersionData = try JSONSerialization.data(withJSONObject: wrongVersion, options: [.sortedKeys])
        XCTAssertThrowsError(try EventEnvelope.decode(wrongVersionData))

        let sizeCase = (fixtures["event_size_cases"] as! [[String: Any]])
            .first { $0["valid"] as! Bool == false }!
        let tooLarge: [String: Any] = [
            "version": 1,
            "session_id": sessionID.uuidString.lowercased(),
            "seq": 0,
            "type": "result",
            "payload": ["text": String(repeating: "x", count: sizeCase["text_bytes"] as! Int)],
        ]
        let tooLargeData = try JSONSerialization.data(withJSONObject: tooLarge, options: [.sortedKeys])
        XCTAssertThrowsError(try EventEnvelope.decode(tooLargeData))
    }

    func testAudioBudgetFailsExplicitlyOnQueueOrSessionOverflow() throws {
        let fixtures = try loadFixtures()
        let limits = fixtures["limits"] as! [String: Int]
        for item in fixtures["budget_cases"] as! [[String: Any]] {
            var budget = AudioBudget()
            var error: String?
            for _ in 0..<(item["frames"] as! Int) {
                let acceptedBefore = budget.acceptedSamples
                let queuedBefore = budget.queuedSamples
                do {
                    try budget.accept(sampleCount: limits["max_samples_per_frame"]!)
                } catch let protocolError as DictationProtocolError {
                    error = protocolError.code
                    XCTAssertEqual(budget.acceptedSamples, acceptedBefore, item["name"] as! String)
                    XCTAssertEqual(budget.queuedSamples, queuedBefore, item["name"] as! String)
                    XCTAssertTrue(budget.stopped, item["name"] as! String)
                    break
                }
                if item["drain_between"] as! Bool {
                    try budget.release(sampleCount: limits["max_samples_per_frame"]!)
                }
            }
            XCTAssertEqual(error, item["error"] as? String, item["name"] as! String)
            if error != nil {
                try budget.release(sampleCount: budget.queuedSamples)
                XCTAssertThrowsError(try budget.accept(sampleCount: 1), item["name"] as! String)
            }
        }
    }

    func testStatusNamesMatchSharedFixture() throws {
        let fixtures = try loadFixtures()
        let names = fixtures["status_names"] as! [String: [String]]
        XCTAssertEqual(Set(LanguageOutcome.allCases.map(\.rawValue)), Set(names["language_outcomes"]!))
        XCTAssertEqual(Set(ModelStatus.allCases.map(\.rawValue)), Set(names["model_statuses"]!))
        XCTAssertEqual(Set(CleanupStatus.allCases.map(\.rawValue)), Set(names["cleanup_statuses"]!))
        XCTAssertEqual(Set(PasteStatus.allCases.map(\.rawValue)), Set(names["paste_statuses"]!))
    }

    func testProtocolVocabularyAndLimitsMatchSharedFixture() throws {
        let fixtures = try loadFixtures()
        let limits = fixtures["limits"] as! [String: Int]
        XCTAssertEqual(Set(DictationState.allCases.map(\.rawValue)), Set(fixtures["states"] as! [String]))
        XCTAssertEqual(Set(DictationCommandType.allCases.map(\.rawValue)), Set(fixtures["commands"] as! [String]))
        XCTAssertEqual(Set(ServerEventType.allCases.map(\.rawValue)), Set(fixtures["server_events"] as! [String]))
        XCTAssertEqual(Set(["audio", "inserted"]), Set(fixtures["internal_events"] as! [String]))
        XCTAssertEqual(limits["sample_rate"], AudioFrame.sampleRate)
        XCTAssertEqual(limits["max_samples_per_frame"], AudioFrame.maxSamples)
        XCTAssertEqual(limits["max_queued_samples"], AudioBudget.maxQueuedSamples)
        XCTAssertEqual(limits["max_session_samples"], AudioBudget.maxSessionSamples)
        XCTAssertEqual(limits["max_control_bytes"], CommandEnvelope.maxEncodedBytes)
        XCTAssertEqual(limits["max_result_event_bytes"], EventEnvelope.maxResultEventBytes)
        XCTAssertEqual(limits["max_sequence"], Int(DictationProtocolConstants.maxSequence))
    }

    private func loadFixtures() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("shared/dictation-v1/fixtures.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func makeAudioFrame(_ item: [String: Any], sessionID: UUID) -> Data {
        var data = withUnsafeBytes(of: sessionID.uuid) { Data($0) }
        var sequence = ((item["sequence"] as? NSNumber)?.uint64Value ?? 0).littleEndian
        withUnsafeBytes(of: &sequence) { data.append(contentsOf: $0) }

        let count = item["sample_count"] as! Int
        let samples: [Float]
        if let values = item["sample_values"] as? [NSNumber] {
            samples = values.map { $0.floatValue }
        } else if let string = item["sample_value"] as? String, string == "nan" {
            samples = Array(repeating: .nan, count: count)
        } else if let string = item["sample_value"] as? String, string == "infinity" {
            samples = Array(repeating: .infinity, count: count)
        } else {
            let value = (item["sample_value"] as? NSNumber)?.floatValue ?? 0
            samples = Array(repeating: value, count: count)
        }
        for sample in samples {
            var bits = sample.bitPattern.littleEndian
            withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: repeatElement(UInt8(0), count: item["trailing_bytes"] as? Int ?? 0))
        return data
    }
}
