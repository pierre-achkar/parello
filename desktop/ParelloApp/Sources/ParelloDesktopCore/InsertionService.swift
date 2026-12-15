import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

public enum InsertionStatus: String, Equatable, Sendable {
    case verified
    case dispatched
    case skipped
    case failed
}

/// Codes are suitable for local history and diagnostics; none contains dictated text.
public enum PasteReasonCode: String, Equatable, Sendable {
    case insertedVerified
    case insertedUnverified
    case duplicateSession
    case cancelled
    case emptyText
    case targetChanged
    case targetUncertain
    case nonEditableTarget
    case protectedField
    case clipboardUnavailable
    case clipboardChanged
    case clipboardWriteFailed
    case dispatchFailed
}

public struct PasteOutcome: Equatable, Sendable {
    public let status: InsertionStatus
    public let reason: PasteReasonCode

    public init(status: InsertionStatus, reason: PasteReasonCode) {
        self.status = status
        self.reason = reason
    }
}

/// Owns the one-shot commit from a completed dictation result to a guarded Command-V.
@MainActor
public final class InsertionService {
    private let targetProvider: () -> TargetSnapshot
    private let clipboardFactory: () -> ClipboardSnapshot?
    private let pasteDispatcher: () -> Bool
    private let waitForConsumption: () async -> Void
    private let pasteVerifier: (TargetSnapshot, String) -> Bool
    private let rewriteTargetProvider: (() -> TargetSnapshot)?
    private var recentSessionSet = Set<UUID>()

    public convenience init() {
        self.init(
            targetProvider: { TargetSnapshot.capture() },
            clipboardFactory: { ClipboardSnapshot() },
            pasteDispatcher: Self.postCommandV,
            waitForConsumption: Self.waitForPasteboardConsumption,
            pasteVerifier: { target, text in target.verifiesPaste(text) },
            rewriteTargetProvider: { TargetSnapshot.captureForRewrite() }
        )
    }

    init(
        targetProvider: @escaping () -> TargetSnapshot,
        clipboardFactory: @escaping () -> ClipboardSnapshot?,
        pasteDispatcher: @escaping () -> Bool,
        waitForConsumption: @escaping () async -> Void,
        pasteVerifier: @escaping (TargetSnapshot, String) -> Bool,
        rewriteTargetProvider: (() -> TargetSnapshot)? = nil
    ) {
        self.targetProvider = targetProvider
        self.clipboardFactory = clipboardFactory
        self.pasteDispatcher = pasteDispatcher
        self.waitForConsumption = waitForConsumption
        self.pasteVerifier = pasteVerifier
        self.rewriteTargetProvider = rewriteTargetProvider
    }

    public func deliver(
        sessionID: UUID,
        text: String,
        target: TargetSnapshot,
        requireSameSelectedText: Bool = false
    ) async -> PasteOutcome {
        guard !Task.isCancelled else { return PasteOutcome(status: .skipped, reason: .cancelled) }
        guard recentSessionSet.insert(sessionID).inserted else {
            return PasteOutcome(status: .skipped, reason: .duplicateSession)
        }
        guard !text.isEmpty else { return PasteOutcome(status: .skipped, reason: .emptyText) }

        if let unsafeReason = target.unsafeReason {
            return PasteOutcome(status: .skipped, reason: unsafeReason)
        }
        let initialCurrentTarget = currentTarget(requireSameSelectedText: requireSameSelectedText)
        if let unsafeReason = initialCurrentTarget.unsafeReason {
            return PasteOutcome(status: .skipped, reason: unsafeReason)
        }
        guard targetsMatch(target, initialCurrentTarget, requireSameSelectedText: requireSameSelectedText) else {
            return PasteOutcome(status: .skipped, reason: .targetChanged)
        }
        guard let clipboard = clipboardFactory() else {
            return PasteOutcome(status: .skipped, reason: .clipboardUnavailable)
        }
        guard !Task.isCancelled else { return PasteOutcome(status: .skipped, reason: .cancelled) }

        let clipboardWrite = clipboard.writePlainText(text)
        guard let ownedChangeCount = clipboardWrite.ownershipChangeCount else {
            return PasteOutcome(status: .skipped, reason: .clipboardChanged)
        }
        guard clipboardWrite.succeeded else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .failed, reason: .clipboardWriteFailed)
        }
        guard clipboardWrite.changeCount == ownedChangeCount,
              clipboardWrite.containsRequestedText else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .skipped, reason: .clipboardChanged)
        }

        guard !Task.isCancelled else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .skipped, reason: .cancelled)
        }
        let dispatchTarget = currentTarget(requireSameSelectedText: requireSameSelectedText)
        if let unsafeReason = dispatchTarget.unsafeReason {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .skipped, reason: unsafeReason)
        }
        guard targetsMatch(target, dispatchTarget, requireSameSelectedText: requireSameSelectedText) else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .skipped, reason: .targetChanged)
        }
        guard !Task.isCancelled else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .skipped, reason: .cancelled)
        }
        guard ownedChangeCount == clipboard.currentChangeCount else {
            return PasteOutcome(status: .skipped, reason: .clipboardChanged)
        }

        guard pasteDispatcher() else {
            clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
            return PasteOutcome(status: .failed, reason: .dispatchFailed)
        }

        await waitForConsumption()
        let finalTarget = targetProvider()
        let verified = target.matches(finalTarget, requiringSameSelection: false) && pasteVerifier(target, text)
        clipboard.restoreIfUnchanged(expectedChangeCount: ownedChangeCount)
        return PasteOutcome(
            status: verified ? .verified : .dispatched,
            reason: verified ? .insertedVerified : .insertedUnverified
        )
    }

    private func targetsMatch(
        _ original: TargetSnapshot,
        _ current: TargetSnapshot,
        requireSameSelectedText: Bool
    ) -> Bool {
        if requireSameSelectedText {
            return original.matchesRewriteTarget(current)
        }
        return original.matches(current)
    }

    private func currentTarget(requireSameSelectedText: Bool) -> TargetSnapshot {
        if requireSameSelectedText, let rewriteTargetProvider {
            return rewriteTargetProvider()
        }
        return targetProvider()
    }

    private static func postCommandV() -> Bool {
        guard AXIsProcessTrusted(),
              let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: true),
              let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: false) else {
            return false
        }
        keyDown.flags = .maskCommand
        keyUp.flags = .maskCommand
        keyDown.post(tap: .cghidEventTap)
        keyUp.post(tap: .cghidEventTap)
        return true
    }

    private static func waitForPasteboardConsumption() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(400)) {
                continuation.resume()
            }
        }
    }
}
