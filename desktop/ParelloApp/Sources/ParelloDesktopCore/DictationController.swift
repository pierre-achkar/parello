import AppKit
import Foundation

/// Owns the native path from a shortcut to a guarded one-shot insertion.
@MainActor
public final class DictationController {
    public private(set) var state: FlowBarState = .hidden {
        didSet { onStateChange?(state); if meetingSuggestionApp != nil { evaluateMeetingSuggestion() } }
    }
    /// Whether dictation can start: the workspace says so once the onboarding is over and the speech model is here.
    /// Until then there is no Flow Bar and the key does nothing, so that a first user never meets an error.
    public var dictationAvailable = false {
        didSet { if oldValue != dictationAvailable { onStateChange?(state) } }
    }
    public var onStateChange: ((FlowBarState) -> Void)?
    public var onAudioLevel: ((Float) -> Void)?
    public var onOpenWorkspace: (() -> Void)?
    public private(set) var meetingState: MeetingBarState = .idle {
        didSet { onMeetingStateChange?(meetingState) }
    }
    public var onMeetingStateChange: ((MeetingBarState) -> Void)?
    /// Saved settings, as last reported by the workspace. Both default on.
    public private(set) var recordingIndicatorEnabled = true {
        didSet { if oldValue != recordingIndicatorEnabled { onMeetingStateChange?(meetingState) } }
    }
    /// The caption over the recording, for a few seconds: the participant reminder or "only your microphone".
    public private(set) var meetingCaption: String? {
        didSet { if oldValue != meetingCaption { onMeetingStateChange?(meetingState) } }
    }
    /// The workspace's no-speech warning while a meeting records.
    public private(set) var meetingQuiet: MeetingQuietWarning? {
        didSet { if oldValue != meetingQuiet { onMeetingStateChange?(meetingState) } }
    }
    /// The workspace records but saves nothing right now.
    public private(set) var meetingPaused = false {
        didSet { if oldValue != meetingPaused { onMeetingStateChange?(meetingState) } }
    }
    private var meetingCaptionTask: Task<Void, Never>?
    /// What the last Flow Bar start asked for, so that Retry asks for the same.
    private var meetingStartCommand = WorkspaceMeetingCommand.start
    /// Saved setting: suggest recording when a call starts. On until the workspace says otherwise.
    public private(set) var meetingSuggestionEnabled = true
    /// The call app the Flow Bar currently offers to record, if any.
    public private(set) var meetingSuggestionApp: String? {
        didSet { if oldValue != meetingSuggestionApp { onMeetingStateChange?(meetingState) } }
    }
    private var meetingSuggestion = MeetingSuggestion()
    private let callDetector = CallDetector()
    private var lastInputBundleIDs: Set<String> = []
    private var suggestionTimeout: Task<Void, Never>?
    /// True while a call app uses the microphone.
    public var callIsRunning: Bool { CallApps.isCall(lastInputBundleIDs) }
    /// Sends a command to the workspace page; returns false when no workspace page can receive it.
    public var onMeetingCommand: ((WorkspaceMeetingCommand) -> Bool)?
    /// Moves the Flow Bar to an edge of the display it is on (Settings › General).
    public var onFlowBarEdgeRequest: ((FlowBarEdge) -> Void)?
    /// Opens the Flow Bar for the tour, or closes it again. Returns where its buttons are on the screen.
    public var onFlowBarTour: ((Bool) -> CGRect?)?
    public let flowBarPositions: FlowBarPositionStore
    public var onPracticeEvent: ((UUID, WorkspacePracticeEvent, [String: String]) -> Void)?
    public var isPracticePageActive: (() -> Bool)?
    public var onSelectedRewriteStateChange: ((SelectedRewriteState) -> Void)?
    public var onAppearanceChange: ((AppearanceMode) -> Void)?
    public var selectedRewriteState: SelectedRewriteState { selectedRewriteCoordinator.state }
    public var hasLastText: Bool { lastText != nil }
    public var appearanceMode: AppearanceMode { appearancePreferences.mode }
    /// The Flow Bar tip on the microphone, for example "Dictate, or hold fn".
    public var dictationHint: String {
        shortcuts.isRunning
            ? "Dictate, or hold \(shortcuts.bindingSnapshot.label)"
            : "Dictate"
    }

