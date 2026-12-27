import AppKit
import ApplicationServices
import AVFoundation
import CoreAudio
import Foundation

public enum PermissionStatus: Equatable, Sendable {
    case notDetermined
    case granted
    case denied
    case restricted
    case notRequired
}

public struct AudioInputDevice: Equatable, Sendable {
    public let id: String
    public let name: String
    let systemID: UInt32

    public init(id: String, name: String, systemID: UInt32 = 0) {
        self.id = id
        self.name = name
        self.systemID = systemID
    }
}

public struct PermissionSnapshot: Equatable, Sendable {
    public let microphone: PermissionStatus
    public let accessibility: PermissionStatus
    public let inputMonitoring: PermissionStatus

    public init(
        microphone: PermissionStatus,
        accessibility: PermissionStatus,
        inputMonitoring: PermissionStatus
    ) {
        self.microphone = microphone
        self.accessibility = accessibility
        self.inputMonitoring = inputMonitoring
    }
}

/// Reads real system permission state and requests access only on explicit calls.
public final class PermissionService {
    /// macOS cannot enumerate the shortcuts or listening state of unrelated apps.
    /// Show this guidance anywhere the user configures dictation shortcuts.
    public static let otherDictationAppsGuidance =
        "Before dictating, stop listening in other dictation apps. macOS cannot reliably report which shortcuts those apps use."

    public static let accessibilitySettingsURL = URL(
        string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility"
    )!

    public static let keyboardSettingsURL = URL(string: "x-apple.systempreferences:com.apple.Keyboard-Settings.extension")!
    public static let microphoneSettingsURL = URL(
        string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone"
    )!

    public static let inputMonitoringSettingsURL = URL(
        string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ListenEvent"
    )!

    public static let systemAudioSettingsURL = URL(
        string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture"
    )!

    private let microphoneStatusProvider: () -> PermissionStatus
    private let accessibilityStatusProvider: () -> PermissionStatus
    private let inputMonitoringStatusProvider: () -> PermissionStatus
    private let microphoneRequester: () async -> Bool
    private let inputMonitoringRequester: () -> Bool
    private let settingsOpener: (URL) -> Void
    private let audioInputDevicesProvider: () -> [AudioInputDevice]

    public init() {
        microphoneStatusProvider = Self.systemMicrophoneStatus
        accessibilityStatusProvider = { AXIsProcessTrusted() ? .granted : .denied }
        // The dictation key is heard through an event tap, which needs Input Monitoring.
        inputMonitoringStatusProvider = { CGPreflightListenEventAccess() ? .granted : .denied }
        inputMonitoringRequester = { CGRequestListenEventAccess() }
        microphoneRequester = { await AVCaptureDevice.requestAccess(for: .audio) }
        settingsOpener = { _ = NSWorkspace.shared.open($0) }
        audioInputDevicesProvider = Self.systemAudioInputDevices
    }

    init(
        microphoneStatus: @escaping () -> PermissionStatus,
        accessibilityStatus: @escaping () -> PermissionStatus,
        inputMonitoringStatus: @escaping () -> PermissionStatus,
        microphoneRequester: @escaping () async -> Bool,
        inputMonitoringRequester: @escaping () -> Bool = { false },
        settingsOpener: @escaping (URL) -> Void,
        audioInputDevices: @escaping () -> [AudioInputDevice] = { [] }
    ) {
        microphoneStatusProvider = microphoneStatus
        accessibilityStatusProvider = accessibilityStatus
        inputMonitoringStatusProvider = inputMonitoringStatus
        self.microphoneRequester = microphoneRequester
        self.inputMonitoringRequester = inputMonitoringRequester
        self.settingsOpener = settingsOpener
        audioInputDevicesProvider = audioInputDevices
    }

    public func audioInputDevices() -> [AudioInputDevice] {
        audioInputDevicesProvider()
    }

    private static func systemAudioInputDevices() -> [AudioInputDevice] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var dataSize: UInt32 = 0
        let systemObjectID = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(systemObjectID, &address, 0, nil, &dataSize) == noErr else {
            return []
        }
        let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
        guard count > 0 else { return [] }
        var deviceIDs = [AudioDeviceID](repeating: 0, count: count)
        let readStatus = deviceIDs.withUnsafeMutableBytes { buffer in
            AudioObjectGetPropertyData(systemObjectID, &address, 0, nil, &dataSize, buffer.baseAddress!)
        }
        guard readStatus == noErr else { return [] }

        return deviceIDs.compactMap { deviceID in
            guard hasInputStream(deviceID),
                  let uid = stringProperty(deviceID, selector: kAudioDevicePropertyDeviceUID),
                  let name = stringProperty(deviceID, selector: kAudioObjectPropertyName) else { return nil }
            return AudioInputDevice(id: uid, name: name, systemID: deviceID)
        }
    }

    private static func hasInputStream(_ deviceID: AudioDeviceID) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreams,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var dataSize: UInt32 = 0
        return AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &dataSize) == noErr && dataSize > 0
    }

    private static func stringProperty(_ objectID: AudioObjectID, selector: AudioObjectPropertySelector) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var value: CFString?
        var dataSize = UInt32(MemoryLayout<CFString?>.size)
        let status = withUnsafeMutablePointer(to: &value) { pointer in
            AudioObjectGetPropertyData(objectID, &address, 0, nil, &dataSize, pointer)
        }
        guard status == noErr, let value else { return nil }
        return value as String
    }

    public func snapshot() -> PermissionSnapshot {
        PermissionSnapshot(
            microphone: microphoneStatusProvider(),
            accessibility: accessibilityStatusProvider(),
            inputMonitoring: inputMonitoringStatusProvider()
        )
    }

    public func requestMicrophone() async -> Bool {
        await microphoneRequester()
    }

    /// Shows the system Input Monitoring prompt (first request only) and reports the result.
    public func requestInputMonitoring() -> Bool {
        inputMonitoringRequester()
    }

    public func openInputMonitoringSettings() {
        settingsOpener(Self.inputMonitoringSettingsURL)
    }

    /// Opens the setting the user needs for future cross-app text insertion.
    public func openAccessibilitySettings() {
        settingsOpener(Self.accessibilitySettingsURL)
    }

    /// Opens the setting needed to grant microphone access after an explicit failed attempt.
    public func openMicrophoneSettings() {
        settingsOpener(Self.microphoneSettingsURL)
    }

    /// Opens Screen & System Audio Recording, where system audio is allowed.
    public func openSystemAudioSettings() {
        settingsOpener(Self.systemAudioSettingsURL)
    }

    /// Opens Keyboard settings, where "Press the globe (fn) key to" lives.
    public func openKeyboardSettings() {
        settingsOpener(Self.keyboardSettingsURL)
    }

    private static func systemMicrophoneStatus() -> PermissionStatus {
        microphoneStatus(for: AVCaptureDevice.authorizationStatus(for: .audio))
    }

    static func microphoneStatus(for status: AVAuthorizationStatus) -> PermissionStatus {
        switch status {
        case .notDetermined: .notDetermined
        case .authorized: .granted
        case .denied: .denied
        case .restricted: .restricted
        @unknown default: .denied
        }
    }
}
