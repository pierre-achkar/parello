import Foundation

/// Persists only Parello's one dictation binding; unrelated keys are never read.
public final class ShortcutPreferencesStore {
    private enum Key {
        static let dictation = "dictation.key"
        static let legacyHold = "dictation.shortcut.hold"
        static let legacyToggle = "dictation.shortcut.toggle"
    }

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // Older versions stored two Carbon chords. They are not converted: the default is used.
        if defaults.string(forKey: Key.dictation) == nil {
            defaults.set(DictationBinding.default.identifier, forKey: Key.dictation)
            defaults.removeObject(forKey: Key.legacyHold)
            defaults.removeObject(forKey: Key.legacyToggle)
        }
    }

    public func load() -> DictationBinding {
        defaults.string(forKey: Key.dictation).flatMap { try? DictationBinding(identifier: $0) } ?? .default
    }

    public func save(_ binding: DictationBinding) {
        defaults.set(binding.identifier, forKey: Key.dictation)
    }
}