    private let shortcuts: ShortcutMonitor
    private let permissionService: PermissionService
    private let shortcutPreferences: ShortcutPreferencesStore
    private let audioInputPreferences: AudioInputPreferencesStore
    private let appearancePreferences: AppearancePreferencesStore
    private var activePracticeSession = false
    private var practiceFocus: (id: UUID, isEligible: () -> Bool)?
    private let insertionService: InsertionService
    private var endpoint: BackendEndpoint?
    private var transport: DictationSocketTransport?
    private var receiveTask: Task<Void, Never>?
    private var completionTask: Task<Void, Never>?
    private var audioCapture: AudioCapture?
    private var captureFailureSessionID: UUID?
    private var reachedLimit = false
    private var activeSessionID: UUID?
    private var activeTarget: TargetSnapshot?
    private var activeMode: FlowBarListeningMode?
    private var preparationToken: UUID?
    private var lastText: String?
    private var shortcutError: String?
    private var meetingStartTimeout: Task<Void, Never>?

    private lazy var selectedRewriteCoordinator: SelectedRewriteCoordinator = {
        let coordinator = SelectedRewriteCoordinator(
            endpointProvider: { [weak self] in self?.endpoint },
            targetProvider: { TargetSnapshot.captureForRewrite() },
            accessibilityGranted: { [weak self] in
                self?.permissionService.snapshot().accessibility == .granted
            },
            preview: { selectedText, endpoint in
                try await SelectedRewriteTransport(endpoint: endpoint).preview(selectedText: selectedText)
            },
            insertionService: insertionService,
            copyText: { text in
                let pasteboard = NSPasteboard.general
                pasteboard.clearContents()
                _ = pasteboard.setString(text, forType: .string)
            }
        )
        coordinator.onStateChange = { [weak self] state in
            self?.onSelectedRewriteStateChange?(state)
        }
        return coordinator
    }()

    private let electronAccessibility: ElectronAccessibility

    public init(
        permissionService: PermissionService = PermissionService(),
        insertionService: InsertionService? = nil,
        shortcuts: ShortcutMonitor? = nil,
        shortcutPreferences: ShortcutPreferencesStore = ShortcutPreferencesStore(),
        audioInputPreferences: AudioInputPreferencesStore = AudioInputPreferencesStore(),
        appearancePreferences: AppearancePreferencesStore = AppearancePreferencesStore(),
        flowBarPositions: FlowBarPositionStore = FlowBarPositionStore(),
        electronAccessibility: ElectronAccessibility? = nil
    ) {
        self.flowBarPositions = flowBarPositions
        self.electronAccessibility = electronAccessibility ?? ElectronAccessibility()
        self.permissionService = permissionService
        self.shortcutPreferences = shortcutPreferences
        self.audioInputPreferences = audioInputPreferences
        self.appearancePreferences = appearancePreferences
        let insertionService = insertionService ?? InsertionService()
        let shortcuts = shortcuts ?? ShortcutMonitor(binding: shortcutPreferences.load())
        self.insertionService = insertionService
        self.shortcuts = shortcuts
        shortcuts.onEscapeWithoutKeySession = { [weak self] in
            guard let self, self.activeSessionID != nil, !self.activePracticeSession else { return }
            self.cancelSession()
        }
        shortcuts.onAction = { [weak self] action, token in
            self?.handleShortcut(action, token: token)
        }
        shortcuts.onError = { [weak self] error in
            self?.shortcutError = error.localizedDescription
            self?.state = .failed(error.localizedDescription, recoverableTextAvailable: self?.lastText != nil)
        }
        self.electronAccessibility.start()
    }

    public func backendDidStart(_ endpoint: BackendEndpoint) {
        self.endpoint = endpoint
        do {
            if !shortcuts.isRunning { try shortcuts.start() }
            shortcutError = nil
        } catch {
            // The dictation key is off, but the Flow Bar microphone still works.
            shortcutError = error.localizedDescription
        }
        state = .resting
    }

    public func backendDidFail(_ message: String) {
        disarmPractice()
        selectedRewriteCoordinator.cancel()
        endpoint = nil
        shortcuts.clearActiveShortcutSession()
        shortcuts.stop()
        if activeSessionID != nil {
            let resources = detachActiveSession()
            state = .failed(message, recoverableTextAvailable: lastText != nil)
            Task {
                await resources.capture?.cancel()
                await resources.transport?.cancel()
            }
        } else {
            state = .failed(message, recoverableTextAvailable: lastText != nil)
        }
    }

    public func openWorkspace() { onOpenWorkspace?() }

    public func hideFlowBar() {
        selectedRewriteCoordinator.cancel()
        state = .hidden
    }

    public func beginSelectedRewrite() {
        guard activeSessionID == nil else { return }
        selectedRewriteCoordinator.beginPreview()
    }

