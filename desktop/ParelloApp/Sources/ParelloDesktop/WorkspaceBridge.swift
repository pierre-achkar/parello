import AppKit
import ParelloDesktopCore
import UniformTypeIdentifiers
import WebKit

@MainActor
final class WorkspaceBridge: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply {
    private let policy: WorkspaceOriginPolicy
    private let endpoint: BackendEndpoint
    private let controller: DictationController
    private weak var webView: WKWebView?
    private var meetingCapture: MeetingAudioCapture?
    private var lastMeetingMeterAt: [String: TimeInterval] = [:]
    private var captureActivity: NSObjectProtocol?
    private var practiceArmID: UUID?
    private var practicePage = false
    private var workspaceClosed = false

    init(endpoint: BackendEndpoint, controller: DictationController) {
        policy = WorkspaceOriginPolicy(port: endpoint.port)
        self.endpoint = endpoint
        self.controller = controller
        super.init()
        controller.isPracticePageActive = { [weak self] in
            // Switching apps cancels capture, but must not make the same shortcut
            // start normal dictation while the practice screen is still open.
            guard let self else { return false }
            return self.practicePage && !self.workspaceClosed
        }
        controller.onPracticeEvent = { [weak self] id, event, detail in
            guard let self, self.practiceArmID == id else { return }
            var payload = detail
            payload["armId"] = id.uuidString.lowercased()
            self.dispatchPracticeEvent(event, detail: payload)
        }
    }

    func attach(to webView: WKWebView) {
        self.webView = webView
    }

    /// Also closes the Flow Bar the tour opened: the same moments end both.
    func disarmPractice() {
        _ = controller.onFlowBarTour?(false)
        guard let id = practiceArmID else {
            if practicePage { controller.cancelPendingPracticeShortcut() }
            return
        }
        practiceArmID = nil
        controller.disarmPractice(id)
    }

    func leavePracticePage() {
        disarmPractice()
        practicePage = false
    }

    func workspaceDidClose() {
        disarmPractice()
        workspaceClosed = true
    }

    func workspaceDidBecomeKey() {
        workspaceClosed = false
    }

    private var canPractice: Bool {
        guard let webView, !webView.isLoading,
              let window = webView.window, window.isKeyWindow, NSApp.isActive,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier,
              window.attachedSheet == nil, let responder = window.firstResponder as? NSView else { return false }
        return responder === webView || responder.isDescendant(of: webView)
    }

    /// True when the workspace page is loaded and can receive a command from the Flow Bar.
    var canReceiveCommands: Bool {
        guard let webView else { return false }
        return webView.url != nil && !webView.isLoading
    }

    func dispatchMeetingCommand(_ command: WorkspaceMeetingCommand) -> Bool {
        guard canReceiveCommands, let webView else { return false }
        webView.evaluateJavaScript(WorkspaceEventScript.meetingCommandDispatch(command))
        return true
    }

    func openSettings() {
        guard canReceiveCommands else { return }
        webView?.evaluateJavaScript(WorkspaceEventScript.openSettings)
    }

    /// Returns when the page has sent its waiting deletes, or at once if it cannot.
    func beforeQuit() async {
        _ = try? await webView?.callAsyncJavaScript(WorkspaceEventScript.beforeQuit, contentWorld: .page)
    }

