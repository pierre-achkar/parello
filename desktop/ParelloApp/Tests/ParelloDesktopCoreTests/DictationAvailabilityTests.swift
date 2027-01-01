import XCTest
@testable import ParelloDesktopCore

/// A first user must not meet an error: the dictation key and the Flow Bar wait until they can work.
@MainActor
final class DictationAvailabilityTests: XCTestCase {
    private struct NoKeyListener: Error {}

    func test_the_key_and_the_flow_bar_do_nothing_until_dictation_is_available() throws {
        let defaults = try makeIsolatedDefaults()
        let shortcuts = ShortcutMonitor(binding: .default, registrationCheck: { _ in throw NoKeyListener() })
        let controller = DictationController(
            shortcuts: shortcuts,
            shortcutPreferences: ShortcutPreferencesStore(defaults: defaults),
            audioInputPreferences: AudioInputPreferencesStore(defaults: defaults),
            appearancePreferences: AppearancePreferencesStore(defaults: defaults),
            flowBarPositions: FlowBarPositionStore(defaults: defaults),
            electronAccessibility: ElectronAccessibility(isTrusted: { false })
        )
        var commands: [WorkspaceMeetingCommand] = []
        controller.onMeetingCommand = { commands.append($0); return true }
        controller.backendDidStart(BackendEndpoint(port: 1, token: "none", pid: 0))

        for action in [ShortcutAction.startHold, .stop, .startToggle, .stop] { shortcuts.onAction?(action, nil) }
        controller.startFromFlowBar()
        controller.startMeetingFromFlowBar()
        XCTAssertEqual(controller.state, .resting)
        XCTAssertEqual(controller.meetingState, .idle)
        XCTAssertEqual(commands, [])

        controller.dictationAvailable = true
        controller.startMeetingFromFlowBar()
        XCTAssertEqual(commands, [.start])
        shortcuts.onAction?(.startHold, nil)
        XCTAssertEqual(controller.state, .loading)
        controller.cancelFromFlowBar()
    }
}