    public func cancelSelectedRewrite() { selectedRewriteCoordinator.cancel() }

    public func copySelectedRewrite() { selectedRewriteCoordinator.copyCandidate() }

    public func replaceSelectedRewrite() {
        Task { @MainActor [weak self] in
            await self?.selectedRewriteCoordinator.replace()
        }
    }

    public func nativeWorkspaceSnapshot() -> [String: Any] {
        let permission = permissionService.snapshot()
        let binding = shortcuts.bindingSnapshot
        let audioDevices = permissionService.audioInputDevices()
        let selectedAudioDeviceID = audioInputPreferences.selectedDeviceID(availableDevices: audioDevices)
        return [
            "permissions": [
                "microphone": permission.microphone.bridgeValue,
                "accessibility": permission.accessibility.bridgeValue,
                "input_monitoring": permission.inputMonitoring.bridgeValue,
            ],
            "shortcuts": [
                "key": binding.identifier,
                "label": binding.label,
                "running": shortcuts.isRunning,
                "error": shortcutError as Any? ?? NSNull(),
            ],
            "audio_devices": audioDevices.map { ["id": $0.id, "name": $0.name] },
            "selected_audio_device_id": selectedAudioDeviceID as Any? ?? NSNull(),
            "appearance_mode": appearanceMode.rawValue,
            "flow_bar_edge": flowBarPositions.currentEdge.rawValue,
            "app_version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "app_build": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
        ]
    }

    public func requestMicrophonePermission() async {
        _ = await permissionService.requestMicrophone()
    }

    public func openSystemSettings(_ section: String) throws {
        switch section {
        case "microphone": permissionService.openMicrophoneSettings()
        case "accessibility": permissionService.openAccessibilitySettings()
        case "input_monitoring": permissionService.openInputMonitoringSettings()
        case "keyboard": permissionService.openKeyboardSettings()
        case "system_audio": permissionService.openSystemAudioSettings()
        default: throw NativeWorkspaceActionError.unsupportedSection
        }
    }

    public func updateShortcuts(key: String) throws {
        let binding = try DictationBinding(identifier: key)
        let shouldStart = !shortcuts.isRunning
        try shortcuts.updateBinding(binding, startIfStopped: shouldStart)
        shortcutError = nil
        if shouldStart, endpoint != nil { state = .resting }
        shortcutPreferences.save(binding)
    }

    /// Asks macOS for Input Monitoring (the prompt appears only once) and falls back to the
    /// System Settings pane when it is still not granted. Retry afterwards with `restartShortcuts`.
    public func requestInputMonitoring() {
        if !permissionService.requestInputMonitoring() {
            permissionService.openInputMonitoringSettings()
        }
        restartShortcuts()
    }

    /// Starts the dictation key listener again, for example after the user grants Input Monitoring.
    public func restartShortcuts() {
        guard !shortcuts.isRunning, endpoint != nil else { return }
        do {
            try shortcuts.start()
            shortcutError = nil
        } catch {
            shortcutError = error.localizedDescription
        }
    }

    /// Starts hands-free dictation from the Flow Bar microphone; this works without the key.
    public func startFromFlowBar() {
        guard dictationAvailable else { return }
        begin(mode: .toggle, preparationToken: nil)
    }

    public func updateAudioInputDevice(_ deviceID: String?) throws {
        if let deviceID,
           !permissionService.audioInputDevices().contains(where: { $0.id == deviceID }) {
            throw NativeWorkspaceActionError.unsupportedAudioDevice
        }
        audioInputPreferences.save(deviceID)
    }

    public func updateAppearance(_ mode: AppearanceMode) {
        appearancePreferences.save(mode)
        onAppearanceChange?(mode)
    }

    public func updateFlowBarEdge(_ edge: FlowBarEdge) {
        onFlowBarEdgeRequest?(edge)
    }

    /// Retry from a dictation error: start again, or open Parello when the backend is down.
    public func retryFromFlowBar() {
        if endpoint != nil {
            state = .resting
            startFromFlowBar()
        } else {
            openWorkspace()
        }
    }

    /// Watches for call apps using the microphone and offers to record. Never records by itself.
    public func startCallDetection() {
        callDetector.onChange = { [weak self] ids in
            self?.lastInputBundleIDs = ids
            self?.evaluateMeetingSuggestion()
        }
        callDetector.start()
    }

    private func evaluateMeetingSuggestion() {
        let action = meetingSuggestion.update(
            inputBundleIDs: lastInputBundleIDs, isRecording: meetingState.isRecordingOrStopping || meetingState == .starting,
            isDictating: activeSessionID != nil, enabled: meetingSuggestionEnabled && dictationAvailable, now: Date())
        applySuggestion(action)
    }

