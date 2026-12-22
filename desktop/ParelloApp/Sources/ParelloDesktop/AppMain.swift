import AppKit
import ParelloDesktopCore

@main
enum ParelloDesktopApp {
    @MainActor
    static func main() {
        let application = NSApplication.shared
        let delegate = DesktopApplicationDelegate()
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        application.run()
    }
}

@MainActor
private final class DesktopApplicationDelegate: NSObject, NSApplicationDelegate {
    private let stateRoot = DesktopPaths.stateRoot()
    private let backend = BackendProcess()
    private let dictationController = DictationController()
    private var instanceLock: DesktopInstanceLock?
    private var workspaceWindow: WorkspaceWindow?
    private var meetingStatusItem: MeetingStatusItem?
    private var flowBarPanel: FlowBarPanel?
    private var startupTask: Task<Void, Never>?
    private var isStarting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        completeLaunch()
    }

    private func completeLaunch() {
        guard let lock = DesktopInstanceLock(stateRoot: DesktopPaths.instanceLockRoot()) else {
            activateExistingInstance()
            NSApp.terminate(nil)
            return
        }
        instanceLock = lock
        _ = AppUpdater.shared  // starts the daily check if the user switched it on
        applyAppearance(dictationController.appearanceMode)
        dictationController.onAppearanceChange = { [weak self] mode in
            self?.applyAppearance(mode)
        }
        let flowBar = FlowBarPanel(controller: dictationController)
        flowBarPanel = flowBar
        dictationController.onStateChange = { [weak flowBar] state in flowBar?.render(state) }
        let statusItem = MeetingStatusItem { [weak self] in self?.dictationController.openLiveMeeting() }
        meetingStatusItem = statusItem
        dictationController.onMeetingStateChange = { [weak self, weak flowBar] state in
            flowBar?.renderMeeting(state)
            statusItem.update(meeting: state, enabled: self?.dictationController.recordingIndicatorEnabled ?? true,
                              paused: self?.dictationController.meetingPaused ?? false)
        }
        dictationController.onMeetingCommand = { [weak self] command in
            self?.workspaceWindow?.dispatchMeetingCommand(command) ?? false
        }
        dictationController.onSelectedRewriteStateChange = { [weak flowBar] state in
            flowBar?.renderSelectedRewrite(state)
        }
        dictationController.onAudioLevel = { [weak flowBar] level in flowBar?.updateAudioLevel(level) }
        dictationController.onOpenWorkspace = { [weak self] in self?.showWorkspaceWindow() }
        dictationController.startCallDetection()
        backend.onUnexpectedTermination = { [weak self] in
            self?.dictationController.backendDidFail("The local backend stopped unexpectedly.")
            self?.workspaceWindow?.showFailure("The local backend stopped unexpectedly.")
        }

        let window = workspaceWindow ?? WorkspaceWindow(controller: dictationController) { [weak self] in
            self?.startBackend()
        }
        workspaceWindow = window
        window.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        startBackend()
    }

    /// Coming back from System Settings: start the dictation key if permission was just granted.
    func applicationDidBecomeActive(_ notification: Notification) {
        dictationController.restartShortcuts()
    }

    func applicationWillResignActive(_ notification: Notification) {
        workspaceWindow?.disarmPractice()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWorkspaceWindow()
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        startupTask?.cancel()
        Task { @MainActor in
            await dictationController.shutdown()
            await backend.stop()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    private func startBackend() {
        guard !isStarting else { return }
        isStarting = true
        workspaceWindow?.showStarting()
        startupTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                guard let pythonURL = await Task.detached(priority: .userInitiated, operation: {
                    PythonExecutableLocator.find()
                }).value else {
                    throw BackendProcessError.invalidPythonExecutable
                }
                let endpoint = try await backend.start(pythonURL: pythonURL, stateRoot: stateRoot)
                dictationController.backendDidStart(endpoint)
                workspaceWindow?.showWorkspace(endpoint)
            } catch is CancellationError {
                // The app is quitting; the termination path owns process cleanup.
            } catch {
                dictationController.backendDidFail(error.localizedDescription)
                workspaceWindow?.showFailure(error.localizedDescription)
            }
            isStarting = false
        }
    }

    private func showWorkspaceWindow() {
        workspaceWindow?.showWindow(nil)
        dictationController.showFlowBar()
        NSApp.activate(ignoringOtherApps: true)
    }

    private func applyAppearance(_ mode: AppearanceMode) {
        switch mode {
        case .system: NSApp.appearance = nil
        case .light: NSApp.appearance = NSAppearance(named: .aqua)
        case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }

    private func activateExistingInstance() {
        let bundleID = Bundle.main.bundleIdentifier ?? "app.parello.desktop"
        let existing = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            .first { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
        existing?.activate(options: [.activateAllWindows])
    }
}
