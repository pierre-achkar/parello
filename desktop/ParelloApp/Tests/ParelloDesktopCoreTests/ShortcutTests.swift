import Foundation
import AVFoundation
import XCTest
@testable import ParelloDesktopCore

final class ShortcutTests: XCTestCase {
    // MARK: Binding parsing

    func test_binding_identifiers_round_trip_and_label() throws {
        for (id, label) in [
            ("fn", "fn"), ("left_shift", "Left ⇧"), ("right_option", "Right ⌥"), ("f5", "F5"),
            ("ctrl+alt", "⌃⌥"), ("ctrl+shift+space", "⌃⇧Space"), ("alt+d", "⌥D"),
        ] {
            let binding = try DictationBinding(identifier: id)
            XCTAssertEqual(binding.identifier, id)
            XCTAssertEqual(binding.label, label)
        }
        XCTAssertEqual(try DictationBinding(identifier: "shift+control+space").identifier, "ctrl+shift+space")
    }

    func test_binding_key_codes() throws {
        XCTAssertEqual(try DictationBinding(identifier: "fn").virtualKeyCode, 63)
        XCTAssertEqual(try DictationBinding(identifier: "right_command").virtualKeyCode, 54)
        XCTAssertEqual(try DictationBinding(identifier: "left_shift").virtualKeyCode, 56)
        XCTAssertEqual(try DictationBinding(identifier: "f19").virtualKeyCode, 80)
        XCTAssertNil(try DictationBinding(identifier: "ctrl+alt").virtualKeyCode)
    }

    func test_single_ordinary_keys_and_bad_combinations_are_rejected_with_a_reason() {
        for id in ["a", "7", "space", "f20", "shift", "escape", ""] {
            XCTAssertThrowsError(try DictationBinding(identifier: id), id) { error in
                XCTAssertTrue((error as? LocalizedError)?.errorDescription?
                    .hasPrefix("A single letter or number would type into your document.") == true, id)
            }
        }
        for id in ["ctrl+unknown", "ctrl+a+b", "a+b", "ctrl+", "ctrl+shift+alt+"] {
            XCTAssertThrowsError(try DictationBinding(identifier: id), id)
        }
    }

    func test_modifier_side_and_fn_are_read_from_device_flags() throws {
        let leftShift = try DictationBinding(identifier: "left_shift")
        XCTAssertEqual(leftShift.singleKeyIsDown(flagsRawValue: 0x2 | 0x20000), true)
        XCTAssertEqual(leftShift.singleKeyIsDown(flagsRawValue: 0x4 | 0x20000), false)
        let rightCommand = try DictationBinding(identifier: "right_command")
        XCTAssertEqual(rightCommand.singleKeyIsDown(flagsRawValue: 0x10), true)
        XCTAssertEqual(rightCommand.singleKeyIsDown(flagsRawValue: 0), false)
        XCTAssertEqual(try DictationBinding(identifier: "fn").singleKeyIsDown(flagsRawValue: 0x0080_0000), true)
        XCTAssertNil(try DictationBinding(identifier: "f5").singleKeyIsDown(flagsRawValue: 0))
        XCTAssertEqual(DictationBinding.Modifier.held(inFlags: 0x0004_0000 | 0x0008_0000), [.control, .option])
    }

    func test_only_the_bindings_own_ordinary_key_is_swallowed() throws {
        let combo = try DictationBinding(identifier: "ctrl+shift+space")
        XCTAssertTrue(combo.shouldSwallowKeyDown(keyCode: 49, modifiers: [.control, .shift]))
        XCTAssertFalse(combo.shouldSwallowKeyDown(keyCode: 49, modifiers: [.control]))
        XCTAssertFalse(combo.shouldSwallowKeyDown(keyCode: 49, modifiers: []))
        XCTAssertFalse(combo.shouldSwallowKeyDown(keyCode: 2, modifiers: [.control, .shift]))
        let f5 = try DictationBinding(identifier: "f5")
        XCTAssertTrue(f5.shouldSwallowKeyDown(keyCode: 96, modifiers: []))
        XCTAssertFalse(f5.shouldSwallowKeyDown(keyCode: 96, modifiers: [.command]))
        for id in ["fn", "left_shift", "ctrl+alt"] {
            let binding = try DictationBinding(identifier: id)
            XCTAssertFalse(binding.shouldSwallowKeyDown(keyCode: 63, modifiers: []), id)
            XCTAssertFalse(binding.shouldSwallowKeyDown(keyCode: 56, modifiers: [.shift]), id)
        }
    }

