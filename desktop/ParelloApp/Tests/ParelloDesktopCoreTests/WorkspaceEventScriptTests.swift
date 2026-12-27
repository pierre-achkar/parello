import Foundation
import XCTest
@testable import ParelloDesktopCore

final class WorkspaceEventScriptTests: XCTestCase {
    func test_practice_event_scripts_round_trip_transcript_and_error_text() throws {
        let cases: [(WorkspacePracticeEvent, [String: String])] = [
            (.preparing, ["armId": "eb35f83d-d132-4965-9ae7-ef3ed28015d1"]),
            (.ready, [:]),
            (.stopping, [:]),
            (.result, ["text": "He said, \"keep it local\".\nThen continue."]),
            (.error, ["message": "Practice failed: \"try again\"\\device"]),
        ]

        for (event, detail) in cases {
            let script = try XCTUnwrap(WorkspaceEventScript.practiceDispatch(event, detail: detail))
            let prefix = "window.dispatchEvent(new CustomEvent('\(event.rawValue)', { detail: "
            let suffix = " }));"
            XCTAssertTrue(script.hasPrefix(prefix))
            XCTAssertTrue(script.hasSuffix(suffix))

            let payload = String(script.dropFirst(prefix.count).dropLast(suffix.count))
            let decoded = try XCTUnwrap(
                JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: String]
            )
            XCTAssertEqual(decoded, detail)
        }
    }

    func test_meeting_event_script_round_trips_pcm_metadata_without_interpolating_code() throws {
        let detail: [String: Any] = [
            "type": "audio",
            "source_id": "system",
            "sequence": 2,
            "pcm_base64": "AA==",
            "label": "Screen audio \"test\"",
        ]
        let script = try XCTUnwrap(WorkspaceEventScript.meetingDispatch(detail: detail))
        XCTAssertTrue(script.hasPrefix("window.dispatchEvent(new CustomEvent('parello:meeting-event', { detail: "))
        XCTAssertTrue(script.hasSuffix(" }));"))
        let prefix = "window.dispatchEvent(new CustomEvent('parello:meeting-event', { detail: "
        let payload = String(script.dropFirst(prefix.count).dropLast(" }));".count))
        let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any])
        XCTAssertEqual(decoded["source_id"] as? String, "system")
        XCTAssertEqual(decoded["sequence"] as? Int, 2)
        XCTAssertEqual(decoded["label"] as? String, "Screen audio \"test\"")
    }

    func test_meeting_commands_dispatch_only_allow_listed_actions() throws {
        let scripts = WorkspaceMeetingCommand.allCases.map(WorkspaceEventScript.meetingCommandDispatch)
        XCTAssertEqual(scripts, [
            "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: 'start' } }));",
            "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: 'start-both' } }));",
            "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: 'stop' } }));",
            "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: 'show-live' } }));",
            "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: 'keep' } }));",
        ])
    }
}
