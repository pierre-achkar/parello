import AppKit
import XCTest
@testable import ParelloDesktopCore

final class FlowBarPresentationTests: XCTestCase {
    private let hint = "Hold fn to dictate"
    private let start = Date(timeIntervalSince1970: 1_000)

    private func scene(_ dictation: FlowBarState, meeting: MeetingBarState = .idle, expanded: Bool = false,
                       suggestion: Bool = false, tour: Bool = false, available: Bool = true) -> FlowBarScene {
        FlowBarPresentation.scene(dictation: dictation, meeting: meeting, expanded: expanded, dictationHint: hint,
                                  suggestion: suggestion, tour: tour, available: available)
    }

    func testRestingShowsCapsuleAndHoverShowsTipWithCurrentKey() {
        XCTAssertEqual(scene(.resting), .resting)
        XCTAssertEqual(scene(.resting, expanded: true), .controls(tip: hint))
        XCTAssertEqual(scene(.hidden), .hidden)
    }

    func testTheTourOpensTheIdleBarEvenWhenTheUserHidIt() {
        XCTAssertEqual(scene(.resting, tour: true), .controls(tip: hint))
        XCTAssertEqual(scene(.hidden, tour: true), .controls(tip: hint))
        XCTAssertEqual(scene(.listening(.toggle), tour: true), .listening(label: "Listening", canFinish: true))
        XCTAssertEqual(scene(.resting, meeting: .recording(startedAt: start), tour: true), .recording(startedAt: start))
        XCTAssertEqual(scene(.resting, suggestion: true, tour: true), .suggestion)
        XCTAssertEqual(scene(.failed("Old."), tour: true), .error(message: "Old.", recovery: .retryDictation))
    }

    func testThereIsNoBarBeforeDictationIsAvailable() {
        // The onboarding's practice shows its own state.
        for state in [FlowBarState.resting, .loading, .listening(.hold), .transcribing(), .failed("No model.")] {
            XCTAssertEqual(scene(state, expanded: true, available: false), .hidden)
        }
        XCTAssertEqual(scene(.resting, tour: true, available: false), .controls(tip: hint))
        XCTAssertEqual(scene(.resting, meeting: .recording(startedAt: start), available: false), .recording(startedAt: start))
    }

    func testEveryDictationPhaseMapsToADesignedScene() {
        XCTAssertEqual(scene(.loading), .listening(label: "Loading model…", canFinish: false))
        XCTAssertEqual(scene(.ready), .listening(label: "Getting ready…", canFinish: false))
        XCTAssertEqual(scene(.listening(.hold)), .listening(label: "Listening", canFinish: true))
        XCTAssertEqual(scene(.listening(.toggle)), .listening(label: "Listening", canFinish: true))
        XCTAssertEqual(scene(.transcribing()), .working(label: "Writing…", canCancel: true))
        XCTAssertEqual(scene(.cleaning()), .working(label: "Writing…", canCancel: true))
        XCTAssertEqual(scene(.inserting()), .working(label: "Writing…", canCancel: true))
        XCTAssertEqual(scene(.completed(verified: true)), .inserted(label: "Inserted", warning: nil, offersCopyPaste: false))
        XCTAssertEqual(
            scene(.completed(verified: false)),
            .inserted(label: "Pasted (not confirmed)", warning: nil, offersCopyPaste: false)
        )
    }

    func testCompletedWithCleanupWarningKeepsWarningAndCopyPaste() {
        XCTAssertEqual(
            scene(.completed(verified: true, warning: "Cleanup failed.")),
            .inserted(label: "Original transcript inserted", warning: "Cleanup failed.", offersCopyPaste: true)
        )
        XCTAssertEqual(
            scene(.completed(verified: false, warning: "Cleanup failed.")),
            .inserted(label: "Original transcript pasted (not confirmed)", warning: "Cleanup failed.", offersCopyPaste: true)
        )
    }

