import AppKit
import ParelloDesktopCore
import WebKit

@MainActor
final class WorkspaceWindow: NSWindowController, NSWindowDelegate {
    private let workspace: WorkspaceViewController

    init(controller: DictationController, onRetry: @escaping () -> Void) {
        let content = WorkspaceViewController(controller: controller, onRetry: onRetry)
        workspace = content
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 640),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        super.init(window: window)
        // Closing hides the window; the workspace page (and any meeting recording) keeps running.
        window.isReleasedWhenClosed = false
        window.title = "Parello"
        window.minSize = NSSize(width: 760, height: 520)
        window.center()
        window.contentViewController = content
        window.delegate = self
    }

    required init?(coder: NSCoder) {
        fatalError("WorkspaceWindow is created programmatically.")
    }

    func showStarting() {
        workspace.showStarting()
    }

    func showFailure(_ message: String) {
        workspace.showFailure(message)
    }

    func showWorkspace(_ endpoint: BackendEndpoint) {
        workspace.loadWorkspace(endpoint)
    }

    func dispatchMeetingCommand(_ command: WorkspaceMeetingCommand) -> Bool {
        workspace.dispatchMeetingCommand(command)
    }

    func openSettings() {
        workspace.openSettings()
    }

    func beforeQuit() async {
        await workspace.beforeQuit()
    }

    func windowDidResignKey(_ notification: Notification) {
        disarmPractice()
    }

    func disarmPractice() {
        workspace.disarmPractice()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        workspace.workspaceDidBecomeKey()
    }

    func windowWillClose(_ notification: Notification) {
        workspace.workspaceDidClose()
    }
}

@MainActor
private final class WorkspaceViewController: NSViewController {
    private let controller: DictationController
    private let onRetry: () -> Void
    private var webView: WKWebView?
    private var bridge: WorkspaceBridge?
    private var guidanceBanner: NSVisualEffectView?
    private var webViewTopConstraint: NSLayoutConstraint?

    init(controller: DictationController, onRetry: @escaping () -> Void) {
        self.controller = controller
        self.onRetry = onRetry
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("WorkspaceViewController is created programmatically.")
    }

    override func loadView() {
        view = NSView()
        view.identifier = NSUserInterfaceItemIdentifier("ParelloWorkspace")
    }

    func showStarting() {
        removeCurrentContent()
        let indicator = NSProgressIndicator()
        indicator.style = .spinning
        indicator.controlSize = .regular
        indicator.startAnimation(nil)
        indicator.setAccessibilityLabel("Starting the local Parello backend")
        let label = NSTextField(wrappingLabelWithString: "Starting your local workspace…")
        label.alignment = .center
        showCentered(NSStackView(views: [indicator, label]))
    }

