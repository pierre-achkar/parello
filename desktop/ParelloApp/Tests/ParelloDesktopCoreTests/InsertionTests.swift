import XCTest
@testable import ParelloDesktopCore

final class InsertionTests: XCTestCase {
    func testNewUserCopyPreventsClipboardRestoration() {
        XCTAssertFalse(ClipboardSnapshot.shouldRestore(currentChangeCount: 12, expectedChangeCount: 11))
    }

    func testOwnedClipboardCanBeRestored() {
        XCTAssertTrue(ClipboardSnapshot.shouldRestore(currentChangeCount: 11, expectedChangeCount: 11))
    }

    @MainActor
    func testSnapshotRestoresEveryReadableClipboardRepresentation() {
        let original = [
            ClipboardItemSnapshot(representations: [
                ClipboardRepresentationSnapshot(type: "public.utf8-plain-text", data: Data("old text".utf8)),
                ClipboardRepresentationSnapshot(type: "com.example.metadata", data: Data([1, 2, 3])),
            ]),
        ]
        let pasteboard = FakePasteboard(items: original, changeCount: 8)
        let snapshot = ClipboardSnapshot(pasteboard: pasteboard)

        XCTAssertNotNil(snapshot)
        let write = snapshot?.writePlainText("new text")
        XCTAssertEqual(pasteboard.items.first?.representations.first?.data, Data("new text".utf8))
        XCTAssertTrue(snapshot?.restoreIfUnchanged(expectedChangeCount: write!.changeCount) ?? false)
        XCTAssertEqual(pasteboard.items, original)
    }

    @MainActor
    func testSnapshotRefusesToOverwriteCopyMadeBeforeAppWrite() {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let snapshot = ClipboardSnapshot(pasteboard: pasteboard)
        pasteboard.userCopy("new user copy")

        let result = snapshot?.writePlainText("dictated text")

        XCTAssertEqual(result?.succeeded, false)
        XCTAssertEqual(pasteboard.lastWrittenText, "new user copy")
        XCTAssertEqual(pasteboard.changeCount, 1)
    }