    // MARK: Reducer

    func test_press_does_not_start_until_the_hold_threshold_has_passed() {
        var reducer = ShortcutReducer()
        XCTAssertEqual(reducer.keyDown(at: 0), [])
        XCTAssertTrue(reducer.isPending)
        XCTAssertEqual(reducer.tick(at: 0.199), [])
        XCTAssertEqual(reducer.tick(at: 0.2), [.startHold])
        XCTAssertNotNil(reducer.preparationToken)
    }

    func test_tap_shorter_than_the_threshold_emits_nothing() {
        var reducer = ShortcutReducer()
        XCTAssertEqual(reducer.keyDown(at: 0), [])
        XCTAssertEqual(reducer.keyUp(at: 0.15), [])
        XCTAssertEqual(reducer.tick(at: 0.3), [])
        XCTAssertFalse(reducer.isActive)
    }

    func test_left_shift_tap_versus_hold() throws {
        // Same behaviour for any single modifier: the reducer only sees down and up.
        var tap = ShortcutReducer()
        XCTAssertEqual(tap.keyDown(at: 0), [])
        XCTAssertEqual(tap.keyUp(at: 0.1), [])

        var hold = ShortcutReducer()
        XCTAssertEqual(hold.keyDown(at: 0), [])
        XCTAssertEqual(hold.tick(at: 0.2), [.startHold])
        XCTAssertTrue(hold.preparationDidComplete(for: try XCTUnwrap(hold.preparationToken)))
        XCTAssertEqual(hold.keyUp(at: 2), [.stop])
    }

    func test_shift_plus_letter_typing_never_starts_dictation() {
        var reducer = ShortcutReducer()
        XCTAssertEqual(reducer.keyDown(at: 0), [])
        XCTAssertEqual(reducer.otherKeyDown(), [])
        XCTAssertEqual(reducer.tick(at: 0.25), [])
        XCTAssertEqual(reducer.keyUp(at: 0.3), [])
        // And the quick release does not count as a tap, so the next press is not hands-free.
        XCTAssertEqual(reducer.keyDown(at: 0.4), [])
        XCTAssertEqual(reducer.tick(at: 0.7), [.startHold])
    }

    func test_other_key_after_the_threshold_cancels_the_hold_and_the_release_is_inert() {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        XCTAssertEqual(reducer.tick(at: 0.2), [.startHold])
        XCTAssertEqual(reducer.otherKeyDown(), [.cancel])
        XCTAssertEqual(reducer.keyUp(at: 1), [])
    }

