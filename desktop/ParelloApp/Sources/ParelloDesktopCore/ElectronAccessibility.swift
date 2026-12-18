import AppKit
import ApplicationServices
import Foundation

/// Electron apps build their accessibility tree only after an assistive app sets
/// `AXManualAccessibility` on them, and the tree takes ~1 s to appear. So this is
/// set when an Electron app comes to the front, well before dictation reads the focus.
@MainActor
public final class ElectronAccessibility {
    private let isTrusted: () -> Bool
    private let setManualAccessibility: (pid_t) -> AXError
    // ponytail: never pruned; pid reuse after an Electron app quits can skip one relaunch.
    // Prune on didTerminateApplication if it ever matters.
    private var enabledPIDs: Set<pid_t> = []
    private var observer: NSObjectProtocol?

    public init(
        isTrusted: @escaping () -> Bool = { AXIsProcessTrusted() },
        setManualAccessibility: @escaping (pid_t) -> AXError = { pid in
            AXUIElementSetAttributeValue(
                AXUIElementCreateApplication(pid), "AXManualAccessibility" as CFString, kCFBooleanTrue)
        }
    ) {
        self.isTrusted = isTrusted
        self.setManualAccessibility = setManualAccessibility
    }

    deinit {
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    public func start() {
        guard observer == nil else { return }
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            let pid = app.processIdentifier, url = app.bundleURL
            MainActor.assumeIsolated { self?.enable(pid: pid, bundleURL: url) }
        }
        if let app = NSWorkspace.shared.frontmostApplication {
            enable(pid: app.processIdentifier, bundleURL: app.bundleURL)
        }
    }

    func enable(pid: pid_t, bundleURL: URL?) {
        guard !enabledPIDs.contains(pid), isTrusted(), Self.isElectron(bundleURL: bundleURL) else { return }
        if setManualAccessibility(pid) == .success { enabledPIDs.insert(pid) }
    }

    nonisolated static func isElectron(bundleURL: URL?) -> Bool {
        guard let bundleURL else { return false }
        return FileManager.default.fileExists(
            atPath: bundleURL.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
    }
}
