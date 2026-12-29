import Foundation

public struct SelectedRewriteReview: Equatable, Sendable {
    public let original: String
    public let candidate: String
    public let transformID: String
    public let transformName: String
    public let model: String
    public let elapsedMS: Int
    public var canReplace: Bool
    public var canCopyCandidate: Bool { true }

    public init(
        original: String,
        candidate: String,
        transformID: String,
        transformName: String,
        model: String,
        elapsedMS: Int,
        canReplace: Bool
    ) {
        self.original = original
        self.candidate = candidate
        self.transformID = transformID
        self.transformName = transformName
        self.model = model
        self.elapsedMS = elapsedMS
        self.canReplace = canReplace
    }
}

public enum SelectedRewriteState: Equatable, Sendable {
    case idle
    case reading
    case generating(original: String)
    case review(SelectedRewriteReview)
    case replacing
    case error(message: String, accessibilityPermissionNeeded: Bool)

    public var canCancel: Bool { self != .idle }
}

/// Owns the explicit selected-text request, review, copy, and guarded replace lifecycle.
@MainActor
public final class SelectedRewriteCoordinator {
    private static let maximumSelectionLength = 12_000

    public typealias PreviewRequest = (String, BackendEndpoint) async throws -> SelectedRewritePreview

    public private(set) var state: SelectedRewriteState = .idle {
        didSet { onStateChange?(state) }
    }
    public var onStateChange: ((SelectedRewriteState) -> Void)?

    private let endpointProvider: () -> BackendEndpoint?
    private let targetProvider: () -> TargetSnapshot
    private let accessibilityGranted: () -> Bool
    private let previewRequest: PreviewRequest
    private let insertionService: InsertionService
    private let copyText: (String) -> Void

    private var activeRequestID: UUID?
    private var requestTaskID: UUID?
    private var requestTask: Task<Void, Never>?
    private var validityTask: Task<Void, Never>?
    private var capturedTarget: TargetSnapshot?
    private var replacementAttempted = false

    public init(
        endpointProvider: @escaping () -> BackendEndpoint?,
        targetProvider: @escaping () -> TargetSnapshot,
        accessibilityGranted: @escaping () -> Bool,
        preview: @escaping PreviewRequest,
        insertionService: InsertionService,
        copyText: @escaping (String) -> Void
    ) {
        self.endpointProvider = endpointProvider
        self.targetProvider = targetProvider
        self.accessibilityGranted = accessibilityGranted
        previewRequest = preview
        self.insertionService = insertionService
        self.copyText = copyText
    }

