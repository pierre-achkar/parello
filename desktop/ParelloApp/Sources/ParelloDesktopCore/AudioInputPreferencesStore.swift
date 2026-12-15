import Foundation

/// Persists the selected microphone by its stable AVFoundation device identifier.
public final class AudioInputPreferencesStore {
    private static let key = "dictation.audio-input-device-id"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func selectedDeviceID(availableDevices: [AudioInputDevice]) -> String? {
        guard let selected = defaults.string(forKey: Self.key),
              availableDevices.contains(where: { $0.id == selected }) else { return nil }
        return selected
    }

    public func save(_ deviceID: String?) {
        guard let deviceID else {
            defaults.removeObject(forKey: Self.key)
            return
        }
        defaults.set(deviceID, forKey: Self.key)
    }
}