    func testTheMessageAfterADictationFitsItsPanel() {
        for verified in [true, false] {
            let done = scene(.completed(verified: verified))
            guard case .inserted(let label, _, _) = done else { return XCTFail("\(done)") }
            let text = (label as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 12, weight: .medium)]).width
            // 44 for the check mark and the gaps inside the card, 14 on each side for its shadow.
            XCTAssertGreaterThanOrEqual(FlowBarLayout.windowSize(for: done, edge: .bottom).width, text + 44 + 28, label)
        }
    }

    func testALongProblemMessageIsReadInFull() {
        for (message, recovery) in [
            (MeetingAudioCaptureError.systemAudioUnavailable.errorDescription, FlowBarRecovery.openParello),
            (AudioCaptureError.deviceSelectionFailed(-10851).errorDescription, .retryDictation),
        ] {
            let message = message ?? ""
            let panel = FlowBarLayout.windowSize(for: .error(message: message, recovery: recovery), edge: .bottom)
            let button = (recovery.label as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 12, weight: .semibold)]).width + 20
            // 20 for the shadow at the sides, 46 for the icon, the gaps and the space inside the card.
            let text = (message as NSString).boundingRect(
                with: NSSize(width: panel.width - 20 - 46 - button, height: 1000), options: .usesLineFragmentOrigin,
                attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .medium)])
            XCTAssertLessThanOrEqual(text.height, CGFloat(FlowBarLayout.messageLines) * 15, message)
            // 10 for the space inside the card, 8 up to the screen edge, 10 for the shadow.
            XCTAssertGreaterThanOrEqual(panel.height, CGFloat(FlowBarLayout.messageLines) * 15 + 28, message)
        }
    }

    func testErrorsOfferExactlyOneRecovery() {
        XCTAssertEqual(
            scene(.failed("Microphone access is off.", microphonePermissionNeeded: true)),
            .error(message: "Microphone access is off.", recovery: .openMicrophoneSettings)
        )
        XCTAssertEqual(
            scene(.failed("Could not verify.", recoverableTextAvailable: true, accessibilityPermissionNeeded: true)),
            .error(message: "Could not verify.", recovery: .openAccessibilitySettings)
        )
        XCTAssertEqual(
            scene(.failed("Not inserted.", recoverableTextAvailable: true)),
            .error(message: "Not inserted.", recovery: .copyText)
        )
        XCTAssertEqual(
            scene(.failed("The local backend stopped.")),
            .error(message: "The local backend stopped.", recovery: .retryDictation)
        )
    }

    func testMeetingStatesMapToDesignedScenes() {
        XCTAssertEqual(scene(.resting, meeting: .recording(startedAt: start)), .recording(startedAt: start))
        XCTAssertEqual(scene(.resting, meeting: .starting), .working(label: "Starting…", canCancel: false))
        XCTAssertEqual(scene(.resting, meeting: .stopping), .working(label: "Saving…", canCancel: false))
        XCTAssertEqual(
            scene(.resting, meeting: .failed("Not ready.", retryable: true)),
            .error(message: "Not ready.", recovery: .retryMeeting)
        )
        XCTAssertEqual(
            scene(.resting, meeting: .failed("Interrupted.", retryable: false)),
            .error(message: "Interrupted.", recovery: .openParello)
        )
    }

    func testRecordingStaysVisibleWhenTheBarWasHiddenOrAnOldMessageIsShowing() {
        XCTAssertEqual(scene(.hidden, meeting: .recording(startedAt: start)), .recording(startedAt: start))
        XCTAssertEqual(scene(.failed("Old error."), meeting: .recording(startedAt: start)), .recording(startedAt: start))
        XCTAssertEqual(
            scene(.completed(verified: true), meeting: .recording(startedAt: start)),
            .recording(startedAt: start)
        )
    }

    func testActiveDictationWinsOverARunningMeeting() {
        XCTAssertEqual(
            scene(.listening(.toggle), meeting: .recording(startedAt: start)),
            .listening(label: "Listening", canFinish: true)
        )
    }

    func testElapsedLabelUsesTabularMinutesAndHours() {
        XCTAssertEqual(FlowBarPresentation.elapsedLabel(since: start, now: start), "0:00")
        XCTAssertEqual(FlowBarPresentation.elapsedLabel(since: start, now: start.addingTimeInterval(245)), "4:05")
        XCTAssertEqual(FlowBarPresentation.elapsedLabel(since: start, now: start.addingTimeInterval(3723)), "1:02:03")
        XCTAssertEqual(FlowBarPresentation.elapsedLabel(since: start, now: start.addingTimeInterval(-5)), "0:00")
    }

    func testAPausedRecordingSaysSoInsteadOfCounting() {
        let start = Date(timeIntervalSince1970: 0), now = Date(timeIntervalSince1970: 65)
        XCTAssertEqual(FlowBarPresentation.recordingLabel(since: start, now: now, paused: true), "Paused")
        XCTAssertEqual(FlowBarPresentation.recordingLabel(since: start, now: now, paused: false),
                       FlowBarPresentation.elapsedLabel(since: start, now: now))
    }

    func testAPausedRecordingIsReadAsPaused() {
        XCTAssertEqual(RecordingIndicator.openLabel(elapsed: "1:05", paused: true), "Recording paused. Open the live transcript.")
        XCTAssertEqual(RecordingIndicator.openLabel(elapsed: "1:05", paused: false), "Recording 1:05. Open the live transcript.")
    }

    func testTheMeetingReportAcceptsPausedOnlyAsABoolAndNothingUnknown() {
        let report: [String: Any] = ["type": "meeting.state", "state": "recording", "startedAt": NSNumber(value: 5)]
        XCTAssertTrue(MeetingBarState.isValidReport(report))
        XCTAssertTrue(MeetingBarState.isValidReport(report.merging(["paused": true]) { $1 }))
        XCTAssertTrue(MeetingBarState.isValidReport(report.merging(["paused": false, "quiet": [String: Any]()]) { $1 }))
        XCTAssertFalse(MeetingBarState.isValidReport(report.merging(["paused": "yes"]) { $1 }))
        XCTAssertFalse(MeetingBarState.isValidReport(report.merging(["other": true]) { $1 }))
    }

    func testOnlyARunningRecordingCanBePaused() {
        XCTAssertTrue(MeetingBarState.recording(startedAt: Date()).showsPaused(true))
        XCTAssertFalse(MeetingBarState.recording(startedAt: Date()).showsPaused(false))
        for state in [MeetingBarState.idle, .starting, .stopping, .failed("Stopped", retryable: false)] {
            XCTAssertFalse(state.showsPaused(true))
        }
    }

    func testWorkspaceMeetingReportsParseAndRejectUnknownStates() {
        let now = Date(timeIntervalSince1970: 2_000)
        XCTAssertEqual(MeetingBarState.fromReport(state: "idle", startedAtMilliseconds: nil, message: nil), .idle)
        XCTAssertEqual(MeetingBarState.fromReport(state: "stopping", startedAtMilliseconds: nil, message: nil), .stopping)
        XCTAssertEqual(
            MeetingBarState.fromReport(state: "recording", startedAtMilliseconds: 1_500_000, message: nil, now: now),
            .recording(startedAt: Date(timeIntervalSince1970: 1_500))
        )
        XCTAssertEqual(
            MeetingBarState.fromReport(state: "recording", startedAtMilliseconds: nil, message: nil, now: now),
            .recording(startedAt: now)
        )
        XCTAssertEqual(
            MeetingBarState.fromReport(state: "error", startedAtMilliseconds: nil, message: "  Mic lost  "),
            .failed("Mic lost", retryable: false)
        )
        XCTAssertNil(MeetingBarState.fromReport(state: "starting", startedAtMilliseconds: nil, message: nil))
        XCTAssertNil(MeetingBarState.fromReport(state: "", startedAtMilliseconds: nil, message: nil))
    }

    func testPanelSizesSwapAxesOnVerticalEdges() {
        let horizontal = FlowBarLayout.windowSize(for: .resting, edge: .bottom)
        let vertical = FlowBarLayout.windowSize(for: .resting, edge: .left)
        XCTAssertEqual(horizontal.width, vertical.height)
        XCTAssertEqual(horizontal.height, vertical.width)
        XCTAssertEqual(FlowBarLayout.windowSize(for: .hidden, edge: .top), .zero)
    }
}

