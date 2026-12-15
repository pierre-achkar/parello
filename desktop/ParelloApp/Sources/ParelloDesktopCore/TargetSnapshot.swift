import AppKit
import ApplicationServices
import Foundation

public enum ProtectedFieldStatus: Equatable, Sendable {
    case protected
    case unprotected
    case unknown
}

/// Captures the target identity and focused element before recording starts.
/// Accessibility is read-only here; text is never written through AX.
@MainActor
public final class TargetSnapshot {
    public let processIdentifier: Int32?
    public let bundleIdentifier: String?
    public let windowIdentifier: String?
    public let focusedElementIdentifier: String?
    public let focusedElementRole: String?
    public let focusedElementSubrole: String?
    public let protectedFieldStatus: ProtectedFieldStatus
    public let isCertain: Bool
    public let selectedText: String?

    private let nativeWindow: AXUIElement?
    private let nativeFocusedElement: AXUIElement?
    private let initialSelectionRange: NSRange?

    init(
        processIdentifier: Int32?,
        bundleIdentifier: String?,
        windowIdentifier: String?,
        focusedElementIdentifier: String?,
        focusedElementRole: String?,
        focusedElementSubrole: String?,
        protectedFieldStatus: ProtectedFieldStatus,
        isCertain: Bool,
        selectedText: String? = nil,
        nativeWindow: AXUIElement? = nil,
        nativeFocusedElement: AXUIElement? = nil,
        initialSelectionRange: NSRange? = nil
    ) {
        self.processIdentifier = processIdentifier
        self.bundleIdentifier = bundleIdentifier
        self.windowIdentifier = windowIdentifier
        self.focusedElementIdentifier = focusedElementIdentifier
        self.focusedElementRole = focusedElementRole
        self.focusedElementSubrole = focusedElementSubrole
        self.protectedFieldStatus = protectedFieldStatus
        self.isCertain = isCertain
        self.selectedText = selectedText
        self.nativeWindow = nativeWindow
        self.nativeFocusedElement = nativeFocusedElement
        self.initialSelectionRange = initialSelectionRange
    }

    /// Reads only the frontmost app/window/focused-element metadata. It never prompts for access.
    public static func capture() -> TargetSnapshot {
        capture(readSelectedText: false)
    }

    /// Reads the selected text only for an explicit rewrite action.
    public static func captureForRewrite() -> TargetSnapshot {
        capture(readSelectedText: true)
    }

    private static func capture(readSelectedText: Bool) -> TargetSnapshot {
        guard let frontmost = NSWorkspace.shared.frontmostApplication else {
            return uncertain(processIdentifier: nil, bundleIdentifier: nil)
        }

        let processIdentifier = frontmost.processIdentifier
        let bundleIdentifier = frontmost.bundleIdentifier
        guard AXIsProcessTrusted() else {
            return uncertain(processIdentifier: processIdentifier, bundleIdentifier: bundleIdentifier)
        }

        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.35)
        guard let focusedApplication = copyElement(system, kAXFocusedApplicationAttribute),
              let focusedApplicationPID = processID(of: focusedApplication),
              focusedApplicationPID == processIdentifier else {
            return uncertain(processIdentifier: processIdentifier, bundleIdentifier: bundleIdentifier)
        }

        AXUIElementSetMessagingTimeout(focusedApplication, 0.35)
        guard let window = copyElement(focusedApplication, kAXFocusedWindowAttribute),
              let focusedElement = copyElement(focusedApplication, kAXFocusedUIElementAttribute) else {
            return uncertain(processIdentifier: processIdentifier, bundleIdentifier: bundleIdentifier)
        }
        AXUIElementSetMessagingTimeout(window, 0.35)
        AXUIElementSetMessagingTimeout(focusedElement, 0.35)

        let role = copyString(focusedElement, kAXRoleAttribute)
        let subrole = copyString(focusedElement, kAXSubroleAttribute)
        let protectedAttribute = copyBoolean(focusedElement, "AXProtectedContent")
        let secure = role == "AXSecureTextField"
            || subrole == "AXSecureTextField"
            || protectedAttribute == true
        let protectionStatus: ProtectedFieldStatus
        if secure {
            protectionStatus = .protected
        } else if role != nil {
            protectionStatus = .unprotected
        } else {
            protectionStatus = .unknown
        }

        let focusedWindowIdentifier = copyString(window, kAXIdentifierAttribute)
            ?? copyString(window, kAXTitleAttribute)
        let focusedElementIdentifier = copyString(focusedElement, kAXIdentifierAttribute)
            ?? copyString(focusedElement, "AXDOMIdentifier")
        let selectedRange = copyRange(focusedElement, kAXSelectedTextRangeAttribute)
        let editable = isEditableTextRole(role)
        let selectedText = readSelectedText
            && editable
            && protectionStatus == .unprotected
            && (selectedRange?.length ?? 0) > 0
            ? copyString(focusedElement, kAXSelectedTextAttribute)
            : nil

