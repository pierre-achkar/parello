import XCTest
@testable import ParelloDesktopCore

final class FlowBarStateTests: XCTestCase {
    func testLoadingNeverRendersAsListening() {
        let state = FlowBarState.reduce(event(.loading), from: .resting)

        XCTAssertEqual(state.phase, .loading)
        XCTAssertFalse(state.microphoneActive)
        XCTAssertEqual(state.statusLabel, "Loading model…")
    }

    func testReadyEventDoesNotClaimAudioIsCapturing() {
        let state = FlowBarState.reduce(event(.ready), from: .loading)

        XCTAssertEqual(state.phase, .ready)
        XCTAssertFalse(state.microphoneActive)
    }

    func testTranscribingAndCleaningAreDistinctFromLiveCapture() {
        let listening = FlowBarState.listening(.hold)
        let transcribing = FlowBarState.reduce(event(.transcribing), from: listening)
        let cleaning = FlowBarState.reduce(event(.cleaning), from: transcribing)

        XCTAssertEqual(transcribing.phase, .transcribing)
        XCTAssertFalse(transcribing.microphoneActive)
        XCTAssertEqual(cleaning.phase, .cleaning)
        XCTAssertFalse(cleaning.microphoneActive)
    }

    func testPartialKeepsTheCurrentListeningMode() {
        let state = FlowBarState.reduce(event(.partial), from: .listening(.toggle))

        XCTAssertEqual(state.phase, .listeningToggle)
        XCTAssertTrue(state.microphoneActive)
        XCTAssertEqual(state.statusLabel, "Listening")
    }

    func testResultEntersInsertionAndCancelledNeverShowsLiveCapture() {
        let result = FlowBarState.reduce(event(.result, payload: ["final_text": .string("synthetic result")]), from: .cleaning())
        let cancelled = FlowBarState.reduce(event(.cancelled), from: .listening(.hold))

        XCTAssertEqual(result.phase, .inserting)
        XCTAssertFalse(result.microphoneActive)
        XCTAssertTrue(result.showsCancelControl)
        XCTAssertEqual(cancelled.phase, .resting)
        XCTAssertFalse(cancelled.microphoneActive)
    }

    func testErrorCarriesReadableRecoveryMessageWithoutChangingIntoListening() {
        let state = FlowBarState.reduce(
            event(.error, payload: ["message": .string("Local model unavailable.")]),
            from: .loading
        )

        XCTAssertEqual(state.phase, .error)
        XCTAssertEqual(state.statusLabel, "Dictation stopped")
        XCTAssertEqual(state.errorMessage, "Local model unavailable.")
        XCTAssertFalse(state.microphoneActive)
    }

    func testRecoveryActionsAppearOnlyWhenPermissionOrTextCanBeRecovered() {
        let permission = FlowBarState.failed("Microphone access is off.", microphonePermissionNeeded: true)
        let recoverable = FlowBarState.completed(verified: false)
        let ordinaryError = FlowBarState.failed("Local model failed.")

        XCTAssertTrue(permission.showsMicrophoneRecovery)
        XCTAssertFalse(permission.showsCopyPasteControls)
        XCTAssertTrue(recoverable.showsCopyPasteControls)
        XCTAssertFalse(recoverable.showsMicrophoneRecovery)
        XCTAssertFalse(ordinaryError.showsMicrophoneRecovery)
        XCTAssertFalse(ordinaryError.showsCopyPasteControls)
        let accessibility = FlowBarState.failed("Accessibility access is needed.", accessibilityPermissionNeeded: true)
        XCTAssertTrue(accessibility.showsAccessibilityRecovery)
    }

    func testResultTextUsesCleanedTextThenFallsBackToRawText() {
        XCTAssertEqual(FlowBarResultText.extract(["final_text": .string(" Cleaned "), "raw_text": .string("Raw")]), "Cleaned")
        XCTAssertEqual(FlowBarResultText.extract(["final_text": .string("  "), "raw_text": .string(" Raw ")]), "Raw")
        XCTAssertNil(FlowBarResultText.extract(["final_text": .string(" "), "raw_text": .string("\n")]))
    }

