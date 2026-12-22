import Foundation

public enum WorkspacePracticeEvent: String, Sendable {
    case preparing = "parello:practice-preparing"
    case ready = "parello:practice-ready"
    case stopping = "parello:practice-stopping"
    case result = "parello:practice-result"
    case error = "parello:practice-error"
}

public enum WorkspaceEventScript {
    /// Body of an async function: answers once every waiting delete has reached the backend.
    public static let beforeQuit = "await window.parelloBeforeQuit?.(); return true;"
    public static let openSettings = "window.dispatchEvent(new Event('parello:open-settings'));"

    /// Encodes the event payload as a JSON object literal before passing it to WebKit.
    public static func practiceDispatch(_ event: WorkspacePracticeEvent, detail: [String: String]) -> String? {
        guard let payloadData = try? JSONSerialization.data(withJSONObject: detail),
              let payload = String(data: payloadData, encoding: .utf8) else { return nil }
        return "window.dispatchEvent(new CustomEvent('\(event.rawValue)', { detail: \(payload) }));"
    }

    /// Asks the workspace to run one of its own meeting actions. Only allow-listed commands are sent.
    public static func meetingCommandDispatch(_ command: WorkspaceMeetingCommand) -> String {
        "window.dispatchEvent(new CustomEvent('parello:meeting-command', { detail: { action: '\(command.rawValue)' } }));"
    }

    public static func meetingDispatch(detail: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(detail),
              let payloadData = try? JSONSerialization.data(withJSONObject: detail),
              let payload = String(data: payloadData, encoding: .utf8) else { return nil }
        return "window.dispatchEvent(new CustomEvent('parello:meeting-event', { detail: \(payload) }));"
    }
}