        return TargetSnapshot(
            processIdentifier: processIdentifier,
            bundleIdentifier: bundleIdentifier,
            windowIdentifier: focusedWindowIdentifier,
            focusedElementIdentifier: focusedElementIdentifier,
            focusedElementRole: role,
            focusedElementSubrole: subrole,
            protectedFieldStatus: protectionStatus,
            isCertain: editable && protectionStatus == .unprotected && selectedRange != nil,
            selectedText: selectedText,
            nativeWindow: window,
            nativeFocusedElement: focusedElement,
            initialSelectionRange: selectedRange
        )
    }

    var unsafeReason: PasteReasonCode? {
        if protectedFieldStatus == .protected { return .protectedField }
        // No role means Parello could not read the field (no Accessibility, or the app hides it).
        guard focusedElementRole != nil else { return .targetUncertain }
        guard Self.isEditableTextRole(focusedElementRole) else { return .nonEditableTarget }
        guard isCertain, processIdentifier != nil else { return .targetUncertain }
        return nil
    }

    public var hasUsableRewriteSelection: Bool {
        guard protectedFieldStatus == .unprotected,
              Self.isEditableTextRole(focusedElementRole),
              isCertain,
              let initialSelectionRange,
              initialSelectionRange.length > 0,
              let selectedText,
              !selectedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        return true
    }

    public func matchesRewriteTarget(_ other: TargetSnapshot) -> Bool {
        guard hasUsableRewriteSelection,
              other.hasUsableRewriteSelection,
              selectedText == other.selectedText else {
            return false
        }
        return matches(other, requiringSameSelection: true)
    }

    func matches(_ other: TargetSnapshot, requiringSameSelection: Bool = true) -> Bool {
        guard isCertain, other.isCertain,
              processIdentifier == other.processIdentifier,
              bundleIdentifier == other.bundleIdentifier,
              focusedElementRole == other.focusedElementRole,
              focusedElementSubrole == other.focusedElementSubrole,
              protectedFieldStatus == .unprotected,
              other.protectedFieldStatus == .unprotected else {
            return false
        }

        if requiringSameSelection {
            guard let initialSelectionRange, let otherRange = other.initialSelectionRange,
                  NSEqualRanges(initialSelectionRange, otherRange) else {
                return false
            }
        }

        let hasNativeReferences = nativeWindow != nil || nativeFocusedElement != nil
            || other.nativeWindow != nil || other.nativeFocusedElement != nil
        if hasNativeReferences {
            guard let nativeWindow, let otherWindow = other.nativeWindow,
                  let nativeFocusedElement, let otherFocusedElement = other.nativeFocusedElement else {
                return false
            }
            return CFEqual(nativeWindow, otherWindow) && CFEqual(nativeFocusedElement, otherFocusedElement)
        }
        return windowIdentifier == other.windowIdentifier
            && focusedElementIdentifier == other.focusedElementIdentifier
    }

    func verifiesPaste(_ text: String) -> Bool {
        guard protectedFieldStatus == .unprotected,
              let nativeFocusedElement,
              let initialSelectionRange,
              let after = Self.copyRange(nativeFocusedElement, kAXSelectedTextRangeAttribute) else {
            return false
        }
        let selectedText = Self.copyString(nativeFocusedElement, kAXSelectedTextAttribute)
        return Self.isVerifiedInsertion(
            before: initialSelectionRange,
            after: after,
            selectedText: selectedText,
            insertedText: text
        )
    }

    static func isVerifiedInsertion(
        before: NSRange,
        after: NSRange,
        selectedText: String?,
        insertedText: String
    ) -> Bool {
        let insertedRange = NSRange(location: before.location, length: insertedText.utf16.count)
        return NSEqualRanges(after, insertedRange) && selectedText == insertedText
    }

    private static func isEditableTextRole(_ role: String?) -> Bool {
        role == "AXTextField" || role == "AXTextArea"
    }

    private static func uncertain(processIdentifier: Int32?, bundleIdentifier: String?) -> TargetSnapshot {
        TargetSnapshot(
            processIdentifier: processIdentifier,
            bundleIdentifier: bundleIdentifier,
            windowIdentifier: nil,
            focusedElementIdentifier: nil,
            focusedElementRole: nil,
            focusedElementSubrole: nil,
            protectedFieldStatus: .unknown,
            isCertain: false
        )
    }

    private static func processID(of element: AXUIElement) -> Int32? {
        var processIdentifier: pid_t = 0
        guard AXUIElementGetPid(element, &processIdentifier) == .success else { return nil }
        return processIdentifier
    }

    private static func copyElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let value = copyAttribute(element, attribute) else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private static func copyString(_ element: AXUIElement, _ attribute: String) -> String? {
        copyAttribute(element, attribute) as? String
    }

    private static func copyBoolean(_ element: AXUIElement, _ attribute: String) -> Bool? {
        copyAttribute(element, attribute) as? Bool
    }

    private static func copyRange(_ element: AXUIElement, _ attribute: String) -> NSRange? {
        guard let value = copyAttribute(element, attribute),
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(value as! AXValue, .cfRange, &range), range.location >= 0, range.length >= 0 else {
            return nil
        }
        return NSRange(location: range.location, length: range.length)
    }

    private static func copyAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value
    }
}