    @MainActor
    func testCopyRacingWithClipboardWritePreventsDispatchAndIsNotRestoredOver() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        pasteboard.copyDuringNextWrite = "racing user copy"
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "dictated text", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .clipboardChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.lastWrittenText, "racing user copy")
    }

    @MainActor
    func testUnreadableClipboardPreventsAutomaticInsertion() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        pasteboard.readable = false
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "safe text", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .clipboardUnavailable)
        XCTAssertEqual(pasteboard.writeCount, 0)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
    }

    @MainActor
    func testChangedTargetIsNotPastedInto() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let originalTarget = TargetSnapshot.testFixture(identity: "original")
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "other"))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "safe text", target: originalTarget)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .targetChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.writeCount, 0)
    }

    @MainActor
    func testProtectedTargetIsNotPastedInto() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "password", protectedField: true))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "secret", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .protectedField)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.writeCount, 0)
    }

    @MainActor
    func testUnreadableTargetAsksForAccessibilityNotEditableField() {
        let target = TargetSnapshot.testFixture(identity: "unknown", certain: false, role: nil)
        XCTAssertEqual(target.unsafeReason, .targetUncertain)
    }

    @MainActor
    func testNonEditableTargetIsRefused() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "button", role: "AXButton"))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "do not type", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .nonEditableTarget)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.writeCount, 0)
    }

    @MainActor
    func testTargetBecomingProtectedAfterClipboardWriteIsNotPastedInto() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let originalTarget = TargetSnapshot.testFixture(identity: "same-field")
        let provider = FakeTargetProvider(snapshot: originalTarget)
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 {
                    provider.snapshot = .testFixture(identity: "same-field", protectedField: true)
                }
                return provider.snapshot
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "sensitive text", target: originalTarget)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .protectedField)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.items, [])
    }

    @MainActor
    func testChangedSelectionBeforeDispatchIsNotReplaced() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let originalTarget = TargetSnapshot.testFixture(identity: "same-field", selection: NSRange(location: 5, length: 0))
        let provider = FakeTargetProvider(snapshot: originalTarget)
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 {
                    provider.snapshot = .testFixture(identity: "same-field", selection: NSRange(location: 1, length: 4))
                }
                return provider.snapshot
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "replacement", target: originalTarget)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .targetChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.items, [])
    }

    @MainActor
    func testDuplicateSessionDispatchesOnlyOnce() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider)
        let sessionID = UUID()

        let first = await service.deliver(sessionID: sessionID, text: "one time", target: provider.snapshot)
        let second = await service.deliver(sessionID: sessionID, text: "one time", target: provider.snapshot)

        XCTAssertEqual(first.status, .dispatched)
        XCTAssertEqual(second.status, .skipped)
        XCTAssertEqual(second.reason, .duplicateSession)
        XCTAssertEqual(pasteboard.dispatchCount, 1)
    }

    @MainActor
    func testSkippedSessionIsStillOneShotForTheSameIdentifier() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "uncertain", certain: false))
        let service = makeService(pasteboard: pasteboard, provider: provider)
        let sessionID = UUID()

        let first = await service.deliver(sessionID: sessionID, text: "not inserted", target: provider.snapshot)
        let second = await service.deliver(sessionID: sessionID, text: "not inserted", target: provider.snapshot)

        XCTAssertEqual(first.reason, .targetUncertain)
        XCTAssertEqual(second.reason, .duplicateSession)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
    }

    @MainActor
    func testUserCopyDuringConsumptionGracePeriodIsNeverRestoredOver() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            waitForConsumption: {
                pasteboard.userCopy("user copied this")
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "dictated text", target: provider.snapshot)

        XCTAssertEqual(result.status, .dispatched)
        XCTAssertEqual(pasteboard.lastWrittenText, "user copied this")
        XCTAssertEqual(pasteboard.changeCount, 2)
    }

    @MainActor
    func testTargetChangedAfterClipboardWriteRestoresOnlyOwnedClipboard() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let originalTarget = TargetSnapshot.testFixture(identity: "original")
        let provider = FakeTargetProvider(snapshot: originalTarget)
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 { provider.snapshot = .testFixture(identity: "new focus") }
                return provider.snapshot
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "do not redirect", target: originalTarget)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .targetChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.items, [])
        XCTAssertEqual(pasteboard.changeCount, 2)
    }

    @MainActor
    func testCancellationAfterClipboardWritePreventsPasteAndRestoresClipboard() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 {
                    withUnsafeCurrentTask { $0?.cancel() }
                }
                return provider.snapshot
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "cancel before commit", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .cancelled)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.items, [])
        XCTAssertEqual(pasteboard.changeCount, 2)
    }

    @MainActor
    func testUserCopyBeforeDispatchIsNotReplacedByPendingDictation() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 { pasteboard.userCopy("user copy wins") }
                return provider.snapshot
            }
        )

        let result = await service.deliver(sessionID: UUID(), text: "pending text", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .clipboardChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.lastWrittenText, "user copy wins")
        XCTAssertEqual(pasteboard.changeCount, 2)
    }

    @MainActor
    func testFailedPasteDispatchRestoresPriorClipboard() async {
        let pasteboard = FakePasteboard(items: [ClipboardItemSnapshot(representations: [
            ClipboardRepresentationSnapshot(type: "public.utf8-plain-text", data: Data("old".utf8)),
        ])], changeCount: 4)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider, dispatchSucceeds: false)

        let result = await service.deliver(sessionID: UUID(), text: "new", target: provider.snapshot)

        XCTAssertEqual(result.status, .failed)
        XCTAssertEqual(result.reason, .dispatchFailed)
        XCTAssertEqual(pasteboard.items.first?.representations.first?.data, Data("old".utf8))
        XCTAssertEqual(pasteboard.dispatchCount, 1)
    }

    @MainActor
    func testUnicodeNewlinesAndLongTextRemainExactWhenDispatched() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider)
        let text = String(repeating: "Hello 👋\nمرحبا — café. ", count: 300)

        let result = await service.deliver(sessionID: UUID(), text: text, target: provider.snapshot)

        XCTAssertEqual(result.status, .dispatched)
        XCTAssertEqual(pasteboard.lastWrittenText, text)
        XCTAssertEqual(pasteboard.dispatchCount, 1)
        XCTAssertEqual(pasteboard.items, [])
    }

    @MainActor
    func testAccessibilityConfirmationIsReportedSeparatelyFromDispatch() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "target"))
        let service = makeService(pasteboard: pasteboard, provider: provider, verifiesPaste: true)

        let result = await service.deliver(sessionID: UUID(), text: "verified", target: provider.snapshot)

        XCTAssertEqual(result.status, .verified)
        XCTAssertEqual(result.reason, .insertedVerified)
    }

    @MainActor
    func testCaretMovementAloneDoesNotClaimExactInsertionWasVerified() {
        let text = "👋 مرحبا\n"
        let before = NSRange(location: 4, length: 0)
        let after = NSRange(location: 4 + text.utf16.count, length: 0)

        XCTAssertFalse(TargetSnapshot.isVerifiedInsertion(
            before: before,
            after: after,
            selectedText: nil,
            insertedText: text
        ))
    }

    @MainActor
    func testAccessibilitySelectionDoesNotVerifyWrongOrDifferentText() {
        let text = "exact"
        let before = NSRange(location: 2, length: 0)
        let wrongCaret = NSRange(location: 3 + text.utf16.count, length: 0)
        let exactSelection = NSRange(location: before.location, length: text.utf16.count)
        let wrongLocation = NSRange(location: before.location + 1, length: text.utf16.count)

        XCTAssertFalse(TargetSnapshot.isVerifiedInsertion(
            before: before,
            after: wrongCaret,
            selectedText: nil,
            insertedText: text
        ))
        XCTAssertFalse(TargetSnapshot.isVerifiedInsertion(
            before: before,
            after: exactSelection,
            selectedText: "other",
            insertedText: text
        ))
        XCTAssertFalse(TargetSnapshot.isVerifiedInsertion(
            before: before,
            after: wrongLocation,
            selectedText: text,
            insertedText: text
        ))
        XCTAssertTrue(TargetSnapshot.isVerifiedInsertion(
            before: before,
            after: exactSelection,
            selectedText: text,
            insertedText: text
        ))
    }

    @MainActor
    func testUncertainTargetIsRefused() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "unknown", certain: false))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "do not lose", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .targetUncertain)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
    }

    @MainActor
    func testMissingSelectionMetadataIsRefused() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let provider = FakeTargetProvider(snapshot: .testFixture(identity: "no-selection", selection: nil))
        let service = makeService(pasteboard: pasteboard, provider: provider)

        let result = await service.deliver(sessionID: UUID(), text: "do not overwrite", target: provider.snapshot)

        XCTAssertEqual(result.status, .skipped)
        XCTAssertEqual(result.reason, .targetUncertain)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
    }

    @MainActor
    func testRewriteSelectionRequiresNonemptyEditableUnprotectedSelection() {
        XCTAssertTrue(TargetSnapshot.testFixture(
            identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "alpha"
        ).hasUsableRewriteSelection)
        XCTAssertFalse(TargetSnapshot.testFixture(
            identity: "no-selection", selection: nil, selectedText: "alpha"
        ).hasUsableRewriteSelection)
        XCTAssertFalse(TargetSnapshot.testFixture(
            identity: "blank", selection: NSRange(location: 4, length: 5), selectedText: " \n"
        ).hasUsableRewriteSelection)
        XCTAssertFalse(TargetSnapshot.testFixture(
            identity: "protected", protectedField: true,
            selection: NSRange(location: 4, length: 5), selectedText: "secret"
        ).hasUsableRewriteSelection)
        XCTAssertFalse(TargetSnapshot.testFixture(
            identity: "uncertain", certain: false,
            selection: NSRange(location: 4, length: 5), selectedText: "alpha"
        ).hasUsableRewriteSelection)
    }

    @MainActor
    func testRewriteTargetMatchesIdentityRangeAndExactSelectedText() {
        let original = TargetSnapshot.testFixture(
            identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "alpha"
        )
        let sameSelection = TargetSnapshot.testFixture(
            identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "alpha"
        )
        let changedText = TargetSnapshot.testFixture(
            identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "bravo"
        )

        XCTAssertTrue(original.matchesRewriteTarget(sameSelection))
        XCTAssertFalse(original.matchesRewriteTarget(changedText))
    }

    @MainActor
    func testRewriteRejectsChangedTextEvenWhenTargetAndRangeMatch() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let original = TargetSnapshot.testFixture(
            identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "alpha"
        )
        let provider = FakeTargetProvider(snapshot: original)
        var targetReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            currentTarget: {
                targetReads += 1
                if targetReads == 2 {
                    provider.snapshot = .testFixture(
                        identity: "editor", selection: NSRange(location: 4, length: 5), selectedText: "bravo"
                    )
                }
                return provider.snapshot
            }
        )

        let result = await service.deliver(
            sessionID: UUID(), text: "safe rewrite", target: original, requireSameSelectedText: true
        )

        XCTAssertEqual(result.reason, .targetChanged)
        XCTAssertEqual(pasteboard.dispatchCount, 0)
        XCTAssertEqual(pasteboard.items, [])
    }

    @MainActor
    func testRewriteUsesExplicitRewriteSnapshotProviderAndDictationKeepsItsExistingProvider() async {
        let pasteboard = FakePasteboard(items: [], changeCount: 0)
        let range = NSRange(location: 4, length: 5)
        let dictationTarget = TargetSnapshot.testFixture(identity: "editor", selection: range)
        let rewriteTarget = TargetSnapshot.testFixture(
            identity: "editor", selection: range, selectedText: "alpha"
        )
        let provider = FakeTargetProvider(snapshot: dictationTarget)
        var rewriteReads = 0
        let service = makeService(
            pasteboard: pasteboard,
            provider: provider,
            rewriteCurrentTarget: {
                rewriteReads += 1
                return rewriteTarget
            }
        )

        let dictation = await service.deliver(
            sessionID: UUID(), text: "dictated text", target: dictationTarget
        )
        XCTAssertEqual(dictation.status, .dispatched)
        XCTAssertEqual(rewriteReads, 0)

        let rewrite = await service.deliver(
            sessionID: UUID(), text: "rewritten text", target: rewriteTarget, requireSameSelectedText: true
        )
        XCTAssertEqual(rewrite.status, .dispatched)
        XCTAssertEqual(rewriteReads, 2)
    }

    @MainActor
    private func makeService(
        pasteboard: FakePasteboard,
        provider: FakeTargetProvider,
        verifiesPaste: Bool = false,
        waitForConsumption: @escaping () async -> Void = {},
        currentTarget: (() -> TargetSnapshot)? = nil,
        dispatchSucceeds: Bool = true,
        rewriteCurrentTarget: (() -> TargetSnapshot)? = nil
    ) -> InsertionService {
        InsertionService(
            targetProvider: currentTarget ?? { provider.snapshot },
            clipboardFactory: { ClipboardSnapshot(pasteboard: pasteboard) },
            pasteDispatcher: {
                pasteboard.dispatchCount += 1
                return dispatchSucceeds
            },
            waitForConsumption: waitForConsumption,
            pasteVerifier: { _, _ in verifiesPaste },
            rewriteTargetProvider: rewriteCurrentTarget
        )
    }
}

