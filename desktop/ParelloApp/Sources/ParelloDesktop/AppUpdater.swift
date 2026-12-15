import Foundation
import Sparkle

/// In-app updates through Sparkle. Nothing is contacted unless the user presses
/// "Check for updates" or has switched the daily check on (off by default, see Info.plist).
@MainActor
final class AppUpdater {
    static let shared = AppUpdater()
    private let controller: SPUStandardUpdaterController?

    private init() {
        // A development build has no feed, and Sparkle refuses to start without one.
        let feed = Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String ?? ""
        controller = feed.isEmpty ? nil
            : SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
    }

    var isConfigured: Bool { controller != nil }

    var checksAutomatically: Bool {
        get { controller?.updater.automaticallyChecksForUpdates ?? false }
        set { controller?.updater.automaticallyChecksForUpdates = newValue }
    }

    /// Shows Sparkle's own window: up to date, or the new version with an Install button.
    func check() { controller?.checkForUpdates(nil) }
}
