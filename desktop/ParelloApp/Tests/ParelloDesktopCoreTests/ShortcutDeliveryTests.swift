import CoreGraphics
import XCTest
@testable import ParelloDesktopCore

final class ShortcutDeliveryTests: XCTestCase {
    func test_release_recovery_keeps_a_swallowed_function_key_held_until_hardware_release() throws {
        let binding = try DictationBinding(identifier: "f6")
        var hardwarePressed = true
        let keyState: (CGEventSourceStateID, CGKeyCode) -> Bool = { source, code in
            source == .hidSystemState && code == 97 && hardwarePressed
        }
        var reducer = ShortcutReducer()
        XCTAssertEqual(reducer.keyDown(at: 1), [])
        XCTAssertEqual(reducer.tick(at: 1.3), [.startHold])
        let held = ShortcutMonitor.isPhysicallyPressed(binding, flags: 0, keyState: keyState)
        XCTAssertEqual(reducer.recoverLostRelease(isKeyPhysicallyDown: held), [])
        hardwarePressed = false
        let released = ShortcutMonitor.isPhysicallyPressed(binding, flags: 0, keyState: keyState)
        XCTAssertEqual(reducer.recoverLostRelease(isKeyPhysicallyDown: released), [.cancel])
    }

    func test_an_extra_modifier_does_not_release_a_cancelled_combo() throws {
        let binding = try DictationBinding(identifier: "ctrl+alt")
        let held: CGEventFlags = [.maskControl, .maskAlternate]
        let afterRelease: CGEventFlags = [.maskControl, .maskShift]
        XCTAssertEqual(ShortcutMonitor.practiceModifiersHeld(binding, flags: held.rawValue), true)
        XCTAssertEqual(ShortcutMonitor.practiceModifiersHeld(binding, flags: held.union(.maskShift).rawValue), true)
        XCTAssertEqual(ShortcutMonitor.practiceModifiersHeld(binding, flags: afterRelease.rawValue), false)
    }

    func test_practice_turns_a_press_after_a_quick_tap_into_a_hold() {
        var reducer = ShortcutReducer()
        reducer.allowsDoublePress = false
        XCTAssertEqual(reducer.keyDown(at: 1.0), [])
        XCTAssertEqual(reducer.keyUp(at: 1.1), [])
        XCTAssertEqual(reducer.keyDown(at: 1.3), [])
        XCTAssertEqual(reducer.tick(at: 1.6), [.startHold])
    }

    @MainActor
    func test_clearing_a_shortcut_discards_an_action_already_queued_for_delivery() async {
        let monitor = ShortcutMonitor()
        var actions: [ShortcutAction] = []
        monitor.onAction = { action, _ in actions.append(action) }
        monitor.deliver([.startHold], token: nil)
        monitor.clearActiveShortcutSession()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async { done.resume() }
        }
        XCTAssertEqual(actions, [])
    }

    @MainActor
    func test_system_reset_preserves_a_release_already_queued_for_delivery() async {
        let monitor = ShortcutMonitor()
        var actions: [ShortcutAction] = []
        monitor.onAction = { action, _ in actions.append(action) }
        monitor.deliver([.stop], token: nil)
        monitor.resetSession()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async { done.resume() }
        }
        XCTAssertEqual(actions, [.stop])
    }
}
