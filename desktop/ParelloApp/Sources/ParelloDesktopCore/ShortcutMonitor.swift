import AppKit
import Carbon.HIToolbox
import CoreGraphics
import Foundation

public enum ShortcutMonitorError: Error, Equatable, LocalizedError {
    case alreadyStarted
    case inputMonitoringRequired
    case eventHandlerUnavailable(OSStatus)
    case escapeUnavailable(OSStatus)

    public var errorDescription: String? {
        switch self {
        case .alreadyStarted:
            return "Parello’s shortcut is already active."
        case .inputMonitoringRequired:
            return "Parello can’t hear your shortcut. Allow Input Monitoring and Accessibility in System Settings; if both are allowed, quit Parello and open it again. You can still dictate with the Flow Bar microphone."
        case let .eventHandlerUnavailable(status):
            return "Parello could not connect to the macOS shortcut service (\(status))."
        case let .escapeUnavailable(status):
            return "Parello could not reserve Escape while dictation is active (\(status)); dictation was cancelled."
        }
    }
}

/// Listens for the dictation binding with a `CGEventTap`.
///
/// Privacy: the tap callback compares each event's key code with the chosen key (and Escape)
/// and otherwise only learns that "some other key went down". It never logs or stores other
/// keystrokes. The tap is active only so the binding's own ordinary key (F-key or combo key)
/// can be swallowed; every other event, and every modifier/fn event, passes through unchanged.
public final class ShortcutMonitor {
    public typealias ActionHandler = (ShortcutAction, UUID?) -> Void

    private static let signature = OSType(0x53435242) // SCRB
    private static let escapeID: UInt32 = 3
    private static let escapeKeyCode: UInt32 = 53

    private var binding: DictationBinding
    private var reducer = ShortcutReducer()
    private var eventHandler: EventHandlerRef?
    private var eventTap: CFMachPort?
    private var tapSource: CFRunLoopSource?
    private var escapeHotKey: EventHotKeyRef?
    private var recoveryTimer: DispatchSourceTimer?
    private var pendingTimer: DispatchSourceTimer?
    private var swallowingKeyUp = false
    private var deliveryGeneration = 0
    private var waitingForPracticeRelease = false
    private var workspaceObservers: [NSObjectProtocol] = []
    private var onActionStorage: ActionHandler?
    private var onErrorStorage: ((ShortcutMonitorError) -> Void)?
    private let registrationCheck: (DictationBinding) throws -> Void

    /// Esc pressed while no key-started session exists, e.g. dictation started from the Flow Bar button.
    /// The controller decides whether anything is active to cancel.
    public var onEscapeWithoutKeySession: (() -> Void)?

    public var onAction: ActionHandler? {
        get { onMainSync { onActionStorage } }
        set { onMainSync { onActionStorage = newValue } }
    }

    public var onError: ((ShortcutMonitorError) -> Void)? {
        get { onMainSync { onErrorStorage } }
        set { onMainSync { onErrorStorage = newValue } }
    }

    public var isRunning: Bool { onMainSync { eventHandler != nil } }
    public var preparationToken: UUID? { onMainSync { reducer.preparationToken } }
    public var bindingSnapshot: DictationBinding { onMainSync { binding } }

    public convenience init(binding: DictationBinding = .default, onAction: ActionHandler? = nil) {
        self.init(binding: binding, onAction: onAction, registrationCheck: { _ in })
    }

    init(
        binding: DictationBinding,
        onAction: ActionHandler? = nil,
        registrationCheck: @escaping (DictationBinding) throws -> Void
    ) {
        self.binding = binding
        onActionStorage = onAction
        self.registrationCheck = registrationCheck
    }

    deinit {
        stop()
    }

    public func start() throws {
        try onMainSync { try startOnMain() }
    }

    private func startOnMain() throws {
        dispatchPrecondition(condition: .onQueue(.main))
        guard eventHandler == nil else { throw ShortcutMonitorError.alreadyStarted }
        try registrationCheck(binding)

        // Carbon is used only to reserve Escape while a session is active so it is not also
        // delivered to the frontmost app.
        var eventTypes = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
        ]
        var handler: EventHandlerRef?
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(
            GetEventDispatcherTarget(),
            Self.eventHandlerProc,
            eventTypes.count,
            &eventTypes,
            refcon,
            &handler
        )
        guard status == noErr, let handler else {
            throw ShortcutMonitorError.eventHandlerUnavailable(status)
        }