@MainActor
private extension TargetSnapshot {
    static func testFixture(
        identity: String,
        protectedField: Bool = false,
        certain: Bool = true,
        role: String? = "AXTextArea",
        selection: NSRange? = NSRange(location: 0, length: 0),
        selectedText: String? = nil
    ) -> TargetSnapshot {
        TargetSnapshot(
            processIdentifier: 123,
            bundleIdentifier: "test.target",
            windowIdentifier: "test.window",
            focusedElementIdentifier: identity,
            focusedElementRole: role,
            focusedElementSubrole: nil,
            protectedFieldStatus: protectedField ? .protected : .unprotected,
            isCertain: certain
                && selection != nil
                && (role == "AXTextField" || role == "AXTextArea")
                && !protectedField,
            selectedText: selectedText,
            initialSelectionRange: selection
        )
    }
}

@MainActor
private final class FakeTargetProvider {
    var snapshot: TargetSnapshot

    init(snapshot: TargetSnapshot) {
        self.snapshot = snapshot
    }
}

@MainActor
private final class FakePasteboard: ClipboardPasteboard {
    var items: [ClipboardItemSnapshot]
    var changeCount: Int
    var readable = true
    var writeCount = 0
    var dispatchCount = 0
    var lastWrittenText: String?
    var copyDuringNextWrite: String?