    private func applySuggestion(_ action: MeetingSuggestion.Action?) {
        switch action {
        case .suggest(let app):
            meetingSuggestionApp = app
            suggestionTimeout?.cancel()
            suggestionTimeout = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(MeetingSuggestion.visibleSeconds * 1_000_000_000))
                guard !Task.isCancelled else { return }
                self?.evaluateMeetingSuggestion()
            }
        case .hide:
            suggestionTimeout?.cancel()
            meetingSuggestionApp = nil
        case nil: break
        }
    }

    public func dismissMeetingSuggestion() {
        applySuggestion(meetingSuggestion.dismiss())
    }

    /// Record on the suggestion: a Flow Bar start of both sides, whatever "Record from" says.
    /// The participant reminder still applies.
    public func acceptMeetingSuggestion() {
        dismissMeetingSuggestion()
        startMeetingFromFlowBar(.startBoth)
    }

    /// Asks the workspace to start a meeting exactly as its own Record button does.
    public func startMeetingFromFlowBar(_ command: WorkspaceMeetingCommand = .start) {
        guard dictationAvailable else { return } // both need the speech model
        switch meetingState {
        case .idle, .failed: break
        default: return
        }
        meetingStartCommand = command
        guard endpoint != nil else {
            meetingState = .failed("Parello is still starting. Try again in a moment.", retryable: true)
            return
        }
        meetingState = .starting
        guard onMeetingCommand?(command) == true else {
            meetingState = .failed("Parello is not ready to record yet. Try again in a moment.", retryable: true)
            return
        }
        meetingStartTimeout?.cancel()
        meetingStartTimeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, let self, self.meetingState == .starting else { return }
            self.meetingState = .failed("Parello did not start the recording. Open Parello and try again.", retryable: false)
        }
    }

    public func retryMeetingFromFlowBar() {
        startMeetingFromFlowBar(meetingStartCommand)
    }

    /// Stops through the workspace's own Stop path, then opens Parello where the recording is refined.
    public func stopMeetingFromFlowBar() {
        guard case .recording = meetingState else { return }
        if onMeetingCommand?(.stop) == true { meetingState = .stopping }
        openWorkspace()
    }

    /// "Keep recording": the workspace resets its quiet clock and clears the warning.
    public func keepMeetingRecording() {
        guard meetingQuiet != nil else { return }
        _ = onMeetingCommand?(.keep)
        meetingQuiet = nil
    }

    public func openLiveMeeting() {
        openWorkspace()
        _ = onMeetingCommand?(.showLive)
    }

    public func dismissMeetingError() {
        if case .failed = meetingState { meetingState = .idle }
    }

    /// Applies the workspace's report of its meeting state (`meeting.state` bridge action).
    public func workspaceReportedMeeting(
        state: String, startedAtMilliseconds: Double?, message: String?,
        reminder: Bool? = nil, indicator: Bool? = nil, suggestion: Bool? = nil,
        quiet: MeetingQuietWarning? = nil, paused: Bool = false
    ) throws {
        guard let next = MeetingBarState.fromReport(
            state: state, startedAtMilliseconds: startedAtMilliseconds, message: message
        ) else { throw NativeWorkspaceActionError.invalidMeetingState }
        if let suggestion, suggestion != meetingSuggestionEnabled {
            meetingSuggestionEnabled = suggestion
            evaluateMeetingSuggestion()
        }
        // While the bar waits for a start it asked for, an idle report is the page's old state.
        if next == .idle, meetingState == .starting { return }
        if case .recording = next { meetingQuiet = quiet } else { meetingQuiet = nil }
        meetingPaused = next.showsPaused(paused)
        // A report without a start time must not restart a running timer.
        if case .recording = next, case .recording = meetingState, startedAtMilliseconds == nil { return }
        meetingStartTimeout?.cancel()
        let wasRecording: Bool
        if case .recording = meetingState { wasRecording = true } else { wasRecording = false }
        if let indicator { recordingIndicatorEnabled = indicator }
        meetingState = next
        evaluateMeetingSuggestion()
        if case .recording = next {
            if !wasRecording, reminder != false { showCaption(RecordingIndicator.reminderLabel) }
        } else {
            meetingCaptionTask?.cancel()
            meetingCaption = nil
        }
    }

    /// System audio did not start, so the recording has one side only.
    public func showMicrophoneOnlyCaption() {
        showCaption(RecordingIndicator.microphoneOnlyLabel)
    }

    /// A short, non-blocking caption; recording never waits for it.
    private func showCaption(_ text: String) {
        meetingCaption = text
        meetingCaptionTask?.cancel()
        meetingCaptionTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled else { return }
            self?.meetingCaption = nil
        }
    }

    public func armPractice(_ id: UUID, isEligible: @escaping () -> Bool) throws {
        guard isEligible() else { throw NativeWorkspaceActionError.practiceNotFocused }
        guard activeSessionID == nil else { throw NativeWorkspaceActionError.dictationInProgress }
        guard permissionService.snapshot().microphone == .granted else {
            throw NativeWorkspaceActionError.microphoneRequired
        }
        guard endpoint != nil else { throw NativeWorkspaceActionError.workspaceUnavailable }
        guard shortcuts.isRunning else { throw NativeWorkspaceActionError.shortcutUnavailable }
        shortcuts.setPracticeMode(true)
        practiceFocus = (id, isEligible)
    }

    public func disarmPractice(_ id: UUID? = nil) {
        guard let focus = practiceFocus, id == nil || focus.id == id else { return }
        practiceFocus = nil
        // Also clear a press that hasn't passed the hold threshold yet.
        shortcuts.setPracticeMode(false)
        if activePracticeSession { endPractice(cancel: true) }
    }

    public func cancelPendingPracticeShortcut() {
        if activeSessionID == nil { shortcuts.setPracticeMode(false) }
    }

    private func endPractice(cancel: Bool) {
        let resources = detachActiveSession()
        state = .resting
        Task {
            if cancel {
                await resources.capture?.cancel()
                await resources.transport?.cancel()
            } else {
                await resources.transport?.close()
            }
        }
    }

    private func publishPractice(_ event: WorkspacePracticeEvent, _ detail: [String: String] = [:]) {
        guard let focus = practiceFocus, focus.isEligible() else { return }
        onPracticeEvent?(focus.id, event, detail)
    }

    private func sessionCanContinue(_ id: UUID) -> Bool {
        guard activeSessionID == id else { return false }
        guard !activePracticeSession || practiceFocus?.isEligible() == true else {
            disarmPractice()
            return false
        }
        return true
    }

    public func stopFromFlowBar() {
        shortcuts.clearActiveShortcutSession()
        stopCapture()
    }

    public func cancelFromFlowBar() { cancelSession() }

    public func copyLast() {
        guard let lastText else { return }
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        guard pasteboard.setString(lastText, forType: .string), state.afterCopy != state else { return }
        state = state.afterCopy
    }

    public func pasteLast() {
        guard let lastText else { return }
        let target = TargetSnapshot.capture()
        Task { await insertExplicitly(lastText, into: target) }
    }

    public func requestMicrophoneOrOpenSettings() {
        Task {
            if permissionService.snapshot().microphone == .notDetermined {
                if await permissionService.requestMicrophone() {
                    state = .resting
                } else {
                    permissionService.openMicrophoneSettings()
                }
            } else {
                permissionService.openMicrophoneSettings()
            }
        }
    }

    public func openAccessibilitySettings() { permissionService.openAccessibilitySettings() }

    public func showFlowBar() {
        if state.phase == .hidden { state = .resting }
    }

    public func shutdown() async {
        disarmPractice()
        completionTask?.cancel()
        await selectedRewriteCoordinator.cancelAndWait()
        shortcuts.clearActiveShortcutSession()
        let resources = detachActiveSession()
        shortcuts.stop()
        await resources.capture?.cancel()
        await resources.transport?.cancel()
    }

    private func handleShortcut(_ action: ShortcutAction, token: UUID?) {
        if let focus = practiceFocus {
            guard focus.isEligible() else {
                disarmPractice(focus.id)
                return
            }
            switch action {
            case .startHold:
                guard activeSessionID == nil else {
                    shortcuts.clearActiveShortcutSession()
                    return
                }
                publishPractice(.preparing)
                begin(mode: .hold, preparationToken: token, isPractice: true)
            case .startToggle:
                // Practice always ends on release; double-tap never starts it.
                shortcuts.clearActiveShortcutSession()
            case .stop:
                if activePracticeSession { stopCapture() }
            case .cancel:
                if activePracticeSession { cancelSession() }
            }
            return
        }
        if isPracticePageActive?() == true {
            if action == .startHold || action == .startToggle { cancelPendingPracticeShortcut() }
            else if activeSessionID != nil {
                if action == .stop { stopCapture() }
                if action == .cancel { cancelSession() }
            }
            return
        }
        switch action {
        case .startHold, .startToggle:
            // A press while the last dictation is still being written is ignored. Without
            // clearing it, its release would cancel the dictation still in flight.
            guard dictationAvailable, activeSessionID == nil else {
                shortcuts.clearActiveShortcutSession()
                return
            }
            begin(mode: action == .startHold ? .hold : .toggle, preparationToken: token)
        case .stop: stopCapture()
        case .cancel: cancelSession()
        }
    }

    private func begin(mode: FlowBarListeningMode, preparationToken: UUID?, isPractice: Bool = false) {
        guard let endpoint, activeSessionID == nil else { return }
        selectedRewriteCoordinator.cancel()
        activePracticeSession = isPractice
        let sessionID = preparationToken ?? UUID()
        activeSessionID = sessionID
        captureFailureSessionID = nil
        reachedLimit = false
        activeMode = mode
        self.preparationToken = preparationToken
        activeTarget = isPractice ? nil : TargetSnapshot.capture()
        completionTask?.cancel()
        state = .loading

        do {
            let transport = try DictationSocketTransport(endpoint: endpoint, sessionID: sessionID)
            self.transport = transport
            Task { await connect(transport, sessionID: sessionID, isPractice: isPractice) }
        } catch {
            Task { await failSession(Self.plainMessage(error), sessionID: sessionID) }
        }
    }

    private func connect(_ transport: DictationSocketTransport, sessionID: UUID, isPractice: Bool) async {
        guard activeSessionID == sessionID else { return }
        do {
            try await transport.start(practice: isPractice)
            guard activeSessionID == sessionID else {
                await transport.cancel()
                return
            }
            receiveTask = Task { await receiveEvents(from: transport, sessionID: sessionID) }
        } catch {
            await failSession(Self.plainMessage(error), sessionID: sessionID)
        }
    }

    private func receiveEvents(from transport: DictationSocketTransport, sessionID: UUID) async {
        do {
            while !Task.isCancelled, activeSessionID == sessionID {
                let event = try await transport.receive()
                guard activeSessionID == sessionID else { return }
                await consume(event, sessionID: sessionID)
                if [.result, .cancelled, .error].contains(event.type) { return }
            }
        } catch is CancellationError {
            return
        } catch {
            await failSession(Self.plainMessage(error), sessionID: sessionID)
        }
    }

    private func consume(_ event: EventEnvelope, sessionID: UUID) async {
        guard sessionCanContinue(sessionID) else { return }
        if !activePracticeSession { state = FlowBarState.reduce(event, from: state) }
        switch event.type {
        case .loading, .partial, .transcribing, .cleaning:
            break
        case .ready:
            await startCapture(sessionID: sessionID)
        case .result:
            await finishResult(event, sessionID: sessionID)
        case .cancelled:
            if activePracticeSession {
                endPractice(cancel: true)
                publishPractice(.error, ["message": "Practice was cancelled. Hold your shortcut and try again."])
            } else {
                await closeSession(sessionID: sessionID, finalState: .resting)
            }
        case .error:
            let message = Self.eventMessage(event) ?? "That dictation did not work. Nothing was typed."
            await failSession(message, sessionID: sessionID)
        }
    }

    private func startCapture(sessionID: UUID) async {
        guard sessionCanContinue(sessionID), let transport else { return }
        let microphone = permissionService.snapshot().microphone
        guard microphone == .granted else {
            await failSession(
                microphone == .notDetermined
                    ? "Allow microphone access to start dictation."
                    : "Microphone access is off for this app.",
                sessionID: sessionID,
                microphonePermissionNeeded: true
            )
            return
        }
        if let preparationToken, !shortcuts.preparationDidComplete(for: preparationToken) {
            cancelSession()
            return
        }
        preparationToken = nil

        let capture = AudioCapture(
            permissionService: permissionService,
            backendIsReady: { true },
            audioFrameSink: { data in try await transport.sendAudio(data) },
            onMeter: { [weak self] level in self?.onAudioLevel?(level) },
            onError: { [weak self] error in
                self?.captureFailureSessionID = sessionID
                Task { @MainActor in await self?.captureFailed(error, sessionID: sessionID) }
            },
            onLimit: { [weak self] in self?.longestDictationReached(sessionID) }
        )
        audioCapture = capture
        do {
            let audioDevices = permissionService.audioInputDevices()
            let selectedDeviceID = audioInputPreferences.selectedDeviceID(availableDevices: audioDevices)
            try await capture.start(sessionID: sessionID, deviceID: selectedDeviceID)
            guard sessionCanContinue(sessionID) else {
                await capture.cancel()
                return
            }
            state = .listening(activeMode ?? .toggle)
            if activePracticeSession { publishPractice(.ready) }
        } catch {
            await failSession(error.localizedDescription, sessionID: sessionID,
                              microphonePermissionNeeded: (error as? AudioCaptureError)?.isMicrophonePermissionError ?? false)
        }
    }

    private func longestDictationReached(_ sessionID: UUID) {
        // Every refused piece of audio reports it until the microphone is off.
        guard activeSessionID == sessionID, !reachedLimit else { return }
        reachedLimit = true
        stopFromFlowBar()
    }

    private func stopCapture() {
        guard let sessionID = activeSessionID, sessionCanContinue(sessionID) else { return }
        if activePracticeSession { publishPractice(.stopping) }
        completionTask?.cancel()
        Task {
            guard sessionCanContinue(sessionID) else { return }
            state = .transcribing(recoverableTextAvailable: lastText != nil)
            await audioCapture?.stop()
            guard sessionCanContinue(sessionID),
                  captureFailureSessionID != sessionID,
                  let transport else { return }
            audioCapture = nil
            do {
                try await transport.stop()
            } catch {
                await failSession(Self.plainMessage(error), sessionID: sessionID)
            }
        }
    }

    private func cancelSession() {
        shortcuts.clearActiveShortcutSession()
        if activePracticeSession {
            endPractice(cancel: true)
            publishPractice(.error, ["message": "Practice was cancelled. Hold your shortcut and try again."])
            return
        }
        let resources = detachActiveSession()
        state = .resting
        Task {
            await resources.capture?.cancel()
            await resources.transport?.cancel()
        }
    }

    private func captureFailed(_ error: AudioCaptureError, sessionID: UUID) async {
        await failSession(
            error.localizedDescription,
            sessionID: sessionID,
            microphonePermissionNeeded: error.isMicrophonePermissionError
        )
    }

    private func finishResult(_ event: EventEnvelope, sessionID: UUID) async {
        guard let text = FlowBarResultText.extract(event.payload) else {
            await failSession("Parello could not turn this into text. Nothing was typed.", sessionID: sessionID)
            return
        }
        if activePracticeSession {
            endPractice(cancel: false)
            publishPractice(.result, ["text": text])
            return
        }
        lastText = text
        guard let target = activeTarget else {
            await failSession("Parello could not turn this into text. Nothing was typed.", sessionID: sessionID)
            return
        }
        state = .inserting()
        let outcome = await insertionService.deliver(sessionID: sessionID, text: text, target: target)
        guard activeSessionID == sessionID else { return }
        if let recordID = savedHistoryRecordID(from: event.payload), let transport {
            try? await transport.acknowledgePaste(recordID: recordID, sessionID: sessionID, outcome: outcome)
        }
        let cleanupWarning = FlowBarResultText.cleanupWarning(from: event.payload)
        let warning = FlowBarResultText.warning(from: event.payload, reachedLimit: reachedLimit)
        await closeSession(sessionID: sessionID, finalState: .resting)
        switch outcome.status {
        case .verified, .dispatched:
            state = .completed(verified: outcome.status == .verified, warning: warning)
            completionTask = Task { [weak self] in
                let duration: UInt64 = warning == nil ? 1_800_000_000 : 5_000_000_000
                try? await Task.sleep(nanoseconds: duration)
                guard let self, self.state.phase == .completed else { return }
                self.state = .resting
            }
        case .skipped, .failed:
            let needsAccessibility = permissionService.snapshot().accessibility != .granted
                && outcome.reason == .targetUncertain
            let insertionMessage = Self.insertionMessage(outcome.reason, needsAccessibility: needsAccessibility)
            let message = cleanupWarning.map { "\($0) \(insertionMessage)" } ?? insertionMessage
            state = .failed(
                message,
                recoverableTextAvailable: true,
                accessibilityPermissionNeeded: needsAccessibility
            )
        }
    }

    private func insertExplicitly(_ text: String, into target: TargetSnapshot) async {
        state = .inserting()
        let outcome = await insertionService.deliver(sessionID: UUID(), text: text, target: target)
        switch outcome.status {
        case .verified, .dispatched:
            state = .completed(verified: outcome.status == .verified)
        case .skipped, .failed:
            let needsAccessibility = permissionService.snapshot().accessibility != .granted
                && outcome.reason == .targetUncertain
            state = .failed(
                Self.insertionMessage(outcome.reason, needsAccessibility: needsAccessibility),
                recoverableTextAvailable: true,
                accessibilityPermissionNeeded: needsAccessibility
            )
        }
    }

    /// Our own errors say what happened; a socket or URL error means nothing to a person.
    nonisolated static func plainMessage(_ error: Error) -> String {
        if let ours = (error as? LocalizedError)?.errorDescription { return ours }
        NSLog("Parello: dictation failed: %@", String(describing: error))
        return "That dictation did not work. Try again."
    }

    private func failSession(
        _ message: String,
        sessionID: UUID,
        microphonePermissionNeeded: Bool = false
    ) async {
        guard activeSessionID == sessionID else { return }
        shortcuts.clearActiveShortcutSession()
        if activePracticeSession {
            endPractice(cancel: true)
            publishPractice(.error, ["message": message])
            return
        }
        let accessibilityNeeded = permissionService.snapshot().accessibility != .granted
            && activeTarget?.unsafeReason == .targetUncertain
        await closeSession(sessionID: sessionID, finalState: .failed(
            message,
            recoverableTextAvailable: lastText != nil,
            microphonePermissionNeeded: microphonePermissionNeeded,
            accessibilityPermissionNeeded: accessibilityNeeded
        ), cancel: true)
    }

    private func closeSession(sessionID: UUID, finalState: FlowBarState, cancel: Bool = false) async {
        guard activeSessionID == sessionID else { return }
        activeSessionID = nil
        captureFailureSessionID = nil
        activeTarget = nil
        activeMode = nil
        preparationToken = nil
        activePracticeSession = false
        receiveTask?.cancel()
        receiveTask = nil
        let capture = audioCapture
        audioCapture = nil
        if cancel { await capture?.cancel() }
        let transport = transport
        self.transport = nil
        if let transport {
            if cancel { await transport.cancel() } else { await transport.close() }
        }
        state = finalState
    }

    private func detachActiveSession() -> (capture: AudioCapture?, transport: DictationSocketTransport?) {
        receiveTask?.cancel()
        receiveTask = nil
        let capture = audioCapture
        let transport = self.transport
        audioCapture = nil
        self.transport = nil
        activeSessionID = nil
        captureFailureSessionID = nil
        activeTarget = nil
        activeMode = nil
        preparationToken = nil
        activePracticeSession = false
        return (capture, transport)
    }

    private static func eventMessage(_ event: EventEnvelope) -> String? {
        guard case .string(let message)? = event.payload["message"] else { return nil }
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Short enough for two lines in the Flow Bar; each says what happened and what to do.
    nonisolated static func insertionMessage(_ reason: PasteReasonCode, needsAccessibility: Bool = false) -> String {
        if needsAccessibility { return "Allow Accessibility so Parello can type for you. Your text is saved." }
        switch reason {
        case .nonEditableTarget: return "No text field was selected. Copy the text and paste it where you want it."
        case .targetChanged: return "You switched fields while Parello was typing. Copy the text instead."
        case .targetUncertain: return "Parello couldn’t find the text field. Copy the text instead."
        case .protectedField: return "Parello doesn’t type into password fields. Copy the text instead."
        default: return "Parello couldn’t paste the text. Copy it instead."
        }
    }
}