        let mask: CGEventMask = (1 << CGEventType.flagsChanged.rawValue)
            | (1 << CGEventType.keyDown.rawValue)
            | (1 << CGEventType.keyUp.rawValue)
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: Self.tapCallback,
            userInfo: refcon
        ) else {
            RemoveEventHandler(handler)
            throw ShortcutMonitorError.inputMonitoringRequired
        }
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        eventHandler = handler
        eventTap = tap
        tapSource = source
        observeSystemTransitions()
    }

    public func stop() {
        onMainSync { stopOnMain() }
    }

    /// Switches the binding and restores the previous one if the monitor cannot restart.
    public func updateBinding(_ next: DictationBinding, startIfStopped: Bool = false) throws {
        try onMainSync {
            let wasRunning = eventHandler != nil
            guard next != binding || (startIfStopped && !wasRunning) else { return }
            let previous = binding
            if wasRunning { stopOnMain() }
            binding = next
            reducer = ShortcutReducer()
            guard wasRunning || startIfStopped else { return }
            do {
                try startOnMain()
            } catch {
                binding = previous
                if wasRunning { try? startOnMain() }
                throw error
            }
        }
    }

    /// Clears a hold/toggle session when a visible Flow Bar control already owns stop or cancel.
    /// The caller performs that action; the monitor must not emit a duplicate callback.
    public func clearActiveShortcutSession() {
        onMainSync {
            deliveryGeneration &+= 1
            _ = reducer.reset()
            unregisterEscape()
            stopRecoveryTimer()
            stopPendingTimer()
        }
    }

    public func setPracticeMode(_ enabled: Bool) {
        onMainSync {
            let source = CGEventSourceStateID.combinedSessionState
            let flags = CGEventSource.flagsState(source).rawValue
            let bindingHeld = Self.practiceModifiersHeld(binding, flags: flags)
                ?? binding.virtualKeyCode.map { CGEventSource.keyState(source, key: CGKeyCode($0)) }
                ?? false
            // A previous hold must be released before another shortcut can start.
            waitingForPracticeRelease = waitingForPracticeRelease || reducer.isBindingDown || bindingHeld
            clearActiveShortcutSession()
            reducer.allowsDoublePress = !enabled
        }
    }

    static func practiceModifiersHeld(_ binding: DictationBinding, flags: UInt64) -> Bool? {
        if let held = binding.singleKeyIsDown(flagsRawValue: flags) { return held }
        guard binding.isModifierOnlyCombo else { return nil }
        return binding.requiredModifiers.isSubset(of: DictationBinding.Modifier.held(inFlags: flags))
    }

    private func stopOnMain() {
        dispatchPrecondition(condition: .onQueue(.main))
        resetSession()
        stopRecoveryTimer()
        stopPendingTimer()
        swallowingKeyUp = false
        unregisterEscape()
        if let eventTap {
            CGEvent.tapEnable(tap: eventTap, enable: false)
            CFMachPortInvalidate(eventTap)
            self.eventTap = nil
        }
        if let tapSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), tapSource, .commonModes)
            self.tapSource = nil
        }
        if let eventHandler {
            RemoveEventHandler(eventHandler)
            self.eventHandler = nil
        }
        let center = NSWorkspace.shared.notificationCenter
        workspaceObservers.forEach(center.removeObserver)
        workspaceObservers.removeAll()
    }

    /// Completes only the currently active model-preparation request.
    public func preparationDidComplete(for token: UUID) -> Bool {
        onMainSync { reducer.preparationDidComplete(for: token) }
    }

    private func registerEscape() -> OSStatus {
        if escapeHotKey != nil { return noErr }
        var reference: EventHotKeyRef?
        let status = RegisterEventHotKey(
            Self.escapeKeyCode,
            0,
            EventHotKeyID(signature: Self.signature, id: Self.escapeID),
            GetEventDispatcherTarget(),
            OptionBits(kEventHotKeyExclusive),
            &reference
        )
        if status == noErr { escapeHotKey = reference }
        return status
    }

    private func unregisterEscape() {
        if let escapeHotKey {
            UnregisterEventHotKey(escapeHotKey)
            self.escapeHotKey = nil
        }
    }

    /// Carbon delivers Escape (registered only during a session) here.
    private func receive(_ event: EventRef) -> OSStatus {
        var hotKey = EventHotKeyID(signature: 0, id: 0)
        let readStatus = GetEventParameter(
            event,
            EventParamName(kEventParamDirectObject),
            EventParamType(typeEventHotKeyID),
            nil,
            MemoryLayout<EventHotKeyID>.size,
            nil,
            &hotKey
        )
        guard readStatus == noErr, hotKey.signature == Self.signature, hotKey.id == Self.escapeID,
              GetEventKind(event) == UInt32(kEventHotKeyPressed) else {
            return OSStatus(eventNotHandledErr)
        }
        DispatchQueue.main.async { [weak self] in
            self?.handle { $0.escape() }
        }
        return noErr
    }

    /// Runs on the main run loop. Returns true when the event must not reach other apps.
    private func receiveTap(_ type: CGEventType, _ event: CGEvent) -> Bool {
        dispatchPrecondition(condition: .onQueue(.main))
        if waitingForPracticeRelease, [.flagsChanged, .keyDown, .keyUp].contains(type) {
            if let held = Self.practiceModifiersHeld(binding, flags: event.flags.rawValue) {
                waitingForPracticeRelease = held
                return false
            }
            if event.getIntegerValueField(.keyboardEventKeycode) == binding.virtualKeyCode {
                if type == .keyUp {
                    waitingForPracticeRelease = false
                    let swallowed = swallowingKeyUp
                    swallowingKeyUp = false
                    return swallowed
                }
                return false
            }
        }
        switch type {
        case .tapDisabledByTimeout, .tapDisabledByUserInput:
            if let eventTap { CGEvent.tapEnable(tap: eventTap, enable: true) }
            // Events may have been missed while disabled; do not leave a session open.
            swallowingKeyUp = false
            resetSession()
        case .flagsChanged:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            let raw = event.flags.rawValue
            if let isDown = binding.singleKeyIsDown(flagsRawValue: raw) {
                if keyCode == binding.virtualKeyCode {
                    handle { isDown ? $0.keyDown() : $0.keyUp() }
                } else {
                    handle { $0.otherKeyDown() }
                }
            } else if binding.isModifierOnlyCombo {
                let held = DictationBinding.Modifier.held(inFlags: raw)
                let required = binding.requiredModifiers
                if held == required {
                    handle { $0.keyDown() }
                } else {
                    if held.isSuperset(of: required) { handle { $0.otherKeyDown() } }
                    handle { $0.keyUp() }
                }
            } else if case .combo = binding.kind,
                      DictationBinding.Modifier.held(inFlags: raw) != binding.requiredModifiers {
                // A modifier was released while the combo key is down: end the press.
                handle { $0.keyUp() }
            }
        case .keyDown:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            let modifiers = DictationBinding.Modifier.held(inFlags: event.flags.rawValue)
            if binding.shouldSwallowKeyDown(keyCode: keyCode, modifiers: modifiers) {
                swallowingKeyUp = true
                if event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
                    handle { $0.keyDown() }
                }
                return true
            }
            if keyCode == Int64(Self.escapeKeyCode) {
                if reducer.isIdle { onEscapeWithoutKeySession?() } else { handle { $0.escape() } }
            } else {
                handle { $0.otherKeyDown() }
            }
        case .keyUp:
            if swallowingKeyUp, event.getIntegerValueField(.keyboardEventKeycode) == binding.virtualKeyCode {
                swallowingKeyUp = false
                handle { $0.keyUp() }
                return true
            }
        default:
            break
        }
        return false
    }

    private func handle(_ body: (inout ShortcutReducer) -> [ShortcutAction]) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard eventHandler != nil else { return }
        let previousToken = reducer.preparationToken
        apply(body(&reducer), token: previousToken)
        if reducer.isPending { startPendingTimer() } else { stopPendingTimer() }
    }

    /// Fires once, `holdThreshold` after a press, to let the reducer promote it to a hold.
    private func startPendingTimer() {
        guard pendingTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + ShortcutReducer.holdThreshold, leeway: .milliseconds(5))
        timer.setEventHandler { [weak self] in
            self?.pendingTimer = nil
            self?.handle { $0.tick() }
        }
        pendingTimer = timer
        timer.resume()
    }

    private func stopPendingTimer() {
        guard let pendingTimer else { return }
        pendingTimer.setEventHandler {}
        pendingTimer.cancel()
        self.pendingTimer = nil
    }

    private func apply(_ actions: [ShortcutAction], token: UUID?) {
        dispatchPrecondition(condition: .onQueue(.main))
        if actions.contains(.startHold) || actions.contains(.startToggle) {
            let status = registerEscape()
            if status != noErr {
                let cancelledToken = reducer.preparationToken
                let cancelled = reducer.reset()
                report(.escapeUnavailable(status))
                deliver(cancelled, token: cancelledToken ?? token)
                return
            }
            startRecoveryTimer()
        }
        if actions.contains(.stop) || actions.contains(.cancel) {
            unregisterEscape()
            stopRecoveryTimer()
        }
        deliver(actions, token: token ?? reducer.preparationToken)
    }

    func resetSession() {
        dispatchPrecondition(condition: .onQueue(.main))
        let token = reducer.preparationToken
        let actions = reducer.reset()
        unregisterEscape()
        stopRecoveryTimer()
        deliver(actions, token: token)
    }

    private func startRecoveryTimer() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard recoveryTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(
            deadline: .now() + .milliseconds(150),
            repeating: .milliseconds(150),
            leeway: .milliseconds(40)
        )
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let down = Self.isPhysicallyPressed(self.binding)
            self.handle { $0.recoverLostRelease(isKeyPhysicallyDown: down) }
        }
        recoveryTimer = timer
        timer.resume()
    }

    private func stopRecoveryTimer() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let recoveryTimer else { return }
        recoveryTimer.setEventHandler {}
        recoveryTimer.cancel()
        self.recoveryTimer = nil
    }

    static func isPhysicallyPressed(
        _ binding: DictationBinding,
        flags: UInt64 = CGEventSource.flagsState(.combinedSessionState).rawValue,
        keyState: (CGEventSourceStateID, CGKeyCode) -> Bool = CGEventSource.keyState
    ) -> Bool {
        if let isDown = binding.singleKeyIsDown(flagsRawValue: flags) { return isDown }
        let modifiersHeld = DictationBinding.Modifier.held(inFlags: flags) == binding.requiredModifiers
        guard let code = binding.virtualKeyCode else { return modifiersHeld }
        // The tap swallows this key-down before it reaches the combined session state.
        return modifiersHeld && keyState(.hidSystemState, CGKeyCode(code))
    }

    func deliver(_ actions: [ShortcutAction], token: UUID?) {
        guard !actions.isEmpty else { return }
        let generation = deliveryGeneration
        for action in actions {
            let actionToken: UUID?
            switch action {
            case .startHold, .startToggle:
                actionToken = reducer.preparationToken
            case .cancel:
                actionToken = token
            case .stop:
                actionToken = nil
            }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.deliveryGeneration == generation else { return }
                if action == .startHold || action == .startToggle {
                    guard self.reducer.preparationToken == actionToken else { return }
                }
                self.onActionStorage?(action, actionToken)
            }
        }
    }

    private func report(_ error: ShortcutMonitorError) {
        DispatchQueue.main.async { [weak self] in
            self?.onErrorStorage?(error)
        }
    }

    private func observeSystemTransitions() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [
            NSWorkspace.willSleepNotification,
            NSWorkspace.sessionDidResignActiveNotification,
            NSWorkspace.didActivateApplicationNotification,
        ] {
            workspaceObservers.append(center.addObserver(
                forName: name,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.resetSession()
            })
        }
    }

    private static let eventHandlerProc: EventHandlerProcPtr = { _, event, userData in
        guard let event, let userData else { return OSStatus(eventNotHandledErr) }
        let monitor = Unmanaged<ShortcutMonitor>.fromOpaque(userData).takeUnretainedValue()
        return monitor.receive(event)
    }

    private static let tapCallback: CGEventTapCallBack = { _, type, event, userData in
        if let userData,
           Unmanaged<ShortcutMonitor>.fromOpaque(userData).takeUnretainedValue().receiveTap(type, event) {
            return nil // only the binding's own ordinary key is ever swallowed
        }
        return Unmanaged.passUnretained(event)
    }

    private func onMainSync<T>(_ body: () throws -> T) rethrows -> T {
        if Thread.isMainThread { return try body() }
        return try DispatchQueue.main.sync(execute: body)
    }
}
