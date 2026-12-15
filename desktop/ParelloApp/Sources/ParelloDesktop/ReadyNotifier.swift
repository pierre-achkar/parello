import UserNotifications

/// Posts a "download finished" banner. Asks for permission on first use and never waits for the answer.
final class ReadyNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = ReadyNotifier()

    func post(_ body: String) {
        // UNUserNotificationCenter crashes without an app bundle (e.g. `swift run`).
        guard Bundle.main.bundleIdentifier != nil else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = "Parello"
            content.body = body
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
        }
    }

    // Show the banner even while Parello is the active app.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner])
    }
}