    init(items: [ClipboardItemSnapshot], changeCount: Int) {
        self.items = items
        self.changeCount = changeCount
    }

    func readItems() -> [ClipboardItemSnapshot]? {
        readable ? items : nil
    }

    func plainText() -> String? {
        guard let data = items.first?.representations.first(where: { $0.type == "public.utf8-plain-text" })?.data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    func writePlainText(_ text: String) -> ClipboardWriteAttempt {
        writeCount += 1
        lastWrittenText = text
        items = [ClipboardItemSnapshot(representations: [
            ClipboardRepresentationSnapshot(type: "public.utf8-plain-text", data: Data(text.utf8)),
        ])]
        changeCount += 1
        let ownershipChangeCount = changeCount
        if let racingCopy = copyDuringNextWrite {
            copyDuringNextWrite = nil
            userCopy(racingCopy)
        }
        return ClipboardWriteAttempt(succeeded: true, ownershipChangeCount: ownershipChangeCount)
    }

    func writeItems(_ items: [ClipboardItemSnapshot]) -> Bool {
        self.items = items
        changeCount += 1
        return true
    }

    func userCopy(_ text: String) {
        items = [ClipboardItemSnapshot(representations: [
            ClipboardRepresentationSnapshot(type: "public.utf8-plain-text", data: Data(text.utf8)),
        ])]
        lastWrittenText = text
        changeCount += 1
    }
}

final class InsertionMessageTests: XCTestCase {
    /// The Flow Bar shows two lines (~90 characters); longer messages get cut off.
    func testInsertionMessagesFitTheFlowBar() {
        let reasons: [PasteReasonCode] = [.nonEditableTarget, .targetChanged, .targetUncertain, .protectedField, .dispatchFailed]
        for message in reasons.map({ DictationController.insertionMessage($0) })
            + [DictationController.insertionMessage(.targetUncertain, needsAccessibility: true)] {
            XCTAssertLessThanOrEqual(message.count, 80, message)
        }
    }
}
