import CoreAudio
import Foundation

/// Known call apps, keyed by the bundle ID the microphone reports.
public enum CallApps {
    /// Exact IDs and prefixes (helper processes) mapped to the app the user would name.
    private static let table: [(prefix: String, app: String)] = [
        ("us.zoom.xos", "us.zoom.xos"),
        ("com.microsoft.teams2", "com.microsoft.teams2"), ("com.microsoft.teams", "com.microsoft.teams"),
        ("Cisco-Systems.Spark", "Cisco-Systems.Spark"), ("com.webex.meetingmanager", "com.webex.meetingmanager"),
        ("com.apple.FaceTime", "com.apple.FaceTime"),
        ("com.tinyspeck.slackmacgap", "com.tinyspeck.slackmacgap"),
        ("com.hnc.Discord", "com.hnc.Discord"),
        ("com.skype.skype", "com.skype.skype"),
        // Safari's page audio runs in WebKit helper processes.
        ("com.apple.Safari", "com.apple.Safari"), ("com.apple.WebKit.", "com.apple.Safari"),
        ("com.google.Chrome", "com.google.Chrome"),
        ("company.thebrowser.Browser", "company.thebrowser.Browser"),
        ("com.microsoft.edgemac", "com.microsoft.edgemac"),
        ("org.mozilla.firefox", "org.mozilla.firefox"),
        ("com.brave.Browser", "com.brave.Browser"),
    ]

    /// The call app a bundle ID belongs to (helpers included), or nil for anything else.
    public static func app(forBundleID id: String) -> String? {
        table.first { id == $0.prefix || id.hasPrefix($0.prefix + ".") || ($0.prefix.hasSuffix(".") && id.hasPrefix($0.prefix)) }?.app
    }

    /// True when any of these bundle IDs belongs to a call app.
    public static func isCall(_ ids: Set<String>) -> Bool {
        ids.contains { app(forBundleID: $0) != nil }
    }
}

/// Decides when the Flow Bar offers to record. Pure: the caller feeds it what it sees.
public struct MeetingSuggestion: Sendable {
    public enum Action: Equatable, Sendable {
        case suggest(app: String)
        case hide
    }

    public static let visibleSeconds: TimeInterval = 15

    private var shown: (app: String, since: Date)?
    /// Apps already offered (or ignored) in their current mic session.
    private var handled: Set<String> = []

    public init() {}

    public var shownApp: String? { shown?.app }

    /// `inputBundleIDs` are the raw bundle IDs of processes currently using the microphone.
    public mutating func update(
        inputBundleIDs: Set<String>, isRecording: Bool, isDictating: Bool, enabled: Bool, now: Date
    ) -> Action? {
        let active = Set(inputBundleIDs.compactMap(CallApps.app(forBundleID:)))
        handled.formIntersection(active) // an app that stopped using the mic starts a new session
        if isRecording { handled.formUnion(active) } // a call joined while recording is not offered afterwards
        if let current = shown {
            guard enabled, !isRecording, !isDictating, active.contains(current.app),
                  now.timeIntervalSince(current.since) < Self.visibleSeconds else {
                handled.insert(current.app)
                shown = nil
                return .hide
            }
            return nil
        }
        guard enabled, !isRecording, !isDictating,
              let next = active.subtracting(handled).sorted().first else { return nil }
        handled.insert(next)
        shown = (next, now)
        return .suggest(app: next)
    }

    /// Dismiss or Record pressed: hide now; the app stays handled until it stops using the mic.
    public mutating func dismiss() -> Action? {
        guard shown != nil else { return nil }
        shown = nil
        return .hide
    }
}

/// Polls CoreAudio's process list every 2 s for processes using input (macOS 14+).
/// Polling, not property listeners: one timer is simpler than listening to the process list plus every process.
@MainActor
public final class CallDetector {
    private var timer: Timer?
    private var lastLogged: Set<String> = []
    private let ownPID = ProcessInfo.processInfo.processIdentifier
    private let ownBundleID = Bundle.main.bundleIdentifier ?? "app.parello.desktop"
    public var onChange: ((Set<String>) -> Void)?

    public init() {}

    public func start() {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        poll()
    }

    public func stop() {
        timer?.invalidate()
        timer = nil
    }

    private func poll() {
        let ids = inputBundleIDs()
        let calls = Set(ids.compactMap { CallApps.app(forBundleID: $0) })
        if calls != lastLogged {
            lastLogged = calls
            NSLog("Parello: call detector: call apps using the microphone: %@ (raw: %@)",
                  calls.sorted().joined(separator: ", "), ids.sorted().joined(separator: ", "))
        }
        onChange?(ids)
    }

    /// Bundle IDs of other processes whose input is running. Our own process and bundle (and its children) never count.
    private func inputBundleIDs() -> Set<String> {
        var result: Set<String> = []
        for object in Self.processObjects() {
            guard Self.uint32(object, kAudioProcessPropertyIsRunningInput) == 1,
                  let pid = Self.uint32(object, kAudioProcessPropertyPID).map({ pid_t($0) }), pid != ownPID,
                  let id = Self.bundleID(object),
                  !(id == ownBundleID || id.hasPrefix(ownBundleID + ".")) else { continue }
            result.insert(id)
        }
        return result
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    private static func processObjects() -> [AudioObjectID] {
        var addr = address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size > 0 else { return [] }
        var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &objects) == noErr
        else { return [] }
        return objects
    }

    private static func uint32(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var addr = address(selector)
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value) == noErr ? value : nil
    }

    private static func bundleID(_ object: AudioObjectID) -> String? {
        var addr = address(kAudioProcessPropertyBundleID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value) == noErr, let value else { return nil }
        let id = value.takeRetainedValue() as String
        return id.isEmpty ? nil : id
    }
}