final class RecordingIndicatorTests: XCTestCase {
    func testStatusItemShowsOnlyWhileRecordingAndEnabled() {
        let recording = MeetingBarState.recording(startedAt: Date())
        XCTAssertTrue(RecordingIndicator.showsStatusItem(meeting: recording, enabled: true))
        XCTAssertFalse(RecordingIndicator.showsStatusItem(meeting: recording, enabled: false))
        for state in [MeetingBarState.idle, .starting, .stopping, .failed("x", retryable: false)] {
            XCTAssertFalse(RecordingIndicator.showsStatusItem(meeting: state, enabled: true))
        }
    }

    func testAccessibilityLabelNamesTheElapsedTime() {
        XCTAssertEqual(RecordingIndicator.accessibilityLabel(elapsed: "4:05"), "Parello is recording, 4:05")
    }

    func testReminderMakesTheRecordingBarTallerOnly() {
        let scene = FlowBarScene.recording(startedAt: Date())
        let reminder = RecordingIndicator.reminderLabel
        XCTAssertGreaterThan(FlowBarLayout.windowSize(for: scene, edge: .bottom, caption: reminder).height,
                             FlowBarLayout.windowSize(for: scene, edge: .bottom).height)
        XCTAssertEqual(FlowBarLayout.windowSize(for: .resting, edge: .bottom, caption: reminder),
                       FlowBarLayout.windowSize(for: .resting, edge: .bottom))
        XCTAssertGreaterThan(
            FlowBarLayout.windowSize(for: scene, edge: .bottom, caption: RecordingIndicator.microphoneOnlyLabel).width,
            FlowBarLayout.windowSize(for: scene, edge: .bottom, caption: reminder).width)
    }
}

