import Foundation

public enum DictationBindingError: Error, Equatable, LocalizedError {
    case singleOrdinaryKey(String)
    case unsupportedCombination(String)

    public var errorDescription: String? {
        switch self {
        case .singleOrdinaryKey:
            return "A single letter or number would type into your document. Add a modifier, or choose fn, a modifier key, or F1–F19."
        case .unsupportedCombination:
            return "That combination is not supported. Use modifiers plus one letter, number or Space."
        }
    }
}

/// What starts dictation: fn, one modifier on a given side, F1–F19, or a combination of
/// modifiers (optionally plus one ordinary key; modifiers match on either side).
public struct DictationBinding: Equatable, Sendable {
    public enum Modifier: String, CaseIterable, Hashable, Sendable {
        case control, option, shift, command

        var identifier: String {
            switch self {
            case .control: "ctrl"
            case .option: "alt"
            case .shift: "shift"
            case .command: "cmd"
            }
        }

        var symbol: String {
            switch self {
            case .control: "⌃"
            case .option: "⌥"
            case .shift: "⇧"
            case .command: "⌘"
            }
        }

        var name: String {
            switch self {
            case .control: "control"
            case .option: "option"
            case .shift: "shift"
            case .command: "command"
            }
        }

        fileprivate var order: Int { Self.allCases.firstIndex(of: self)! }

        /// Side-agnostic CGEventFlags mask.
        fileprivate var flagMask: UInt64 {
            switch self {
            case .control: 0x0004_0000
            case .option: 0x0008_0000
            case .shift: 0x0002_0000
            case .command: 0x0010_0000
            }
        }

        fileprivate func keyCode(right: Bool) -> Int64 {
            switch self {
            case .control: right ? 62 : 59
            case .option: right ? 61 : 58
            case .shift: right ? 60 : 56
            case .command: right ? 54 : 55
            }
        }

        /// Device-dependent (NX_DEVICE*) bit for one side.
        fileprivate func deviceMask(right: Bool) -> UInt64 {
            switch self {
            case .control: right ? 0x2000 : 0x1
            case .option: right ? 0x40 : 0x20
            case .shift: right ? 0x4 : 0x2
            case .command: right ? 0x10 : 0x8
            }
        }

        public static func held(inFlags flags: UInt64) -> Set<Modifier> {
            Set(allCases.filter { flags & $0.flagMask != 0 })
        }
    }

    public enum Kind: Equatable, Sendable {
        case fn
        case modifier(Modifier, right: Bool)
        case functionKey(Int)
        case combo(Set<Modifier>, key: String?)
    }

    public let kind: Kind

    public static let `default` = DictationBinding(kind: .fn)

    private init(kind: Kind) { self.kind = kind }

    public init(identifier: String) throws {
        let value = identifier.lowercased()
        let parts = value.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        if parts.count == 1 {
            guard let kind = Self.singleKind(value) else {
                throw DictationBindingError.singleOrdinaryKey(identifier)
            }
            self.kind = kind
            return
        }
        var modifiers = Set<Modifier>()
        var keys: [String] = []
        for part in parts {
            switch part {
            case "ctrl", "control": modifiers.insert(.control)
            case "alt", "option": modifiers.insert(.option)
            case "shift": modifiers.insert(.shift)
            case "cmd", "command", "meta": modifiers.insert(.command)
            default: keys.append(part)
            }
        }
        let valid = keys.count <= 1
            && (keys.isEmpty ? modifiers.count >= 2 : !modifiers.isEmpty)
            && keys.allSatisfy { Self.keyCodes[$0] != nil }
        guard valid else { throw DictationBindingError.unsupportedCombination(identifier) }
        kind = .combo(modifiers, key: keys.first)
    }

    private static func singleKind(_ value: String) -> Kind? {
        if value == "fn" { return .fn }
        for modifier in Modifier.allCases {
            if value == "left_\(modifier.name)" { return .modifier(modifier, right: false) }
            if value == "right_\(modifier.name)" { return .modifier(modifier, right: true) }
        }
        if value.hasPrefix("f"), let number = Int(value.dropFirst()),
           (1...19).contains(number), String(number) == value.dropFirst() {
            return .functionKey(number)
        }
        return nil
    }

    public var identifier: String {
        switch kind {
        case .fn: "fn"
        case let .modifier(modifier, right): "\(right ? "right" : "left")_\(modifier.name)"
        case let .functionKey(number): "f\(number)"
        case let .combo(modifiers, key):
            (modifiers.sorted { $0.order < $1.order }.map(\.identifier) + (key.map { [$0] } ?? []))
                .joined(separator: "+")
        }
    }

    public var label: String {
        switch kind {
        case .fn: "fn"
        case let .modifier(modifier, right): "\(right ? "Right" : "Left") \(modifier.symbol)"
        case let .functionKey(number): "F\(number)"
        case let .combo(modifiers, key):
            modifiers.sorted { $0.order < $1.order }.map(\.symbol).joined() + (key?.capitalized ?? "")
        }
    }

    /// Key code of the single physical key that is the binding, or the ordinary key of a combo.
    public var virtualKeyCode: Int64? {
        switch kind {
        case .fn: 63
        case let .modifier(modifier, right): modifier.keyCode(right: right)
        case let .functionKey(number): Self.functionKeyCodes[number - 1]
        case let .combo(_, key): key.flatMap { Self.keyCodes[$0] }.map(Int64.init)
        }
    }

    public var requiredModifiers: Set<Modifier> {
        if case let .combo(modifiers, _) = kind { return modifiers }
        return []
    }

    /// True for fn or one specific modifier, which report down/up through `flagsChanged`.
    public var isSingleModifierKey: Bool {
        switch kind {
        case .fn, .modifier: true
        default: false
        }
    }

    public var isModifierOnlyCombo: Bool {
        if case .combo(_, nil) = kind { return true }
        return false
    }

    /// Down/up of fn or a single modifier from a `flagsChanged` event; nil for other bindings.
    public func singleKeyIsDown(flagsRawValue flags: UInt64) -> Bool? {
        switch kind {
        case .fn: flags & 0x0080_0000 != 0 // maskSecondaryFn
        case let .modifier(modifier, right): flags & modifier.deviceMask(right: right) != 0
        default: nil
        }
    }

    /// Whether this ordinary-key press is the binding. The tap swallows exactly these
    /// keyDown/keyUp events so the key never types; everything else passes through.
    public func shouldSwallowKeyDown(keyCode: Int64, modifiers: Set<Modifier>) -> Bool {
        switch kind {
        case .functionKey: keyCode == virtualKeyCode && modifiers.isEmpty
        case let .combo(required, key?): keyCode == virtualKeyCode && modifiers == required 
        default: false
        }
    }

    private static let functionKeyCodes: [Int64] = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80,
    ]

    private static let keyCodes: [String: UInt32] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5,
        "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
        "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
        "equal": 24, "9": 25, "7": 26, "minus": 27, "8": 28, "0": 29,
        "rightbracket": 30, "o": 31, "u": 32, "leftbracket": 33,
        "i": 34, "p": 35, "return": 36, "l": 37, "j": 38,
        "quote": 39, "k": 40, "semicolon": 41, "backslash": 42,
        "comma": 43, "slash": 44, "n": 45, "m": 46, "period": 47,
        "tab": 48, "space": 49, "grave": 50, "delete": 51,
        "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100,
        "f9": 101, "f11": 103, "f10": 109, "f12": 111,
        "f4": 118, "f2": 120, "f1": 122,
    ]
}
