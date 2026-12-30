import XCTest
@testable import ParelloDesktopCore

/// Sentences that reach people: plain words, and each one names the next step.
final class PlainWordsTests: XCTestCase {
    func testStartupFailuresSayWhatToDo() {
        XCTAssertEqual(BackendProcessError.incompatibleBackend.errorDescription,
                       "Parts of Parello are missing. Install Parello again.")
        XCTAssertEqual(BackendProcessError.launchFailed.errorDescription,
                       "Try again. If that does not help, restart your Mac.")
        XCTAssertEqual(BackendProcessError.handshakeTimedOut.errorDescription,
                       "Parello took too long to start. Try again.")
    }

    func testAStartOnAFullDiskSaysSo() {
        func message(freeBytes: Int?) -> String? {
            BackendProcessError.startFailure(BackendProcessError.backendExitedBeforeReady,
                                             freeBytes: freeBytes).localizedDescription
        }

        XCTAssertEqual(message(freeBytes: 10_000_000),
                       "The disk of this Mac is full. Free some space, then try again.")
        XCTAssertEqual(message(freeBytes: 50_000_000_000),
                       "Try again. If that does not help, restart your Mac.")
        XCTAssertEqual(message(freeBytes: nil),
                       "Try again. If that does not help, restart your Mac.")
    }

    func testMicrophoneFailuresKeepTheReasonInBrackets() {
        XCTAssertEqual(AudioCaptureError.audioEngineFailed("why").errorDescription,
                       "The microphone could not start. Choose another one, or try again. (why)")
        XCTAssertEqual(AudioCaptureError.deviceSelectionFailed(-10851).errorDescription,
                       "The selected microphone could not be opened. Choose another one, or try again. (-10851)")
        XCTAssertEqual(AudioCaptureError.queueFailure(code: "c", message: "technical").errorDescription,
                       "This Mac was too busy to take in the audio.")
        XCTAssertEqual(AudioCaptureError.inputDeviceChanged.errorDescription,
                       "The microphone was changed or disconnected.")
        XCTAssertEqual(MeetingAudioCaptureError.conversion("why").errorDescription,
                       "The audio could not be read. (why)")
    }

    func testOnlyOurOwnErrorsReachTheFlowBar() {
        XCTAssertEqual(DictationController.plainMessage(URLError(.networkConnectionLost)),
                       "That dictation did not work. Try again.")
        XCTAssertEqual(DictationController.plainMessage(NSError(domain: NSPOSIXErrorDomain, code: 57)),
                       "That dictation did not work. Try again.")
        XCTAssertEqual(DictationController.plainMessage(AudioCaptureError.alreadyCapturing),
                       "A dictation is already running.")
    }
}
