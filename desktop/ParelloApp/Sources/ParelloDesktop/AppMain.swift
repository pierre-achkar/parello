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
        application.mainMenu = delegate.makeMainMenu()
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
            self?.dictationController.backendDidFail("Parello stopped unexpectedly. Open Parello to start it again.")
            self?.workspaceWindow?.showFailure("Everything recorded until then is saved. Choose Retry to start Parello again.",
                                               title: "Parello stopped unexpectedly")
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
            await QuitSequence.run(
                flush: { [workspaceWindow] in await workspaceWindow?.beforeQuit() },
                stop: { await backend.stop() }
            )
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    /// Without a main menu macOS has no Cmd+Q and no Cmd+C, V, X, A or Z in text fields.
    func makeMainMenu() -> NSMenu {
        let settings = NSMenuItem(title: "Settings…", action: #selector(openSettings), keyEquivalent: ",")
        settings.target = self
        let menus: [(String, [NSMenuItem])] = [
            ("Parello", [
                NSMenuItem(title: "About Parello", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""),
                .separator(),
                settings,
                .separator(),
                NSMenuItem(title: "Hide Parello", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"),
                NSMenuItem(title: "Quit Parello", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"),
            ]),
            ("Edit", [
                NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"),
                NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z"),
                .separator(),
                NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"),
                NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"),
                NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"),
                NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"),
            ]),
            ("Window", [
                NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"),
                NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"),
            ]),
        ]
        let bar = NSMenu()
        for (title, items) in menus {
            let menu = NSMenu(title: title)
            menu.items = items
            bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
        }
        return bar
    }

    @objc private func openSettings() {
        showWorkspaceWindow()
        workspaceWindow?.openSettings()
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
                let free = (try? stateRoot.resourceValues(forKeys: [.volumeAvailableCapacityKey]))?
                    .volumeAvailableCapacity
                let message = BackendProcessError.startFailure(error, freeBytes: free).localizedDescription
                dictationController.backendDidFail(message)
                workspaceWindow?.showFailure(message)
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
