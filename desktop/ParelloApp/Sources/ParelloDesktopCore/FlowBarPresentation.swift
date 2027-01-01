import CoreGraphics
import Foundation

/// The meeting recording state the Flow Bar shows. The React workspace owns the recording; the
/// bar only mirrors what the workspace reports (plus the short wait after the bar asks it to start).
public enum MeetingBarState: Equatable, Sendable {
    case idle
    case starting
    case recording(startedAt: Date)
    case stopping
    case failed(String, retryable: Bool)

    public var isRecordingOrStopping: Bool {
        switch self {
        case .recording, .stopping: true
        default: false
        }
    }

    /// Whether the reported pause counts: only a running recording can be paused.
    public func showsPaused(_ reported: Bool) -> Bool {
        if case .recording = self { return reported }
        return false
    }

    /// Checks the keys and value types of a `meeting.state` bridge message.
    public static func isValidReport(_ body: [String: Any]) -> Bool {
        let quiet = body["quiet"] as? [String: Any]
        return Set(body.keys).isSubset(of: ["type", "state", "startedAt", "message", "reminder", "indicator", "suggestion", "quiet", "paused"])
            && (body["quiet"] == nil || (quiet.map { Set($0.keys).isSubset(of: ["stopsAt"]) && ($0["stopsAt"] == nil || $0["stopsAt"] is NSNumber) } ?? false))
            && ["reminder", "indicator", "suggestion", "paused"].allSatisfy { body[$0] == nil || body[$0] is Bool }
            && body["state"] is String
            && (body["startedAt"] == nil || body["startedAt"] is NSNumber)
            && (body["message"] == nil || (body["message"] as? String)?.count ?? Int.max <= 1000)
    }

    /// Parses the workspace's `meeting.state` report. Returns nil for anything unknown.
    public static func fromReport(state: String, startedAtMilliseconds: Double?, message: String?, now: Date = Date()) -> MeetingBarState? {
        switch state {
        case "idle": return .idle
        case "stopping": return .stopping
        case "recording":
            let started = startedAtMilliseconds.flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil }
            return .recording(startedAt: min(started ?? now, now))
        case "error":
            let text = (message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return .failed(text.isEmpty ? "The meeting recording stopped. Open Parello to recover it." : String(text.prefix(240)),
                           retryable: false)
        default: return nil
        }
    }
}

/// The menu bar recording indicator and the participant reminder.
public enum RecordingIndicator {
    /// The short texts on the bar. VoiceOver hears the longer ones below, without the dot and the time beside them.
    public static let suggestionLabel = "Record this meeting?"
    public static let reminderLabel = "Let participants know"
    public static let suggestionText = "Meeting detected. Record this meeting?"
    public static let reminderText = "Tell participants you’re recording."
    public static let microphoneOnlyLabel = "Only your microphone is recorded"

    /// The menu bar item exists only while a meeting records and the user kept the indicator on.
    public static func showsStatusItem(meeting: MeetingBarState, enabled: Bool) -> Bool {
        guard enabled, case .recording = meeting else { return false }
        return true
    }

    public static func accessibilityLabel(elapsed: String) -> String {
        "Parello is recording, \(elapsed)"
    }

    /// The Flow Bar time that opens the live transcript.
    public static func openLabel(elapsed: String, paused: Bool) -> String {
        "Recording \(paused ? "paused" : elapsed). Open the live transcript."
    }
}

/// The workspace's "no speech for 2 minutes" warning on a running recording.
/// `stopsAt` is the deadline when the recording will stop by itself, nil when it only asks.
public struct MeetingQuietWarning: Equatable, Sendable {
    public var stopsAt: Date?
    public init(stopsAt: Date?) { self.stopsAt = stopsAt }

    public static let keepLabel = "Keep recording"

    public init(stopsAtMilliseconds: Double?) {
        self.init(stopsAt: stopsAtMilliseconds.map { Date(timeIntervalSince1970: $0 / 1000) })
    }