    func showFailure(_ message: String) {
        removeCurrentContent()
        let title = NSTextField(labelWithString: "Parello could not start")
        title.font = .systemFont(ofSize: 16, weight: .semibold)
        let detail = NSTextField(wrappingLabelWithString: message)
        detail.alignment = .center
        detail.maximumNumberOfLines = 3
        let retry = NSButton(title: "Retry", target: self, action: #selector(retryStartup))
        retry.bezelStyle = .rounded
        retry.setAccessibilityLabel("Retry local backend startup")
        let stack = NSStackView(views: [title, detail, retry])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 12
        showCentered(stack)
    }

    func loadWorkspace(_ endpoint: BackendEndpoint) {
        removeCurrentContent()
        guard let cookie = DesktopWorkspaceCookie.make(for: endpoint) else {
            showFailure("Parello could not prepare its private workspace session.")
            return
        }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        // The workspace runs meeting recordings (live socket, timers) and answers Flow Bar commands
        // while its window is closed or minimized, so WebKit must not throttle or suspend it.
        configuration.preferences.inactiveSchedulingPolicy = .none
        let appearanceMode = controller.appearanceMode.rawValue
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.__PARELLO_APPEARANCE_MODE__ = '\(appearanceMode)';",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let bridge = WorkspaceBridge(endpoint: endpoint, controller: controller)
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "parello")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        bridge.attach(to: webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = bridge
        webView.uiDelegate = bridge
        webView.setAccessibilityLabel("Parello workspace")
        self.webView = webView
        self.bridge = bridge

        let banner = makeDictationGuidanceBanner()
        let webViewTop = webView.topAnchor.constraint(equalTo: banner.bottomAnchor)
        guidanceBanner = banner
        webViewTopConstraint = webViewTop
        view.addSubview(banner)
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            banner.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            banner.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            banner.topAnchor.constraint(equalTo: view.topAnchor),
            banner.heightAnchor.constraint(equalToConstant: 48),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webViewTop,
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        // Dismissed once, stays dismissed across launches.
        if UserDefaults.standard.bool(forKey: Self.guidanceDismissedKey) { dismissDictationGuidance() }

        configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { [weak self, weak webView] in
            DispatchQueue.main.async {
                guard let self, let webView, self.webView === webView else { return }
                webView.load(URLRequest(url: endpoint.baseURL))
            }
        }
    }

    func dispatchMeetingCommand(_ command: WorkspaceMeetingCommand) -> Bool {
        bridge?.dispatchMeetingCommand(command) ?? false
    }

    func openSettings() {
        bridge?.openSettings()
    }

    func beforeQuit() async {
        await bridge?.beforeQuit()
    }

    @objc private func retryStartup() {
        onRetry()
    }

    private static let guidanceDismissedKey = "dictationGuidanceDismissed"

    @objc private func dismissDictationGuidance() {
        UserDefaults.standard.set(true, forKey: Self.guidanceDismissedKey)
        guidanceBanner?.removeFromSuperview()
        guidanceBanner = nil
        webViewTopConstraint?.isActive = false
        if let webView {
            webViewTopConstraint = webView.topAnchor.constraint(equalTo: view.topAnchor)
            webViewTopConstraint?.isActive = true
        }
    }

    private func makeDictationGuidanceBanner() -> NSVisualEffectView {
        let banner = NSVisualEffectView()
        banner.material = .sidebar
        banner.blendingMode = .withinWindow
        banner.state = .active
        banner.translatesAutoresizingMaskIntoConstraints = false

        let message = NSTextField(wrappingLabelWithString: PermissionService.otherDictationAppsGuidance)
        message.font = .systemFont(ofSize: 12)
        message.textColor = .secondaryLabelColor
        message.maximumNumberOfLines = 2
        message.setAccessibilityLabel("Dictation privacy guidance")
        message.translatesAutoresizingMaskIntoConstraints = false

        let dismiss = NSButton(title: "Dismiss", target: self, action: #selector(dismissDictationGuidance))
        dismiss.bezelStyle = .roundRect
        dismiss.controlSize = .small
        dismiss.setAccessibilityLabel("Dismiss dictation privacy guidance")
        dismiss.translatesAutoresizingMaskIntoConstraints = false
        // The wrapping label hugs weakly, so without this the button absorbs a wide window's slack.
        dismiss.setContentHuggingPriority(.required, for: .horizontal)
        dismiss.setContentCompressionResistancePriority(.required, for: .horizontal)

        banner.addSubview(message)
        banner.addSubview(dismiss)
        NSLayoutConstraint.activate([
            message.leadingAnchor.constraint(equalTo: banner.leadingAnchor, constant: 16),
            message.trailingAnchor.constraint(equalTo: dismiss.leadingAnchor, constant: -12),
            message.centerYAnchor.constraint(equalTo: banner.centerYAnchor),
            dismiss.trailingAnchor.constraint(equalTo: banner.trailingAnchor, constant: -12),
            dismiss.centerYAnchor.constraint(equalTo: banner.centerYAnchor),
        ])
        return banner
    }

    private func removeCurrentContent() {
        bridge?.leavePracticePage()
        webView?.stopLoading()
        webView?.navigationDelegate = nil
        webView?.uiDelegate = nil
        webView = nil
        bridge = nil
        guidanceBanner = nil
        webViewTopConstraint = nil
        view.subviews.forEach { $0.removeFromSuperview() }
    }

    func disarmPractice() {
        bridge?.disarmPractice()
    }

    func workspaceDidClose() {
        bridge?.workspaceDidClose()
    }

    func workspaceDidBecomeKey() {
        bridge?.workspaceDidBecomeKey()
    }

    private func showCentered(_ stack: NSStackView) {
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -48),
        ])
    }
}