private extension AudioCaptureError {
    var isMicrophonePermissionError: Bool {
        if case .microphonePermissionRequired = self { return true }
        return false
    }
}

private extension PermissionStatus {
    var bridgeValue: String {
        switch self {
        case .granted: "granted"
        case .denied: "denied"
        case .notDetermined: "not_determined"
        case .restricted: "restricted"
        case .notRequired: "not_required"
        }
    }
}

public enum NativeWorkspaceActionError: Error, LocalizedError {
    case unsupportedSection
    case unsupportedAudioDevice
    case microphoneRequired
    case dictationInProgress
    case practiceNotFocused
    case shortcutUnavailable
    case workspaceUnavailable
    case invalidMeetingState

    public var errorDescription: String? {
        switch self {
        case .unsupportedSection: "That System Settings section is not supported."
        case .unsupportedAudioDevice: "That microphone is not currently available. Refresh the device list and try again."
        case .microphoneRequired: "Allow microphone access before you practice."
        case .dictationInProgress: "Finish or cancel the current dictation before starting practice."
        case .practiceNotFocused: "Return to Parello and focus the practice field."
        case .shortcutUnavailable: "Set up your dictation shortcut before trying it."
        case .workspaceUnavailable: "Parello is still starting. Wait a moment and try again."
        case .invalidMeetingState: "Parello received an unknown meeting state."
        }
    }
}
