import Foundation

public enum ShortcutAction: Equatable, Sendable {
    case startHold
    case stop
    case startToggle
    case cancel
}

/// Pure tap / hold / double-press state machine for the dictation binding.
/// Callers supply the time of every event so tests need no real clock.
///
/// A press only starts dictation after it has been held for `holdThreshold` with no other
/// key pressed, so ordinary typing (Shift+A) never starts anything. A shorter press is a tap;
/// a second press within `doublePressWindow` of a tap starts hands-free dictation.
public struct ShortcutReducer: Sendable {
    public static let holdThreshold: TimeInterval = 0.2
    public static let doublePressWindow: TimeInterval = 0.4

    private enum Session: Sendable {
        case idle
        case pending // down, waiting to see if it becomes a hold
        case holdPreparing
        case holdCapturing
        case togglePreparing
        case toggleCapturing
    }

    private var session: Session = .idle
    private var keyIsDown = false
    private var pressedAt: TimeInterval = 0
    private var lastTapAt: TimeInterval?
    public private(set) var preparationToken: UUID?
    var allowsDoublePress = true

    public init() {}

    /// True once a session has started (preparing or capturing).
    public var isActive: Bool {
        switch session {
        case .idle, .pending: false
        default: true
        }
    }

    /// True while the press is waiting for `tick` to decide whether it is a hold.
    /// No key press or key-started session is in progress.
    public var isIdle: Bool {
        if case .idle = session { return true }
        return false
    }

    public var isPending: Bool {
        if case .pending = session { return true }
        return false
    }

    public var isBindingDown: Bool { keyIsDown }

    public mutating func keyDown(at time: TimeInterval = ProcessInfo.processInfo.systemUptime) -> [ShortcutAction] {
        guard !keyIsDown else { return [] }
        keyIsDown = true
        switch session {
        case .idle:
            if allowsDoublePress, let tap = lastTapAt, time - tap <= Self.doublePressWindow {
                lastTapAt = nil
                session = .togglePreparing
                preparationToken = UUID()
                return [.startToggle]
            }
            lastTapAt = nil
            session = .pending
            pressedAt = time
            return []
        case .togglePreparing:
            clearSession()
            return [.cancel]
        case .toggleCapturing:
            clearSession()
            return [.stop]
        case .pending, .holdPreparing, .holdCapturing:
            return []
        }
    }

    /// The monitor's timer fired: a press held this long with no other key is a hold.
    public mutating func tick(at time: TimeInterval = ProcessInfo.processInfo.systemUptime) -> [ShortcutAction] {
        guard case .pending = session, keyIsDown, time - pressedAt >= Self.holdThreshold else { return [] }
        session = .holdPreparing
        preparationToken = UUID()
        return [.startHold]
    }

    public mutating func keyUp(at time: TimeInterval = ProcessInfo.processInfo.systemUptime) -> [ShortcutAction] {
        guard keyIsDown else { return [] }
        keyIsDown = false
        switch session {
        case .pending:
            clearSession()
            // A late timer is not a tap; only a genuinely short press is.
            if time - pressedAt < Self.holdThreshold { lastTapAt = time }
            return []
        case .holdCapturing:
            clearSession()
            return [.stop]
        case .holdPreparing:
            clearSession()
            return [.cancel]
        case .idle, .togglePreparing, .toggleCapturing:
            return []
        }
    }

    /// Any other key went down. Only the fact is used, never which key, so Right ⌘+C still copies.
    public mutating func otherKeyDown() -> [ShortcutAction] {
        lastTapAt = nil
        switch session {
        case .pending:
            clearSession()
            return []
        case .holdPreparing, .holdCapturing:
            clearSession()
            return [.cancel]
        case .idle, .togglePreparing, .toggleCapturing:
            return []
        }
    }

    public mutating func escape() -> [ShortcutAction] {
        lastTapAt = nil
        switch session {
        case .idle:
            return []
        case .pending:
            clearSession()
            return []
        default:
            clearSession()
            return [.cancel]
        }
    }

    /// A late model-ready result is accepted only for the currently held request.
    public mutating func preparationDidComplete(for token: UUID) -> Bool {
        guard preparationToken == token else { return false }
        switch session {
        case .holdPreparing where keyIsDown:
            session = .holdCapturing
        case .togglePreparing:
            session = .toggleCapturing
        default:
            return false
        }
        preparationToken = nil
        return true
    }

    /// Recovers if the system omits a key release (for example, the event tap was disabled).
    public mutating func recoverLostRelease(
        isKeyPhysicallyDown: Bool,
        at time: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> [ShortcutAction] {
        guard keyIsDown, !isKeyPhysicallyDown else { return [] }
        return keyUp(at: time)
    }

    /// Called when the system session sleeps, ends, or the owning monitor stops.
    public mutating func reset() -> [ShortcutAction] {
        let wasActive = isActive
        clearSession()
        keyIsDown = false
        lastTapAt = nil
        return wasActive ? [.cancel] : []
    }

    private mutating func clearSession() {
        session = .idle
        preparationToken = nil
    }
}