    func test_other_key_while_capturing_a_hold_cancels() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.tick(at: 0.2)
        XCTAssertTrue(reducer.preparationDidComplete(for: try XCTUnwrap(reducer.preparationToken)))
        XCTAssertEqual(reducer.otherKeyDown(), [.cancel])
    }

    func test_releasing_during_preparation_cancels_and_rejects_late_ready() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        XCTAssertEqual(reducer.tick(at: 0.2), [.startHold])
        let token = try XCTUnwrap(reducer.preparationToken)
        XCTAssertEqual(reducer.keyUp(at: 0.3), [.cancel])
        XCTAssertFalse(reducer.preparationDidComplete(for: token))
    }

    func test_late_preparation_from_an_old_hold_cannot_start_a_new_hold() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.tick(at: 0.2)
        let oldToken = try XCTUnwrap(reducer.preparationToken)
        XCTAssertEqual(reducer.keyUp(at: 0.3), [.cancel])
        _ = reducer.keyDown(at: 5)
        XCTAssertEqual(reducer.tick(at: 5.2), [.startHold])
        let currentToken = try XCTUnwrap(reducer.preparationToken)
        XCTAssertNotEqual(oldToken, currentToken)
        XCTAssertFalse(reducer.preparationDidComplete(for: oldToken))
        XCTAssertTrue(reducer.preparationDidComplete(for: currentToken))
    }

    func test_repeat_down_events_are_ignored() {
        var reducer = ShortcutReducer()
        XCTAssertEqual(reducer.keyDown(at: 0), [])
        XCTAssertEqual(reducer.keyDown(at: 0.05), [])
        XCTAssertEqual(reducer.tick(at: 0.2), [.startHold])
        XCTAssertEqual(reducer.keyDown(at: 0.25), [])
    }

    func test_double_press_within_the_window_starts_hands_free_then_one_press_stops() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.keyUp(at: 0.1)
        XCTAssertEqual(reducer.keyDown(at: 0.1 + ShortcutReducer.doublePressWindow), [.startToggle])
        let token = try XCTUnwrap(reducer.preparationToken)
        XCTAssertTrue(reducer.preparationDidComplete(for: token))
        XCTAssertEqual(reducer.keyUp(at: 0.7), [])
        XCTAssertEqual(reducer.keyDown(at: 3), [.stop])
        XCTAssertEqual(reducer.keyUp(at: 3.1), [])
        XCTAssertFalse(reducer.isActive)
    }

    func test_second_press_after_the_window_is_a_new_press() {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.keyUp(at: 0.1)
        XCTAssertEqual(reducer.keyDown(at: 0.51), [])
        XCTAssertTrue(reducer.isPending)
    }

    func test_second_press_in_hands_free_before_ready_cancels_the_late_start() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.keyUp(at: 0.1)
        XCTAssertEqual(reducer.keyDown(at: 0.2), [.startToggle])
        let token = try XCTUnwrap(reducer.preparationToken)
        _ = reducer.keyUp(at: 0.3)
        XCTAssertEqual(reducer.keyDown(at: 0.4), [.cancel])
        XCTAssertFalse(reducer.preparationDidComplete(for: token))
    }

    func test_other_key_in_hands_free_does_nothing() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.keyUp(at: 0.1)
        _ = reducer.keyDown(at: 0.2)
        _ = reducer.keyUp(at: 0.3)
        XCTAssertTrue(reducer.preparationDidComplete(for: try XCTUnwrap(reducer.preparationToken)))
        XCTAssertEqual(reducer.otherKeyDown(), [])
        XCTAssertEqual(reducer.keyDown(at: 2), [.stop])
    }

    func test_typing_between_taps_cancels_the_double_press() {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.keyUp(at: 0.1)
        XCTAssertEqual(reducer.otherKeyDown(), [])
        XCTAssertEqual(reducer.keyDown(at: 0.2), [])
    }

    func test_is_idle_only_without_a_key_press_or_key_session() {
        // The monitor hands Esc to the controller (Flow Bar-started dictation) only when idle.
        var reducer = ShortcutReducer()
        XCTAssertTrue(reducer.isIdle)
        _ = reducer.keyDown(at: 0)
        XCTAssertFalse(reducer.isIdle)
        _ = reducer.tick(at: 0.2)
        XCTAssertFalse(reducer.isIdle)
        _ = reducer.escape()
        XCTAssertTrue(reducer.isIdle)
    }

    func test_escape_cancels_in_each_active_state_and_is_inert_when_idle() throws {
        var idle = ShortcutReducer()
        XCTAssertEqual(idle.escape(), [])

        var preparing = ShortcutReducer()
        _ = preparing.keyDown(at: 0)
        _ = preparing.tick(at: 0.2)
        let token = try XCTUnwrap(preparing.preparationToken)
        XCTAssertEqual(preparing.escape(), [.cancel])
        XCTAssertFalse(preparing.preparationDidComplete(for: token))
        XCTAssertEqual(preparing.keyUp(at: 1), [])

        var capturing = ShortcutReducer()
        _ = capturing.keyDown(at: 0)
        _ = capturing.tick(at: 0.2)
        XCTAssertTrue(capturing.preparationDidComplete(for: try XCTUnwrap(capturing.preparationToken)))
        XCTAssertEqual(capturing.escape(), [.cancel])
        XCTAssertEqual(capturing.escape(), [])

        var toggled = ShortcutReducer()
        _ = toggled.keyDown(at: 0)
        _ = toggled.keyUp(at: 0.1)
        _ = toggled.keyDown(at: 0.2)
        XCTAssertEqual(toggled.escape(), [.cancel])

        var pending = ShortcutReducer()
        _ = pending.keyDown(at: 0)
        XCTAssertEqual(pending.escape(), [])
        XCTAssertEqual(pending.tick(at: 0.3), [])
    }

    func test_reset_cancels_an_active_session_and_forgets_the_press() {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.tick(at: 0.2)
        XCTAssertEqual(reducer.reset(), [.cancel])
        XCTAssertEqual(reducer.keyUp(at: 1), [])
        XCTAssertEqual(reducer.keyDown(at: 2), [])
    }

    func test_missing_physical_release_stops_a_ready_hold_once() throws {
        var reducer = ShortcutReducer()
        _ = reducer.keyDown(at: 0)
        _ = reducer.tick(at: 0.2)
        XCTAssertTrue(reducer.preparationDidComplete(for: try XCTUnwrap(reducer.preparationToken)))
        XCTAssertEqual(reducer.recoverLostRelease(isKeyPhysicallyDown: true, at: 1), [])
        XCTAssertEqual(reducer.recoverLostRelease(isKeyPhysicallyDown: false, at: 1), [.stop])
        XCTAssertEqual(reducer.recoverLostRelease(isKeyPhysicallyDown: false, at: 1), [])
    }

    func test_stopped_update_rolls_back_when_the_new_binding_cannot_start() throws {
        let original = DictationBinding.default
        let replacement = try DictationBinding(identifier: "f5")
        let monitor = ShortcutMonitor(binding: original, registrationCheck: { candidate in
            if candidate == replacement { throw ShortcutMonitorError.inputMonitoringRequired }
        })

        XCTAssertThrowsError(try monitor.updateBinding(replacement, startIfStopped: true))
        XCTAssertEqual(monitor.bindingSnapshot, original)
        XCTAssertFalse(monitor.isRunning)
    }

    func test_input_monitoring_error_is_honest_and_points_to_the_flow_bar() {
        let message = ShortcutMonitorError.inputMonitoringRequired.errorDescription ?? ""
        XCTAssertTrue(message.contains("Input Monitoring"))
        XCTAssertTrue(message.contains("Flow Bar microphone"))
    }

    func test_permission_snapshot_is_truthful_and_does_not_prompt_automatically() async {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { probe.microphoneStatus },
            accessibilityStatus: { .denied },
            inputMonitoringStatus: { .notRequired },
            microphoneRequester: {
                probe.microphoneRequestCount += 1
                return false
            },
            settingsOpener: { probe.openedSettings = $0 }
        )

        XCTAssertEqual(service.snapshot(), PermissionSnapshot(
            microphone: .notDetermined,
            accessibility: .denied,
            inputMonitoring: .notRequired
        ))
        XCTAssertEqual(probe.microphoneRequestCount, 0)
        let granted = await service.requestMicrophone()
        XCTAssertFalse(granted)
        XCTAssertEqual(probe.microphoneRequestCount, 1)
        XCTAssertEqual(service.snapshot().microphone, .notDetermined)
    }

    func test_accessibility_recovery_opens_system_settings_without_claiming_a_grant() {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { .denied },
            accessibilityStatus: { .denied },
            inputMonitoringStatus: { .notRequired },
            microphoneRequester: { false },
            settingsOpener: { probe.openedSettings = $0 }
        )

        service.openAccessibilitySettings()

        XCTAssertEqual(probe.openedSettings, PermissionService.accessibilitySettingsURL)
        XCTAssertEqual(service.snapshot().accessibility, .denied)
    }

    func test_input_monitoring_status_and_recovery_are_explicit() {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { .granted },
            accessibilityStatus: { .granted },
            inputMonitoringStatus: { .denied },
            microphoneRequester: { false },
            inputMonitoringRequester: {
                probe.inputRequests += 1
                return false
            },
            settingsOpener: { probe.openedSettings = $0 }
        )
        XCTAssertEqual(service.snapshot().inputMonitoring, .denied)
        XCTAssertEqual(probe.inputRequests, 0)
        XCTAssertFalse(service.requestInputMonitoring())
        service.openInputMonitoringSettings()
        XCTAssertEqual(probe.inputRequests, 1)
        XCTAssertEqual(probe.openedSettings, PermissionService.inputMonitoringSettingsURL)
    }

    func test_microphone_recovery_opens_system_settings_without_claiming_a_grant() {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { .denied },
            accessibilityStatus: { .denied },
            inputMonitoringStatus: { .notRequired },
            microphoneRequester: { false },
            settingsOpener: { probe.openedSettings = $0 }
        )

        service.openMicrophoneSettings()

        XCTAssertEqual(probe.openedSettings, PermissionService.microphoneSettingsURL)
        XCTAssertEqual(service.snapshot().microphone, .denied)
    }

    func test_keyboard_recovery_opens_system_settings() {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { .granted },
            accessibilityStatus: { .granted },
            inputMonitoringStatus: { .granted },
            microphoneRequester: { false },
            settingsOpener: { probe.openedSettings = $0 }
        )

        service.openKeyboardSettings()

        XCTAssertEqual(probe.openedSettings, PermissionService.keyboardSettingsURL)
    }

    func test_system_audio_recovery_opens_system_settings() {
        let probe = PermissionProbe()
        let service = PermissionService(
            microphoneStatus: { .granted },
            accessibilityStatus: { .granted },
            inputMonitoringStatus: { .granted },
            microphoneRequester: { false },
            settingsOpener: { probe.openedSettings = $0 }
        )

        service.openSystemAudioSettings()

        XCTAssertEqual(probe.openedSettings, PermissionService.systemAudioSettingsURL)
    }

    func test_dictation_app_guidance_warns_that_other_apps_may_listen() {
        let guidance = PermissionService.otherDictationAppsGuidance
        XCTAssertTrue(guidance.localizedCaseInsensitiveContains("other dictation apps"))
        XCTAssertTrue(guidance.localizedCaseInsensitiveContains("stop listening"))
    }

    func test_microphone_snapshot_maps_each_system_authorization_truthfully() {
        XCTAssertEqual(PermissionService.microphoneStatus(for: .notDetermined), .notDetermined)
        XCTAssertEqual(PermissionService.microphoneStatus(for: .authorized), .granted)
        XCTAssertEqual(PermissionService.microphoneStatus(for: .denied), .denied)
        XCTAssertEqual(PermissionService.microphoneStatus(for: .restricted), .restricted)
    }

    func test_preferences_default_to_fn_and_persist_valid_choices() throws {
        let defaults = try makeIsolatedDefaults()
        let store = ShortcutPreferencesStore(defaults: defaults)
        XCTAssertEqual(store.load(), .default)

        store.save(try DictationBinding(identifier: "shift+control+space"))
        XCTAssertEqual(store.load().identifier, "ctrl+shift+space")

        defaults.set("invalid", forKey: "dictation.key")
        XCTAssertEqual(store.load(), .default)
    }

    func test_migration_sets_fn_and_removes_the_old_chords() throws {
        let defaults = try makeIsolatedDefaults()
        defaults.set("ctrl+shift+space", forKey: "dictation.shortcut.hold")
        defaults.set("anything", forKey: "dictation.shortcut.toggle")

        let store = ShortcutPreferencesStore(defaults: defaults)

        XCTAssertEqual(defaults.string(forKey: "dictation.key"), "fn")
        XCTAssertNil(defaults.object(forKey: "dictation.shortcut.hold"))
        XCTAssertNil(defaults.object(forKey: "dictation.shortcut.toggle"))
        XCTAssertEqual(store.load(), .default)
    }

    func test_migration_keeps_an_existing_choice() throws {
        let defaults = try makeIsolatedDefaults()
        defaults.set("f5", forKey: "dictation.key")
        defaults.set("ctrl+shift+space", forKey: "dictation.shortcut.hold")

        XCTAssertEqual(ShortcutPreferencesStore(defaults: defaults).load().identifier, "f5")
    }
}

private final class PermissionProbe {
    var microphoneStatus: PermissionStatus = .notDetermined
    var microphoneRequestCount = 0
    var inputRequests = 0
    var openedSettings: URL?
}
