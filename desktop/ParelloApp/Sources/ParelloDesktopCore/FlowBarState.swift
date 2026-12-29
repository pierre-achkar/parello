import Foundation

public enum FlowBarPhase: String, Equatable, Sendable {
    case hidden
    case resting
    case ready
    case loading
    case listeningHold
    case listeningToggle
    case transcribing
    case cleaning
    case inserting
    case completed
    case error
}

public enum FlowBarListeningMode: Equatable, Sendable {
    case hold
    case toggle
}

public struct FlowBarState: Equatable, Sendable {
    public let phase: FlowBarPhase
    public let errorMessage: String?
    public let recoverableTextAvailable: Bool
    public let microphonePermissionNeeded: Bool
    public let accessibilityPermissionNeeded: Bool
    public let insertionVerified: Bool?
    public let warningMessage: String?

    private init(
        phase: FlowBarPhase,
        errorMessage: String? = nil,
        recoverableTextAvailable: Bool = false,
        microphonePermissionNeeded: Bool = false,
        accessibilityPermissionNeeded: Bool = false,
        insertionVerified: Bool? = nil,
        warningMessage: String? = nil
    ) {
        self.phase = phase
        self.errorMessage = errorMessage
        self.recoverableTextAvailable = recoverableTextAvailable
        self.microphonePermissionNeeded = microphonePermissionNeeded
        self.accessibilityPermissionNeeded = accessibilityPermissionNeeded
        self.insertionVerified = insertionVerified
        self.warningMessage = warningMessage
    }

    public static let resting = FlowBarState(phase: .resting)
    public static let hidden = FlowBarState(phase: .hidden)
    public static let loading = FlowBarState(phase: .loading)
    public static let ready = FlowBarState(phase: .ready)

    public static func listening(_ mode: FlowBarListeningMode) -> FlowBarState {
        FlowBarState(phase: mode == .hold ? .listeningHold : .listeningToggle)
    }

    public static func transcribing(recoverableTextAvailable: Bool = false) -> FlowBarState {
        FlowBarState(phase: .transcribing, recoverableTextAvailable: recoverableTextAvailable)
    }

    public static func cleaning(recoverableTextAvailable: Bool = false) -> FlowBarState {
        FlowBarState(phase: .cleaning, recoverableTextAvailable: recoverableTextAvailable)
    }

    public static func inserting() -> FlowBarState {
        FlowBarState(phase: .inserting, recoverableTextAvailable: true)
    }

    public static func completed(verified: Bool, warning: String? = nil) -> FlowBarState {
        FlowBarState(
            phase: .completed,
            recoverableTextAvailable: true,
            insertionVerified: verified,
            warningMessage: warning
        )
    }

    public static func failed(
        _ message: String,
        recoverableTextAvailable: Bool = false,
        microphonePermissionNeeded: Bool = false,
        accessibilityPermissionNeeded: Bool = false
    ) -> FlowBarState {
        FlowBarState(
            phase: .error,
            errorMessage: message,
            recoverableTextAvailable: recoverableTextAvailable,
            microphonePermissionNeeded: microphonePermissionNeeded,
            accessibilityPermissionNeeded: accessibilityPermissionNeeded
        )
    }

    public var microphoneActive: Bool {
        phase == .listeningHold || phase == .listeningToggle
    }

    public var showsWaveform: Bool {
        microphoneActive || phase == .transcribing || phase == .cleaning
    }

    public var showsStopControl: Bool {
        microphoneActive
    }

    public var showsCancelControl: Bool {
        microphoneActive || phase == .transcribing || phase == .cleaning || phase == .inserting
    }

    public var showsCopyPasteControls: Bool { recoverableTextAvailable }

    /// Once the text is on the clipboard, a "copy the text instead" prompt has done its job.
    public var afterCopy: FlowBarState {
        phase == .error && recoverableTextAvailable ? .resting : self
    }

    public var showsMicrophoneRecovery: Bool { microphonePermissionNeeded }

    public var showsAccessibilityRecovery: Bool { accessibilityPermissionNeeded }

    public static let limitNote = "A dictation can be 2 minutes long. Start a new one to go on."

    public var statusLabel: String {
        switch phase {
        case .hidden: ""
        case .resting: "Ready"
        case .ready: "Ready to dictate"
        case .loading: "Loading model…"
        case .listeningHold, .listeningToggle: "Listening"
        case .transcribing: "Transcribing locally…"
        case .cleaning: "Cleaning up…"
        case .inserting: "Inserting…"
        case .completed:
            if warningMessage != nil, warningMessage != Self.limitNote {
                insertionVerified == true ? "Original transcript inserted" : "Original transcript pasted (not confirmed)"
            }
            else { insertionVerified == true ? "Inserted" : "Pasted (not confirmed)" }
        case .error: "Dictation stopped"
        }
    }

    /// Reduces the local protocol event into a render-only state. Audio capture is started by
    /// the controller only after the backend's explicit ready event.
    public static func reduce(_ event: EventEnvelope, from current: FlowBarState) -> FlowBarState {
        switch event.type {
        case .loading:
            return .loading
        case .ready:
            return .ready
        case .partial:
            return current
        case .transcribing:
            return .transcribing(recoverableTextAvailable: current.recoverableTextAvailable)
        case .cleaning:
            return .cleaning(recoverableTextAvailable: current.recoverableTextAvailable)
        case .result:
            return .inserting()
        case .cancelled:
            return .resting
        case .error:
            return .failed(
                event.payload["message"]?.stringValue ?? "That dictation did not work.",
                recoverableTextAvailable: current.recoverableTextAvailable
            )
        }
    }
}

private extension JSONValue {
    var stringValue: String? {
        guard case .string(let value) = self else { return nil }
        return value
    }
}

enum FlowBarResultText {
    static func extract(_ payload: [String: JSONValue]) -> String? {
        if case .bool(true)? = payload["snippet_matched"],
           case .string(let value)? = payload["final_text"] {
            return value
        }
        for key in ["final_text", "raw_text"] {
            guard case .string(let value)? = payload[key] else { continue }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
    }

    static func cleanupWarning(from payload: [String: JSONValue]) -> String? {
        guard case .string(let warning)? = payload["cleanup_warning"] else { return nil }
        let trimmed = warning.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Cleanup often cannot finish the longest dictations, so both reasons can apply.
    static func warning(from payload: [String: JSONValue], reachedLimit: Bool) -> String? {
        let reasons = [reachedLimit ? FlowBarState.limitNote : nil, cleanupWarning(from: payload)].compactMap { $0 }
        return reasons.isEmpty ? nil : reasons.joined(separator: " ")
    }
}