    /// Keeps the app out of App Nap and idle sleep while meeting audio is being captured, so frames
    /// keep flowing to the workspace with the window closed or minimized.
    private func setCaptureActivity(_ active: Bool) {
        if active, captureActivity == nil {
            captureActivity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .idleSystemSleepDisabled],
                reason: "Parello is recording a meeting"
            )
        } else if !active, let activity = captureActivity {
            ProcessInfo.processInfo.endActivity(activity)
            captureActivity = nil
        }
    }

    deinit {
        if let captureActivity { ProcessInfo.processInfo.endActivity(captureActivity) }
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.name == "parello",
              policy.allowsBridge(
                isMainFrame: message.frameInfo.isMainFrame,
                scheme: origin.protocol,
                host: origin.host,
                port: origin.port
              ),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String,
              policy.allowsBridgeAction(type) else {
            replyHandler(["ok": false, "error": "This Parello action is not allowed."], nil)
            return
        }

        do {
            switch type {
            case "snapshot":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "permissions.request":
                guard Set(body.keys) == ["type", "permission"],
                      let permission = body["permission"] as? String,
                      ["microphone", "input_monitoring"].contains(permission) else {
                    throw BridgeError.invalidRequest
                }
                Task { @MainActor [weak self] in
                    guard let self else { replyHandler(["ok": false, "error": "Parello is no longer available."], nil); return }
                    if permission == "microphone" {
                        await self.controller.requestMicrophonePermission()
                    } else {
                        self.controller.requestInputMonitoring()
                    }
                    replyHandler(["ok": true, "value": self.controller.nativeWorkspaceSnapshot()], nil)
                }
            case "settings.open":
                guard Set(body.keys) == ["type", "section"], let section = body["section"] as? String else {
                    throw BridgeError.invalidRequest
                }
                try controller.openSystemSettings(section)
                replyHandler(["ok": true, "value": ["opened": true]], nil)
            case "shortcuts.update":
                guard Set(body.keys) == ["type", "key"],
                      let key = body["key"] as? String, key.count <= 80 else {
                    throw BridgeError.invalidRequest
                }
                try controller.updateShortcuts(key: key)
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "shortcuts.retry":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                controller.restartShortcuts()
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "audio-device.update":
                guard Set(body.keys) == ["type", "deviceID"], let rawDeviceID = body["deviceID"] else {
                    throw BridgeError.invalidRequest
                }
                let deviceID: String?
                if rawDeviceID is NSNull {
                    deviceID = nil
                } else if let value = rawDeviceID as? String, !value.isEmpty, value.count <= 512 {
                    deviceID = value
                } else {
                    throw BridgeError.invalidRequest
                }
                try controller.updateAudioInputDevice(deviceID)
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "appearance.update":
                guard Set(body.keys) == ["type", "mode"],
                      let rawMode = body["mode"] as? String,
                      let mode = AppearanceMode(rawValue: rawMode) else {
                    throw BridgeError.invalidRequest
                }
                controller.updateAppearance(mode)
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "output-folder.choose":
                guard Set(body.keys) == ["type"], let window = message.webView?.window else {
                    throw BridgeError.invalidRequest
                }
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.canCreateDirectories = true
                panel.allowsMultipleSelection = false
                panel.prompt = "Choose"
                panel.beginSheetModal(for: window) { response in
                    let path = response == .OK ? panel.url?.path : nil
                    replyHandler(["ok": true, "value": ["path": path as Any? ?? NSNull()]], nil)
                }
            case "file.reveal", "folder.reveal":
                let name = body["name"] as? String
                let revealFolder = type == "folder.reveal"
                // "folder.reveal" without a job shows the output folder from Settings.
                let jobID = body["jobID"] as? String
                let showsOutputFolder = revealFolder && Set(body.keys) == ["type"]
                guard showsOutputFolder || jobID.map({ jobID in
                    revealFolder
                        ? Set(body.keys) == ["type", "jobID"] && policy.allowsFolderRevealRequest(jobID: jobID)
                        : Set(body.keys) == ["type", "jobID", "name"]
                            && name.map({ policy.allowsFileRevealRequest(jobID: jobID, fileName: $0) }) == true
                }) == true else {
                    throw BridgeError.invalidRequest
                }
                Task { @MainActor [weak self] in
                    guard let self else {
                        replyHandler(["ok": false, "error": "Parello is no longer available."], nil)
                        return
                    }
                    do {
                        let fileURL = try await self.outputFileURL(jobID: jobID, name: name)
                        // Shown, never opened: opening a folder named like an app would launch it.
                        NSWorkspace.shared.activateFileViewerSelecting([fileURL])
                        replyHandler(["ok": true, "value": ["revealed": true]], nil)
                    } catch {
                        replyHandler(["ok": false, "error": error.localizedDescription], nil)
                    }
                }
            case "practice.scope":
                guard Set(body.keys) == ["type", "active"], let active = body["active"] as? Bool else {
                    throw BridgeError.invalidRequest
                }
                if active { practicePage = true } else { leavePracticePage() }
                replyHandler(["ok": true, "value": [:] as [String: Bool]], nil)
            case "practice.arm", "practice.disarm":
                guard Set(body.keys) == ["type", "armId"],
                      let rawID = body["armId"] as? String, let id = UUID(uuidString: rawID) else {
                    throw BridgeError.invalidRequest
                }
                if type == "practice.arm" {
                    try controller.armPractice(id) { [weak self] in self?.practicePage == true && self?.canPractice == true }
                    practiceArmID = id
                } else if practiceArmID == id {
                    disarmPractice()
                }
                replyHandler(["ok": true, "value": [:] as [String: Bool]], nil)
            case "call.check":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                replyHandler(["ok": true, "value": ["active": controller.callIsRunning]], nil)
            case "meeting.capture.start":
                guard Set(body.keys) == ["type", "sources", "deviceID"],
                      let sources = body["sources"] as? [String], !sources.isEmpty else {
                    throw BridgeError.invalidRequest
                }
                let deviceID: String?
                if body["deviceID"] is NSNull {
                    deviceID = nil
                } else if let value = body["deviceID"] as? String, !value.isEmpty, value.count <= 512 {
                    deviceID = value
                } else {
                    throw BridgeError.invalidRequest
                }
                Task { @MainActor [weak self] in
                    guard let self else {
                        replyHandler(["ok": false, "error": "Parello is no longer available."], nil)
                        return
                    }
                    guard self.meetingCapture == nil else {
                        replyHandler(["ok": false, "error": BridgeError.meetingCaptureAlreadyRunning.localizedDescription], nil)
                        return
                    }
                    let capture = MeetingAudioCapture(
                        onFrame: { [weak self] frame in try await self?.dispatchMeetingFrame(frame) },
                        onMeter: { [weak self] source, level in
                            Task { @MainActor in
                                await self?.dispatchMeetingMeter(source: source, level: level)
                            }
                        },
                        onFailure: { [weak self] source, message, timestamp in
                            try? await self?.dispatchMeetingEvent(
                                ["type": "source_error", "source_id": source, "message": message,
                                 "timestamp_s": timestamp],
                                waitForJavaScript: true
                            )
                        }
                    )
                    self.meetingCapture = capture
                    self.setCaptureActivity(true)
                    do {
                        let running = try await capture.start(sources: sources, deviceID: deviceID)
                        if running.count < sources.count { self.controller.showMicrophoneOnlyCaption() }
                        replyHandler(["ok": true, "value": ["started": true, "sources": running] as [String: Any]], nil)
                    } catch {
                        self.meetingCapture = nil
                        self.setCaptureActivity(false)
                        await capture.cancel()
                        replyHandler(["ok": false, "error": error.localizedDescription], nil)
                    }
                }
            case "meeting.capture.stop":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                Task { @MainActor [weak self] in
                    guard let self else {
                        replyHandler(["ok": false, "error": "Parello is no longer available."], nil)
                        return
                    }
                    let capture = self.meetingCapture
                    await capture?.stop()
                    self.meetingCapture = nil
                    self.setCaptureActivity(false)
                    replyHandler(["ok": true, "value": ["stopped": true]], nil)
                }
            case "meeting.capture.cancel":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                Task { @MainActor [weak self] in
                    guard let self else {
                        replyHandler(["ok": false, "error": "Parello is no longer available."], nil)
                        return
                    }
                    let capture = self.meetingCapture
                    await capture?.cancel()
                    self.meetingCapture = nil
                    self.setCaptureActivity(false)
                    replyHandler(["ok": true, "value": ["cancelled": true]], nil)
                }
            case "meeting.state":
                guard MeetingBarState.isValidReport(body), let state = body["state"] as? String else {
                    throw BridgeError.invalidRequest
                }
                try controller.workspaceReportedMeeting(
                    state: state,
                    startedAtMilliseconds: (body["startedAt"] as? NSNumber)?.doubleValue,
                    message: body["message"] as? String,
                    reminder: body["reminder"] as? Bool,
                    indicator: body["indicator"] as? Bool,
                    suggestion: body["suggestion"] as? Bool,
                    quiet: (body["quiet"] as? [String: Any]).map {
                        MeetingQuietWarning(stopsAtMilliseconds: ($0["stopsAt"] as? NSNumber)?.doubleValue)
                    },
                    paused: body["paused"] as? Bool ?? false
                )
                replyHandler(["ok": true, "value": ["accepted": true]], nil)
            case "update.check":
                guard Set(body.keys) == ["type"] else { throw BridgeError.invalidRequest }
                AppUpdater.shared.check()
                replyHandler(["ok": true, "value": ["status": AppUpdater.shared.isConfigured ? "started" : "unconfigured"]], nil)
            case "update.auto":
                // With "enabled" it sets the daily check; without, it only reports it.
                guard Set(body.keys).isSubset(of: ["type", "enabled"]) else { throw BridgeError.invalidRequest }
                if body.keys.contains("enabled") {
                    guard let enabled = body["enabled"] as? Bool else { throw BridgeError.invalidRequest }
                    AppUpdater.shared.checksAutomatically = enabled
                }
                replyHandler(["ok": true, "value": ["configured": AppUpdater.shared.isConfigured,
                                                    "enabled": AppUpdater.shared.checksAutomatically]], nil)
            case "notify.ready":
                guard Set(body.keys) == ["type", "what"],
                      let what = body["what"] as? String,
                      let text = ReadyNotice.body(for: what) else {
                    throw BridgeError.invalidRequest
                }
                ReadyNotifier.shared.post(text)
                replyHandler(["ok": true], nil)
            case "flowbar.position.update":
                guard Set(body.keys) == ["type", "edge"],
                      let rawEdge = body["edge"] as? String,
                      let edge = FlowBarEdge(rawValue: rawEdge) else {
                    throw BridgeError.invalidRequest
                }
                controller.updateFlowBarEdge(edge)
                replyHandler(["ok": true, "value": controller.nativeWorkspaceSnapshot()], nil)
            case "dictation.available":
                guard Set(body.keys) == ["type", "active"], let active = body["active"] as? Bool else {
                    throw BridgeError.invalidRequest
                }
                controller.dictationAvailable = active
                replyHandler(["ok": true], nil)
            case "flowbar.show":
                guard Set(body.keys) == ["type", "active"], let active = body["active"] as? Bool else {
                    throw BridgeError.invalidRequest
                }
                var value: Any = NSNull()
                if let bar = controller.onFlowBarTour?(active), let webView, let window = webView.window,
                   let frame = FlowBarGeometry.pageFrame(
                    of: bar, page: window.convertToScreen(webView.convert(webView.bounds, to: nil))) {
                    value = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
                }
                replyHandler(["ok": true, "value": value], nil)
            default:
                throw BridgeError.invalidRequest
            }
        } catch {
            replyHandler(["ok": false, "error": error.localizedDescription], nil)
        }
    }

    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let origin = frame.securityOrigin
        guard policy.allowsBridge(isMainFrame: frame.isMainFrame, scheme: origin.protocol,
                                  host: origin.host, port: origin.port),
              let window = webView.window else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = [.audio, .movie]
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    // WKWebView answers window.alert/confirm/prompt with nothing unless the UI delegate
    // shows them: confirm() returned false and prompt() null, so confirmed actions
    // silently did nothing in the app. Shown as sheets, bridge frames only.
    private func dialogWindow(_ webView: WKWebView, _ frame: WKFrameInfo) -> NSWindow? {
        let origin = frame.securityOrigin
        guard policy.allowsBridge(isMainFrame: frame.isMainFrame, scheme: origin.protocol,
                                  host: origin.host, port: origin.port) else { return nil }
        return webView.window
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        guard let window = dialogWindow(webView, frame) else { completionHandler(); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        guard let window = dialogWindow(webView, frame) else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard let window = dialogWindow(webView, frame) else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) {
            completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.targetFrame?.isMainFrame != false { leavePracticePage() }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        if policy.isInternal(url) {
            if policy.isDownload(url) {
                decisionHandler(.download)
                return
            }
            if navigationAction.targetFrame == nil {
                webView.load(URLRequest(url: url))
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
            return
        }

        let isTopLevel = navigationAction.targetFrame?.isMainFrame ?? true
        if let externalURL = policy.externalURL(url, isMainFrame: isTopLevel) {
            NSWorkspace.shared.open(externalURL)
        }
        decisionHandler(.cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        leavePracticePage()
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload,
                  decideDestinationUsing response: URLResponse,
                  suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        guard let window = webView?.window else {
            completionHandler(nil)
            return
        }

        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.url : nil)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let window = webView?.window else { return }
        let alert = NSAlert()
        alert.messageText = "Download couldn’t be completed"
        alert.informativeText = error.localizedDescription
        alert.alertStyle = .warning
        alert.beginSheetModal(for: window) { _ in }
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = navigationResponse.response.url else {
            decisionHandler(.cancel)
            return
        }
        if policy.isInternal(url) {
            decisionHandler(.allow)
            return
        }
        if navigationResponse.isForMainFrame,
           let externalURL = policy.externalURL(url, isMainFrame: true) {
            NSWorkspace.shared.open(externalURL)
        }
        decisionHandler(.cancel)
    }

    private func dispatchPracticeEvent(_ event: WorkspacePracticeEvent, detail: [String: String]) {
        guard let script = WorkspaceEventScript.practiceDispatch(event, detail: detail) else { return }
        webView?.evaluateJavaScript(script)
    }

    private func dispatchMeetingFrame(_ frame: MeetingAudioFrame) async throws {
        try await dispatchMeetingEvent([
            "type": "frame",
            "source_id": frame.sourceID,
            "sequence": frame.sequence,
            "timestamp_s": frame.timestampSeconds,
            "sample_rate": frame.sampleRate,
            "pcm_base64": frame.pcmFloat32.base64EncodedString(),
            "level": frame.level,
        ], waitForJavaScript: true)
    }

    private func dispatchMeetingMeter(source: String, level: Float) async {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - (lastMeetingMeterAt[source] ?? 0) >= 0.1 else { return }
        lastMeetingMeterAt[source] = now
        try? await dispatchMeetingEvent(["type": "meter", "source_id": source, "level": level])
    }

    private func dispatchMeetingEvent(_ detail: [String: Any], waitForJavaScript: Bool = false) async throws {
        guard let script = WorkspaceEventScript.meetingDispatch(detail: detail), let webView else {
            throw BridgeError.meetingCaptureUnavailable
        }
        if waitForJavaScript {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                webView.evaluateJavaScript(script) { _, error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                }
            }
        } else {
            Task { @MainActor in _ = try? await webView.evaluateJavaScript(script) }
        }
    }

    private func outputFileURL(jobID: String?, name: String?) async throws -> URL {
        let unavailable = jobID == nil ? BridgeError.outputFolderUnavailable : .fileUnavailable
        var components = URLComponents(url: endpoint.baseURL, resolvingAgainstBaseURL: false)
        components?.path = jobID.map { "/api/jobs/\($0)/\(name == nil ? "folder-location" : "file-location")" }
            ?? "/api/settings/output-folder-location"
        components?.queryItems = name.map { [URLQueryItem(name: "name", value: $0)] }
        guard let url = components?.url else { throw unavailable }
        let request = try endpoint.authorizedRequest(to: url)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            throw unavailable
        }
        let location = try JSONDecoder().decode(FileLocation.self, from: data)
        let fileURL = URL(fileURLWithPath: location.path)
        var isDirectory: ObjCBool = false
        guard fileURL.isFileURL, FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory),
              isDirectory.boolValue == (name == nil) else {
            throw unavailable
        }
        return fileURL
    }

    private struct FileLocation: Decodable {
        let path: String
    }
}

private enum BridgeError: LocalizedError {
    case invalidRequest
    case fileUnavailable
    case outputFolderUnavailable
    case meetingCaptureUnavailable
    case meetingCaptureAlreadyRunning

    var errorDescription: String? {
        switch self {
        case .invalidRequest: "Parello received an invalid native workspace action."
        case .fileUnavailable: "Parello could not find the transcript file."
        case .outputFolderUnavailable: "Parello could not reach the output folder."
        case .meetingCaptureUnavailable: "The audio did not reach Parello."
        case .meetingCaptureAlreadyRunning: "A recording is already running."
        }
    }
}