    func testSnippetResultTextPreservesVerbatimWhitespaceAndNewlines() {
        let text = "\n  Hello there.\n\n"
        let payload: [String: JSONValue] = [
            "snippet_matched": .bool(true),
            "final_text": .string(text),
            "raw_text": .string("my greeting"),
        ]

        XCTAssertEqual(FlowBarResultText.extract(payload), text)
    }

    func testCleanupWarningIsRetainedAfterTheOriginalTranscriptIsInserted() {
        let warning = "Local cleanup is unavailable; original text kept."
        let payload: [String: JSONValue] = ["cleanup_warning": .string(warning)]
        let state = FlowBarState.completed(
            verified: true,
            warning: FlowBarResultText.cleanupWarning(from: payload)
        )

        XCTAssertEqual(state.phase, .completed)
        XCTAssertEqual(state.warningMessage, warning)
        XCTAssertEqual(state.statusLabel, "Original transcript inserted")
        XCTAssertTrue(state.showsCopyPasteControls)
    }

    func testReachingTheLongestDictationSaysWhyItEndedNotThatTheOriginalWasKept() {
        // The note names two minutes; change both together.
        XCTAssertEqual(AudioFrameQueue.maxSessionSamples, 2 * 60 * AudioFrame.sampleRate)

        let verified = FlowBarState.completed(verified: true, warning: FlowBarState.limitNote)
        XCTAssertEqual(verified.statusLabel, "Inserted")
        XCTAssertEqual(verified.warningMessage, FlowBarState.limitNote)

        let unverified = FlowBarState.completed(verified: false, warning: FlowBarState.limitNote)
        XCTAssertEqual(unverified.statusLabel, "Pasted (not confirmed)")

        XCTAssertEqual(FlowBarState.completed(verified: false, warning: "Cleanup failed.").statusLabel,
                       "Original transcript pasted (not confirmed)")
    }

    func testTheLimitDoesNotHideThatCleanupDidNotWork() {
        let failedCleanup: [String: JSONValue] = ["cleanup_warning": .string("Cleanup failed.")]

        let both = FlowBarResultText.warning(from: failedCleanup, reachedLimit: true)
        XCTAssertEqual(both, "\(FlowBarState.limitNote) Cleanup failed.")
        XCTAssertEqual(FlowBarState.completed(verified: true, warning: both).statusLabel, "Original transcript inserted")

        XCTAssertEqual(FlowBarResultText.warning(from: [:], reachedLimit: true), FlowBarState.limitNote)
        XCTAssertEqual(FlowBarResultText.warning(from: failedCleanup, reachedLimit: false), "Cleanup failed.")
        XCTAssertNil(FlowBarResultText.warning(from: [:], reachedLimit: false))
    }

    func testEmptySnippetResultDoesNotFallBackToSpokenTrigger() {
        let payload: [String: JSONValue] = [
            "snippet_matched": .bool(true),
            "final_text": .string(""),
            "raw_text": .string("suppress this phrase"),
        ]

        XCTAssertEqual(FlowBarResultText.extract(payload), "")
    }

    func testCopyDismissesOnlyACopyInsteadPrompt() {
        XCTAssertEqual(FlowBarState.failed("Copy the text instead.", recoverableTextAvailable: true).afterCopy, .resting)
        let microphone = FlowBarState.failed("No microphone.", microphonePermissionNeeded: true)
        XCTAssertEqual(microphone.afterCopy, microphone)
        let inserted = FlowBarState.completed(verified: false, warning: "Check the text.")
        XCTAssertEqual(inserted.afterCopy, inserted)
    }

    private func event(_ type: ServerEventType, payload: [String: JSONValue] = [:]) -> EventEnvelope {
        EventEnvelope(version: 1, sessionID: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!, sequence: 0, type: type, payload: payload)
    }
}
