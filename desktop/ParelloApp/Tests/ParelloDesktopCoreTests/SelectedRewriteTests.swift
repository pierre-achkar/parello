import Foundation
import XCTest
@testable import ParelloDesktopCore

private final class SelectedRewriteURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

actor PreviewGate<Value: Sendable> {
    private var continuation: CheckedContinuation<Value, Error>?
    private var result: Result<Value, Error>?
    private var didStart = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []

    func wait() async throws -> Value {
        didStart = true
        startWaiters.forEach { $0.resume() }
        startWaiters.removeAll()
        if let result {
            self.result = nil
            return try result.get()
        }
        return try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
        }
    }

    func waitUntilStarted() async {
        guard !didStart else { return }
        await withCheckedContinuation { startWaiters.append($0) }
    }

    func resume(returning value: Value) {
        if let continuation {
            self.continuation = nil
            continuation.resume(returning: value)
        } else {
            result = .success(value)
        }
    }
}

final class SelectedRewriteTests: XCTestCase {
    func testTransportUsesAuthenticatedDesktopRequestAndDecodesPreview() async throws {
        let endpoint = Self.readyEndpoint
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SelectedRewriteURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        SelectedRewriteURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/api/desktop/selected-rewrite/preview")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(endpoint.token)")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            let body = try XCTUnwrap(Self.requestBody(request))
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
            XCTAssertEqual(object, ["selected_text": "private source"])
            let response = #"{"candidate":"safe candidate","transform_id":"concise-rewrite","transform_name":"Concise rewrite","model":"local-test:4b","elapsed_ms":10}"#
            return (HTTPURLResponse(
                url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil
            )!, Data(response.utf8))
        }

        let transport = SelectedRewriteTransport(endpoint: endpoint, session: session)
        let preview = try await transport.preview(selectedText: "private source")

        XCTAssertEqual(preview, .fixture)
        SelectedRewriteURLProtocol.handler = nil
    }

    func testTransportRejectsNonSuccessResponseWithoutSurfacingItsBody() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SelectedRewriteURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        SelectedRewriteURLProtocol.handler = { request in
            (HTTPURLResponse(
                url: request.url!, statusCode: 503, httpVersion: "HTTP/1.1", headerFields: nil
            )!, Data("private source".utf8))
        }

        let transport = SelectedRewriteTransport(endpoint: Self.readyEndpoint, session: session)
        do {
            _ = try await transport.preview(selectedText: "private source")
            XCTFail("a non-success response must not produce a preview")
        } catch {
            XCTAssertFalse(error.localizedDescription.contains("private source"))
        }
        SelectedRewriteURLProtocol.handler = nil
    }

    func testTransportPassesOnWhyTheRewriteFailed() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SelectedRewriteURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        SelectedRewriteURLProtocol.handler = { request in
            (HTTPURLResponse(
                url: request.url!, statusCode: 503, httpVersion: "HTTP/1.1", headerFields: nil
            )!, Data(#"{"detail":"The rewrite took too long. Try again, or select less text."}"#.utf8))
        }

        let transport = SelectedRewriteTransport(endpoint: Self.readyEndpoint, session: session)
        do {
            _ = try await transport.preview(selectedText: "private source")
            XCTFail("a non-success response must not produce a preview")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The rewrite took too long. Try again, or select less text.")
        }
        SelectedRewriteURLProtocol.handler = nil
    }

    @MainActor
    func testTheFlowBarShowsWhyTheRewriteFailed() async {
        let shown = expectation(description: "error shown")
        let coordinator = makeCoordinator(
            targetProvider: { Self.target(selectedText: "private source") },
            preview: { _, _ in throw SelectedRewriteTransportError.failed("The reason.") }
        )
        coordinator.onStateChange = { state in
            if case .error = state { shown.fulfill() }
        }

        coordinator.beginPreview()

        await fulfillment(of: [shown], timeout: 2)
        XCTAssertEqual(coordinator.state, .error(message: "The reason.", accessibilityPermissionNeeded: false))
    }

    @MainActor
    func testAccessibilityIsCheckedBeforeReadingSelection() {
        var targetReads = 0
        var previewCalls = 0
        let coordinator = makeCoordinator(
            targetProvider: { targetReads += 1; return Self.target() },
            accessibilityGranted: { false },
            preview: { _, _ in previewCalls += 1; return .fixture }
        )

        coordinator.beginPreview()

        XCTAssertEqual(targetReads, 0)
        XCTAssertEqual(previewCalls, 0)
        guard case .error(let message, let accessibilityPermissionNeeded) = coordinator.state else {
            return XCTFail("missing Accessibility permission should be recoverable")
        }
        XCTAssertTrue(accessibilityPermissionNeeded)
        XCTAssertFalse(message.contains("private source"))
    }

    @MainActor
    func testMissingEndpointDoesNotReadSelectionOrStartPreview() {
        var targetReads = 0
        var previewCalls = 0
        let coordinator = makeCoordinator(
            targetProvider: { targetReads += 1; return Self.target() },
            endpoint: nil,
            preview: { _, _ in previewCalls += 1; return .fixture }
        )

        coordinator.beginPreview()

        XCTAssertEqual(targetReads, 0)
        XCTAssertEqual(previewCalls, 0)
        guard case .error(_, accessibilityPermissionNeeded: false) = coordinator.state else {
            return XCTFail("missing endpoint should report a safe recoverable error")
        }
    }

    @MainActor
    func testUnsupportedProtectedBlankAndInaccessibleTargetsNeverStartPreview() {
        let invalidTargets = [
            Self.target(selectedText: nil),
            Self.target(selectedText: "  \n"),
            Self.target(role: "AXButton"),
            Self.target(protected: true),
            Self.target(certain: false),
            Self.target(selection: nil),
        ]

        for invalidTarget in invalidTargets {
            var previewCalls = 0
            let coordinator = makeCoordinator(
                targetProvider: { invalidTarget },
                preview: { _, _ in previewCalls += 1; return .fixture }
            )
            coordinator.beginPreview()

            XCTAssertEqual(previewCalls, 0)
            guard case .error(_, accessibilityPermissionNeeded: false) = coordinator.state else {
                return XCTFail("an unusable selection should fail before inference")
            }
        }
    }

    @MainActor
    func testOversizedSelectionShowsSpecificErrorWithoutStartingPreview() {
        let oversizedText = String(repeating: "a", count: 12_001)
        var previewCalls = 0
        let coordinator = makeCoordinator(
            targetProvider: { Self.target(selectedText: oversizedText) },
            preview: { _, _ in previewCalls += 1; return .fixture }
        )

        coordinator.beginPreview()

        XCTAssertEqual(previewCalls, 0)
        guard case .error(let message, accessibilityPermissionNeeded: false) = coordinator.state else {
            return XCTFail("an oversized selection should fail before contacting the local model")
        }
        XCTAssertTrue(message.contains("12,000"))
        XCTAssertTrue(message.contains("shorter"))
    }

    @MainActor
    func testPreviewShowsOriginalThenReviewAndUsesOnlySafeErrorText() async {
        let target = Self.target(selectedText: "private source")
        let coordinator = makeCoordinator(targetProvider: { target })
        let reviewed = expectation(description: "preview reviewed")
        coordinator.onStateChange = { state in
            if case .review = state { reviewed.fulfill() }
        }

        coordinator.beginPreview()
        guard case .generating(let original) = coordinator.state else {
            return XCTFail("the selected original should be shown while generating")
        }
        XCTAssertEqual(original, "private source")
        await fulfillment(of: [reviewed], timeout: 2)
        guard case .review(let review) = coordinator.state else {
            return XCTFail("a successful local response should enter review")
        }
        XCTAssertEqual(review.original, "private source")
        XCTAssertEqual(review.candidate, "safe candidate")
        XCTAssertEqual(review.transformID, "concise-rewrite")
        XCTAssertTrue(review.canReplace)
        XCTAssertTrue(review.canCopyCandidate)

        let failure = expectation(description: "safe failure")
        let failed = makeCoordinator(
            targetProvider: { target },
            preview: { _, _ in throw NSError(
                domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "private source"]
            ) }
        )
        failed.onStateChange = { state in
            if case .error = state { failure.fulfill() }
        }
        failed.beginPreview()
        await fulfillment(of: [failure], timeout: 2)
        guard case .error(let safeMessage, _) = failed.state else {
            return XCTFail("transport errors should be recoverable")
        }
        XCTAssertFalse(safeMessage.contains("private source"))
    }

    @MainActor
    func testRefreshingUnchangedTargetDoesNotRepublishReviewState() async {
        let target = Self.target(selectedText: "alpha")
        let coordinator = makeCoordinator(targetProvider: { target })
        let reviewed = expectation(description: "preview reviewed")
        reviewed.assertForOverFulfill = false
        var reviewUpdates = 0
        coordinator.onStateChange = { state in
            if case .review = state {
                reviewUpdates += 1
                reviewed.fulfill()
            }
        }

        coordinator.beginPreview()
        await fulfillment(of: [reviewed], timeout: 2)
        coordinator.refreshTargetValidity()
        coordinator.refreshTargetValidity()

        XCTAssertEqual(reviewUpdates, 1)
    }

    @MainActor
    func testCancelSuppressesLatePreviewAndClearsSelection() async {
        let gate = PreviewGate<SelectedRewritePreview>()
        let coordinator = makeCoordinator(
            targetProvider: { Self.target() },
            preview: { _, _ in try await gate.wait() }
        )
        coordinator.beginPreview()
        await gate.waitUntilStarted()

        coordinator.cancel()
        await gate.resume(returning: .fixture)
        await coordinator.cancelAndWait()

        XCTAssertEqual(coordinator.state, .idle)
    }

    @MainActor
    func testStaleSelectionDisablesReplaceButKeepsCandidateCopyable() async {
        let original = Self.target(selectedText: "alpha")
        var current = original
        let pasteboard = FakeRewritePasteboard()
        let insertion = makeInsertionService(pasteboard: pasteboard, targetProvider: { current })
        var copied: String?
        let coordinator = makeCoordinator(
            targetProvider: { current },
            insertionService: insertion,
            copyText: { copied = $0 }
        )
        let reviewed = expectation(description: "preview reviewed")
        reviewed.assertForOverFulfill = false
        coordinator.onStateChange = { state in
            if case .review = state { reviewed.fulfill() }
        }
        coordinator.beginPreview()
        await fulfillment(of: [reviewed], timeout: 2)

        current = Self.target(selectedText: "bravo")
        coordinator.refreshTargetValidity()
        guard case .review(let review) = coordinator.state else {
            return XCTFail("stale review should remain open for Copy")
        }
        XCTAssertFalse(review.canReplace)
        XCTAssertTrue(review.canCopyCandidate)

        coordinator.copyCandidate()
        await coordinator.replace()

        XCTAssertEqual(copied, "safe candidate")
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        guard case .review(let afterRefusal) = coordinator.state else {
            return XCTFail("a stale target must keep the review and Copy fallback")
        }
        XCTAssertFalse(afterRefusal.canReplace)
    }

    @MainActor
    func testReplaceUsesGuardedInsertionAndClearsReviewOnSuccess() async {
        let target = Self.target(selectedText: "alpha")
        let pasteboard = FakeRewritePasteboard()
        let insertion = makeInsertionService(pasteboard: pasteboard, targetProvider: { target })
        let coordinator = makeCoordinator(
            targetProvider: { target },
            insertionService: insertion
        )
        let reviewed = expectation(description: "preview reviewed")
        coordinator.onStateChange = { state in
            if case .review = state { reviewed.fulfill() }
        }
        coordinator.beginPreview()
        await fulfillment(of: [reviewed], timeout: 2)

        await coordinator.replace()

        XCTAssertEqual(pasteboard.writtenTexts.last, "safe candidate")
        XCTAssertEqual(pasteboard.dispatchCount, 1)
        XCTAssertEqual(coordinator.state, .idle)
    }

    @MainActor
    private func makeCoordinator(
        targetProvider: @escaping () -> TargetSnapshot,
        endpoint: BackendEndpoint? = BackendEndpoint(
            port: 45678,
            token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
            pid: 123
        ),
        accessibilityGranted: @escaping () -> Bool = { true },
        preview: @escaping (String, BackendEndpoint) async throws -> SelectedRewritePreview = { _, _ in .fixture },
        insertionService: InsertionService? = nil,
        copyText: @escaping (String) -> Void = { _ in }
    ) -> SelectedRewriteCoordinator {
        SelectedRewriteCoordinator(
            endpointProvider: { endpoint },
            targetProvider: targetProvider,
            accessibilityGranted: accessibilityGranted,
            preview: preview,
            insertionService: insertionService ?? makeInsertionService(
                pasteboard: FakeRewritePasteboard(), targetProvider: targetProvider
            ),
            copyText: copyText
        )
    }

    @MainActor
    private func makeInsertionService(
        pasteboard: FakeRewritePasteboard,
        targetProvider: @escaping () -> TargetSnapshot
    ) -> InsertionService {
        InsertionService(
            targetProvider: targetProvider,
            clipboardFactory: { ClipboardSnapshot(pasteboard: pasteboard) },
            pasteDispatcher: { pasteboard.dispatchCount += 1; return true },
            waitForConsumption: {},
            pasteVerifier: { _, _ in false },
            rewriteTargetProvider: targetProvider
        )
    }

    @MainActor
    private static func target(
        selectedText: String? = "private source",
        selection: NSRange? = NSRange(location: 3, length: 6),
        role: String = "AXTextArea",
        protected: Bool = false,
        certain: Bool = true
    ) -> TargetSnapshot {
        TargetSnapshot(
            processIdentifier: 123,
            bundleIdentifier: "test.target",
            windowIdentifier: "test.window",
            focusedElementIdentifier: "test.editor",
            focusedElementRole: role,
            focusedElementSubrole: nil,
            protectedFieldStatus: protected ? .protected : .unprotected,
            isCertain: certain,
            selectedText: selectedText,
            initialSelectionRange: selection
        )
    }

    private static let readyEndpoint = BackendEndpoint(
        port: 45678,
        token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
        pid: 123
    )

    private static func requestBody(_ request: URLRequest) -> Data? {
        if let httpBody = request.httpBody { return httpBody }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }

        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count < 0 { return nil }
            if count == 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

private extension SelectedRewritePreview {
    static let fixture = SelectedRewritePreview(
        candidate: "safe candidate",
        transformID: "concise-rewrite",
        transformName: "Concise rewrite",
        model: "local-test:4b",
        elapsedMS: 10
    )
}

@MainActor
private final class FakeRewritePasteboard: ClipboardPasteboard {
    var changeCount = 0
    var dispatchCount = 0
    var lastWrittenText: String?
    var writtenTexts: [String] = []
    private var items: [ClipboardItemSnapshot] = []

    func readItems() -> [ClipboardItemSnapshot]? { items }

    func plainText() -> String? { lastWrittenText }

    func writePlainText(_ text: String) -> ClipboardWriteAttempt {
        changeCount += 1
        writtenTexts.append(text)
        lastWrittenText = text
        items = []
        return ClipboardWriteAttempt(succeeded: true, ownershipChangeCount: changeCount)
    }

    func writeItems(_ items: [ClipboardItemSnapshot]) -> Bool {
        self.items = items
        lastWrittenText = nil
        changeCount += 1
        return true
    }
}