    public static let title = "No speech for 2 min"

    /// The second line: the countdown, or the question when the recording only asks.
    public func detail(now: Date = Date()) -> String {
        guard let stopsAt else { return "Is the meeting over?" }
        let left = max(0, Int(stopsAt.timeIntervalSince(now).rounded(.up)))
        return "Stops in \(left / 60):" + String(format: "%02d", left % 60)
    }

    /// One line for VoiceOver announcements.
    public func caption(now: Date = Date()) -> String { "\(Self.title). \(detail(now: now))" }
}

/// Commands the Flow Bar sends to the workspace, which runs the same code path as its own buttons.
public enum WorkspaceMeetingCommand: String, CaseIterable, Sendable {
    case start
    case startBoth = "start-both"
    case stop
    case showLive = "show-live"
    case keep
}

public enum FlowBarRecovery: Equatable, Sendable {
    case openMicrophoneSettings
    case openAccessibilitySettings
    case copyText
    case retryDictation
    case retryMeeting
    case openParello

    /// The words on the bar's button; `title` is its full name.
    public var label: String {
        switch self {
        case .openMicrophoneSettings, .openAccessibilitySettings: "Settings"
        default: title
        }
    }

    public var title: String {
        switch self {
        case .openMicrophoneSettings, .openAccessibilitySettings: "Open System Settings"
        case .copyText: "Copy text"
        case .retryDictation, .retryMeeting: "Try again"
        case .openParello: "Open Parello"
        }
    }
}

/// The designed Flow Bar states. Every `FlowBarPhase` and `MeetingBarState` maps to one of these.
public enum FlowBarScene: Equatable, Sendable {
    case hidden
    case resting
    /// Hover or focus: Dictate, Record a meeting and Open Parello. `tip` names the first one.
    case controls(tip: String)
    case listening(label: String, canFinish: Bool)
    case working(label: String, canCancel: Bool)
    case inserted(label: String, warning: String?, offersCopyPaste: Bool)
    case recording(startedAt: Date)
    /// "Meeting detected — Record?" with Record and Dismiss.
    case suggestion
    case error(message: String, recovery: FlowBarRecovery)
}

public enum FlowBarPresentation {
    public static func scene(
        dictation: FlowBarState,
        meeting: MeetingBarState,
        expanded: Bool,
        dictationHint: String,
        suggestion: Bool = false,
        tour: Bool = false,
        available: Bool = true
    ) -> FlowBarScene {
        let dictation = available ? dictation : .hidden
        // A dictation in progress wins; a finished or failed one yields to a running meeting
        // so the Stop control is never hidden behind an old message.
        switch dictation.phase {
        case .loading: return .listening(label: "Loading model…", canFinish: false)
        case .ready: return .listening(label: "Getting ready…", canFinish: false)
        case .listeningHold, .listeningToggle: return .listening(label: "Listening", canFinish: true)
        case .transcribing, .cleaning, .inserting: return .working(label: "Writing…", canCancel: dictation.showsCancelControl)
        case .hidden, .resting, .completed, .error: break
        }
        switch meeting {
        case .recording(let startedAt): return .recording(startedAt: startedAt)
        case .stopping: return .working(label: "Saving…", canCancel: false)
        case .starting: return .working(label: "Starting…", canCancel: false)
        case .failed(let message, let retryable):
            return .error(message: message, recovery: retryable ? .retryMeeting : .openParello)
        case .idle: break
        }
        if suggestion { return .suggestion }
        switch dictation.phase {
        // The tour's stop about the bar shows its buttons, also when the user has hidden it.
        case .hidden: return tour ? .controls(tip: dictationHint) : .hidden
        case .completed:
            let warning = dictation.warningMessage
            return .inserted(label: dictation.statusLabel, warning: warning,
                             offersCopyPaste: warning != nil && dictation.showsCopyPasteControls)
        case .error:
            let recovery: FlowBarRecovery = dictation.showsMicrophoneRecovery ? .openMicrophoneSettings
                : dictation.showsAccessibilityRecovery ? .openAccessibilitySettings
                : dictation.showsCopyPasteControls ? .copyText
                : .retryDictation
            return .error(message: dictation.errorMessage ?? dictation.statusLabel, recovery: recovery)
        default:
            return expanded || tour ? .controls(tip: dictationHint) : .resting
        }
    }