final class MeetingSuggestionSceneTests: XCTestCase {
    private func scene(meeting: MeetingBarState, suggestion: Bool) -> FlowBarScene {
        FlowBarPresentation.scene(dictation: .resting, meeting: meeting, expanded: false, dictationHint: "", suggestion: suggestion)
    }

    func testSuggestionShowsOnlyWhenNoMeetingIsRunning() {
        XCTAssertEqual(scene(meeting: .idle, suggestion: true), .suggestion)
        XCTAssertEqual(scene(meeting: .idle, suggestion: false), .resting)
        XCTAssertEqual(scene(meeting: .stopping, suggestion: true), .working(label: "Saving…", canCancel: false))
        guard case .recording = scene(meeting: .recording(startedAt: Date()), suggestion: true) else { return XCTFail() }
    }

    func testSettingsButtonsAreShortOnTheBarAndKeepTheirFullName() {
        XCTAssertEqual(FlowBarRecovery.openMicrophoneSettings.label, "Settings")
        XCTAssertEqual(FlowBarRecovery.openMicrophoneSettings.title, "Open System Settings")
        XCTAssertEqual(FlowBarRecovery.copyText.label, "Copy text")
    }

    func testTheRestingBarIsInsideTheAreaThatKeepsTheOpenBarOpen() {
        for edge in FlowBarEdge.allCases {
            let resting = FlowBarLayout.windowSize(for: .resting, edge: edge)
            let hover = FlowBarLayout.hoverSize(edge: edge)
            let panel = FlowBarLayout.windowSize(for: .controls(tip: ""), edge: edge)
            XCTAssertTrue(hover.width >= resting.width && hover.height >= resting.height)
            XCTAssertTrue(hover.width <= panel.width && hover.height <= panel.height)
        }
    }

    func testSuggestionHasAPanelSize() {
        XCTAssertGreaterThan(FlowBarLayout.windowSize(for: .suggestion, edge: .bottom).width, 300)
        XCTAssertGreaterThan(FlowBarLayout.windowSize(for: .suggestion, edge: .left).height, 100)
    }

    func testQuietWarningCaptionCountsDownFromTheDeadline() {
        let now = Date(timeIntervalSince1970: 1_000)
        let stopping = MeetingQuietWarning(stopsAtMilliseconds: 1_045_000)
        XCTAssertEqual(stopping.detail(now: now), "Stops in 0:45")
        XCTAssertEqual(stopping.detail(now: now.addingTimeInterval(44.2)), "Stops in 0:01")
        XCTAssertEqual(stopping.detail(now: now.addingTimeInterval(90)), "Stops in 0:00")
        XCTAssertEqual(MeetingQuietWarning(stopsAtMilliseconds: 1_180_000).detail(now: now), "Stops in 3:00")
        XCTAssertEqual(stopping.caption(now: now), "No speech for 2 min. Stops in 0:45")
        XCTAssertEqual(MeetingQuietWarning(stopsAtMilliseconds: nil).caption(now: now), "No speech for 2 min. Is the meeting over?")
    }

    func testKeepIsAWorkspaceMeetingCommandAndQuietWarningGrowsTheRecordingPanel() {
        XCTAssertEqual(WorkspaceMeetingCommand(rawValue: "keep"), .keep)
        let recording = FlowBarScene.recording(startedAt: Date())
        let plain = FlowBarLayout.windowSize(for: recording, edge: .bottom, caption: RecordingIndicator.reminderLabel)
        let quiet = FlowBarLayout.windowSize(for: recording, edge: .bottom, quiet: true)
        XCTAssertGreaterThan(quiet.height, plain.height)
    }
}