    public func beginPreview() {
        guard state == .idle else { return }
        stopValidityPolling()
        state = .reading

        guard let endpoint = endpointProvider() else {
            state = .error(
                message: "Parello is still starting. Wait a moment, then try again.",
                accessibilityPermissionNeeded: false
            )
            return
        }
        guard accessibilityGranted() else {
            state = .error(
                message: "Allow Accessibility access to read the selected text.",
                accessibilityPermissionNeeded: true
            )
            return
        }

        let target = targetProvider()
        guard target.hasUsableRewriteSelection, let selectedText = target.selectedText else {
            let message = target.protectedFieldStatus == .protected
                ? "Parello cannot rewrite text in a protected field."
                : "Select editable text in another app before rewriting."
            state = .error(message: message, accessibilityPermissionNeeded: false)
            return
        }
        guard selectedText.unicodeScalars.count <= Self.maximumSelectionLength else {
            state = .error(
                message: "Selected text is too long (12,000 characters maximum). Select a shorter passage.",
                accessibilityPermissionNeeded: false
            )
            return
        }

        let requestID = UUID()
        activeRequestID = requestID
        requestTaskID = requestID
        capturedTarget = target
        replacementAttempted = false
        state = .generating(original: selectedText)
        requestTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.finishRequestTask(requestID) }
            do {
                let response = try await self.previewRequest(selectedText, endpoint)
                guard !Task.isCancelled, self.activeRequestID == requestID else { return }
                let candidate = response.candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !candidate.isEmpty, candidate != selectedText.trimmingCharacters(in: .whitespacesAndNewlines) else {
                    self.clearPendingReview()
                    self.state = .error(
                        message: SelectedRewriteTransportError.unknownReason,
                        accessibilityPermissionNeeded: false
                    )
                    return
                }
                let currentTarget = self.targetProvider()
                let canReplace = self.accessibilityGranted()
                    && target.matchesRewriteTarget(currentTarget)
                self.state = .review(SelectedRewriteReview(
                    original: selectedText,
                    candidate: candidate,
                    transformID: response.transformID,
                    transformName: response.transformName,
                    model: response.model,
                    elapsedMS: response.elapsedMS,
                    canReplace: canReplace
                ))
                self.startValidityPolling(for: requestID)
            } catch is CancellationError {
                return
            } catch {
                guard self.activeRequestID == requestID else { return }
                self.clearPendingReview()
                self.state = .error(
                    // Any other error may carry technical words or even the selected text.
                    message: (error as? SelectedRewriteTransportError)?.errorDescription
                        ?? SelectedRewriteTransportError.unknownReason,
                    accessibilityPermissionNeeded: false
                )
            }
        }
    }

    public func cancel() {
        stopValidityPolling()
        activeRequestID = nil
        capturedTarget = nil
        replacementAttempted = false
        requestTask?.cancel()
        state = .idle
    }

    /// Cancels pending work and waits for a cancelled transport to release its in-memory request.
    public func cancelAndWait() async {
        let task = requestTask
        let taskID = requestTaskID
        cancel()
        await task?.value
        if requestTaskID == taskID {
            requestTask = nil
            requestTaskID = nil
        }
    }

    public func copyCandidate() {
        guard case .review(let review) = state, review.canCopyCandidate else { return }
        copyText(review.candidate)
    }

    public func refreshTargetValidity() {
        guard case .review(var review) = state,
              let capturedTarget,
              activeRequestID != nil else { return }
        let canReplace = !replacementAttempted
            && accessibilityGranted()
            && capturedTarget.matchesRewriteTarget(targetProvider())
        guard review.canReplace != canReplace else { return }
        review.canReplace = canReplace
        state = .review(review)
    }

    public func replace() async {
        guard case .review(let review) = state,
              review.canReplace,
              let capturedTarget,
              let requestID = activeRequestID else { return }

        refreshTargetValidity()
        guard case .review(let currentReview) = state, currentReview.canReplace else { return }
        stopValidityPolling()
        replacementAttempted = true
        state = .replacing
        let outcome = await insertionService.deliver(
            sessionID: requestID,
            text: currentReview.candidate,
            target: capturedTarget,
            requireSameSelectedText: true
        )
        guard activeRequestID == requestID else { return }
        switch outcome.status {
        case .verified, .dispatched:
            clearPendingReview()
            state = .idle
        case .skipped, .failed:
            // Keep the candidate copyable, but never offer a second paste attempt.
            var copyableReview = currentReview
            copyableReview.canReplace = false
            state = .review(copyableReview)
        }
    }

    private func startValidityPolling(for requestID: UUID) {
        stopValidityPolling()
        validityTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(nanoseconds: 300_000_000)
                } catch {
                    return
                }
                guard let self, self.activeRequestID == requestID else { return }
                guard case .review = self.state else { return }
                self.refreshTargetValidity()
            }
        }
    }

    private func stopValidityPolling() {
        validityTask?.cancel()
        validityTask = nil
    }

    private func clearPendingReview() {
        stopValidityPolling()
        activeRequestID = nil
        capturedTarget = nil
        replacementAttempted = false
    }

    private func finishRequestTask(_ requestID: UUID) {
        guard requestTaskID == requestID else { return }
        requestTask = nil
        requestTaskID = nil
    }
}