    /// The running time, or "Paused" so the bar never looks as if it records.
    public static func recordingLabel(since start: Date, now: Date, paused: Bool) -> String {
        paused ? "Paused" : elapsedLabel(since: start, now: now)
    }

    /// "4:05" or "1:02:03".
    public static func elapsedLabel(since start: Date, now: Date) -> String {
        let total = max(0, Int(now.timeIntervalSince(start)))
        let (hours, minutes, seconds) = (total / 3600, total % 3600 / 60, total % 60)
        return hours > 0
            ? String(format: "%d:%02d:%02d", hours, minutes, seconds)
            : String(format: "%d:%02d", minutes, seconds)
    }
}

/// Panel sizes per scene. The content hugs the screen edge inside the panel.
public enum FlowBarLayout {
    /// How many lines a problem message may take; the panel has room for them.
    public static let messageLines = 4

    /// Where the pointer keeps the open bar open: the three buttons and a small margin, up to the screen edge.
    /// The panel itself is larger, because it leaves room for the tip.
    public static func hoverSize(edge: FlowBarEdge) -> CGSize {
        edge.isVertical ? CGSize(width: 68, height: 118) : CGSize(width: 122, height: 54)
    }

    /// The open bar itself: three buttons and the card around them.
    public static func controlsSize(edge: FlowBarEdge) -> CGSize {
        edge.isVertical ? CGSize(width: 48, height: 94) : CGSize(width: 98, height: 34)
    }

    public static func windowSize(for scene: FlowBarScene, edge: FlowBarEdge, caption: String? = nil, quiet: Bool = false) -> CGSize {
        // The quiet warning is a tip with a button, taller than the caption.
        if quiet, case .recording = scene { return edge.isVertical ? CGSize(width: 350, height: 120) : CGSize(width: 290, height: 106) }
        // The caption is a tip beside or above the recording pill.
        if let caption, case .recording = scene {
            // Above or below the pill the microphone text needs more width to stay on one line.
            let width: CGFloat = caption == RecordingIndicator.microphoneOnlyLabel ? 270 : 200
            return edge.isVertical ? CGSize(width: 250, height: 120) : CGSize(width: width, height: 96)
        }
        let size: CGSize
        if edge.isVertical {
            switch scene {
            case .hidden: size = .zero
            case .resting: size = CGSize(width: 20, height: 56)
            case .controls: size = CGSize(width: 290, height: 130)
            case .listening: size = CGSize(width: 70, height: 124)
            case .working, .recording: size = CGSize(width: 70, height: 120)
            case .inserted(_, let warning, _): size = warning == nil ? CGSize(width: 70, height: 64) : CGSize(width: 300, height: 120)
            case .error: size = CGSize(width: 300, height: 120)
            case .suggestion: size = CGSize(width: 250, height: 110)
            }
        } else {
            switch scene {
            case .hidden: size = .zero
            case .resting: size = CGSize(width: 56, height: 20)
            case .controls: size = CGSize(width: 230, height: 96)
            case .listening: size = CGSize(width: 240, height: 56)
            case .working: size = CGSize(width: 190, height: 56)
            case .recording: size = CGSize(width: 190, height: 56)
            case .inserted(_, let warning, _): size = warning == nil ? CGSize(width: 230, height: 56) : CGSize(width: 460, height: 68)
            case .error: size = CGSize(width: 480, height: 98)
            case .suggestion: size = CGSize(width: 310, height: 56)
            }
        }
        return size
    }
}
