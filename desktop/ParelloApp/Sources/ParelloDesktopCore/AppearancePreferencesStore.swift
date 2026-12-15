import Foundation

public enum AppearanceMode: String, CaseIterable {
    case system
    case light
    case dark
}

public final class AppearancePreferencesStore {
    private static let key = "appearance.mode"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public var mode: AppearanceMode {
        defaults.string(forKey: Self.key).flatMap(AppearanceMode.init(rawValue:)) ?? .system
    }

    public func save(_ mode: AppearanceMode) {
        defaults.set(mode.rawValue, forKey: Self.key)
    }
}
