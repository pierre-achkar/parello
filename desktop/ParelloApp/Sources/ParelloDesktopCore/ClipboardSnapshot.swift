import AppKit
import Foundation

struct ClipboardRepresentationSnapshot: Equatable, Sendable {
    let type: String
    let data: Data
}

struct ClipboardItemSnapshot: Equatable, Sendable {
    let representations: [ClipboardRepresentationSnapshot]
}

@MainActor
protocol ClipboardPasteboard: AnyObject {
    var changeCount: Int { get }
    func readItems() -> [ClipboardItemSnapshot]?
    func plainText() -> String?
    func writePlainText(_ text: String) -> ClipboardWriteAttempt
    func writeItems(_ items: [ClipboardItemSnapshot]) -> Bool
}

struct ClipboardWriteResult: Equatable, Sendable {
    let succeeded: Bool
    let ownershipChangeCount: Int?
    let changeCount: Int
    let containsRequestedText: Bool
}

struct ClipboardWriteAttempt: Equatable, Sendable {
    let succeeded: Bool
    let ownershipChangeCount: Int
}

/// A lossless snapshot of immediately readable pasteboard item/type data.
/// The snapshot never restores over a clipboard change made by the user.
@MainActor
public final class ClipboardSnapshot {
    private let pasteboard: any ClipboardPasteboard
    private let items: [ClipboardItemSnapshot]
    let capturedChangeCount: Int
    var currentChangeCount: Int { pasteboard.changeCount }

    public convenience init?() {
        self.init(pasteboard: NSPasteboardAdapter(pasteboard: .general))
    }

    init?(pasteboard: any ClipboardPasteboard) {
        let initialChangeCount = pasteboard.changeCount
        guard let items = pasteboard.readItems(),
              pasteboard.changeCount == initialChangeCount else {
            return nil
        }
        self.pasteboard = pasteboard
        self.items = items
        capturedChangeCount = initialChangeCount
    }

    /// Writes only plain text when the clipboard still matches the captured state.
    func writePlainText(_ text: String) -> ClipboardWriteResult {
        guard pasteboard.changeCount == capturedChangeCount else {
            return ClipboardWriteResult(
                succeeded: false,
                ownershipChangeCount: nil,
                changeCount: pasteboard.changeCount,
                containsRequestedText: false
            )
        }
        let attempt = pasteboard.writePlainText(text)
        return ClipboardWriteResult(
            succeeded: attempt.succeeded,
            ownershipChangeCount: attempt.ownershipChangeCount,
            changeCount: pasteboard.changeCount,
            containsRequestedText: pasteboard.plainText() == text
        )
    }

    /// Restores the previous contents only while the app still owns the current clipboard.
    @discardableResult
    public func restoreIfUnchanged(expectedChangeCount: Int) -> Bool {
        guard Self.shouldRestore(
            currentChangeCount: pasteboard.changeCount,
            expectedChangeCount: expectedChangeCount
        ) else {
            return false
        }
        return pasteboard.writeItems(items)
    }

    nonisolated public static func shouldRestore(currentChangeCount: Int, expectedChangeCount: Int) -> Bool {
        currentChangeCount == expectedChangeCount
    }
}

@MainActor
private final class NSPasteboardAdapter: ClipboardPasteboard {
    private let pasteboard: NSPasteboard

    var changeCount: Int { pasteboard.changeCount }

    init(pasteboard: NSPasteboard) {
        self.pasteboard = pasteboard
    }

    func readItems() -> [ClipboardItemSnapshot]? {
        guard let pasteboardItems = pasteboard.pasteboardItems else {
            // A truly empty pasteboard is lossless; advertised types without an item are not.
            return pasteboard.types?.isEmpty != false ? [] : nil
        }

        var snapshots: [ClipboardItemSnapshot] = []
        snapshots.reserveCapacity(pasteboardItems.count)
        for item in pasteboardItems {
            var representations: [ClipboardRepresentationSnapshot] = []
            representations.reserveCapacity(item.types.count)
            for type in item.types {
                guard let data = item.data(forType: type) else { return nil }
                representations.append(ClipboardRepresentationSnapshot(type: type.rawValue, data: data))
            }
            snapshots.append(ClipboardItemSnapshot(representations: representations))
        }
        return snapshots
    }

    func plainText() -> String? {
        pasteboard.string(forType: .string)
    }

    func writePlainText(_ text: String) -> ClipboardWriteAttempt {
        let ownershipChangeCount = pasteboard.clearContents()
        guard pasteboard.changeCount == ownershipChangeCount else {
            return ClipboardWriteAttempt(succeeded: false, ownershipChangeCount: ownershipChangeCount)
        }
        let succeeded = pasteboard.setString(text, forType: .string)
        return ClipboardWriteAttempt(succeeded: succeeded, ownershipChangeCount: ownershipChangeCount)
    }

    func writeItems(_ items: [ClipboardItemSnapshot]) -> Bool {
        guard !items.isEmpty else {
            pasteboard.clearContents()
            return true
        }

        var restoredItems: [NSPasteboardItem] = []
        restoredItems.reserveCapacity(items.count)
        for snapshot in items {
            let item = NSPasteboardItem()
            for representation in snapshot.representations {
                guard item.setData(
                    representation.data,
                    forType: NSPasteboard.PasteboardType(representation.type)
                ) else { return false }
            }
            restoredItems.append(item)
        }
        pasteboard.clearContents()
        return pasteboard.writeObjects(restoredItems)
    }
}
