import Darwin
import Foundation

public enum DesktopPaths {
    private static func nonEmpty(_ value: String?) -> String? { value?.isEmpty == false ? value : nil }

    /// The user's home, or `PARELLO_QA_HOME` for QA runs that must exercise the real
    /// data folder against a copied profile (macOS ignores `HOME` for this lookup).
    public static func home(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL {
        if let qa = nonEmpty(environment["PARELLO_QA_HOME"]) {
            return URL(fileURLWithPath: (qa as NSString).expandingTildeInPath, isDirectory: true).standardizedFileURL
        }
        return FileManager.default.homeDirectoryForCurrentUser
    }

    /// The per-user singleton lock must stay shared even when a QA launch
    /// redirects its data and backend state to a disposable directory.
    public static func instanceLockRoot(
        homeDirectory: URL = DesktopPaths.home()
    ) -> URL {
        homeDirectory
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("Parello", isDirectory: true)
    }

    public static func applicationSupport(
        homeDirectory: URL = DesktopPaths.home()
    ) -> URL {
        homeDirectory.appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
    }

    public static func stateRoot(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = DesktopPaths.home()
    ) -> URL {
        if let configured = nonEmpty(environment["PARELLO_STATE_ROOT"]) {
            let expanded = (configured as NSString).expandingTildeInPath
            return URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
        }
        return instanceLockRoot(homeDirectory: homeDirectory)
    }
}

/// Holds a per-user lock so a second native app launch cannot own another backend.
public final class DesktopInstanceLock {
    private let descriptor: Int32

    public init?(stateRoot: URL) {
        guard stateRoot.isFileURL else { return nil }
        do {
            try FileManager.default.createDirectory(
                at: stateRoot,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stateRoot.path)
        } catch {
            return nil
        }

        let path = stateRoot.appendingPathComponent("desktop-app.lock").path
        let descriptor = Darwin.open(
            path, O_CREAT | O_RDWR | O_CLOEXEC | O_EXLOCK | O_NONBLOCK, 0o600
        )
        guard descriptor >= 0 else { return nil }
        guard Darwin.fchmod(descriptor, 0o600) == 0 else {
            _ = Darwin.close(descriptor)
            return nil
        }
        self.descriptor = descriptor
    }

    deinit {
        _ = Darwin.close(descriptor)
    }
}
