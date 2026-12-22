import Foundation

public enum DesktopWorkspaceCookie {
    public static func make(for endpoint: BackendEndpoint) -> HTTPCookie? {
        HTTPCookie(properties: [
            .domain: "127.0.0.1",
            .path: "/",
            .name: "parello_desktop",
            .value: endpoint.token,
            HTTPCookiePropertyKey("HttpOnly"): "TRUE",
            .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict,
        ])
    }
}

public struct WorkspaceOriginPolicy: Equatable, Sendable {
    public let port: Int

    public init(port: Int) {
        self.port = port
    }

    public func isInternal(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "http"
            && url.host?.lowercased() == "127.0.0.1"
            && (url.port ?? 80) == port
            && url.user == nil
            && url.password == nil
    }

    public func isDownload(_ url: URL) -> Bool {
        guard isInternal(url) else { return false }
        let path = url.pathComponents
        return path.count == 6
            && path[1] == "api"
            && path[2] == "jobs"
            && !path[3].isEmpty
            && path[4] == "files"
            && !path[5].isEmpty
            && !path[5].contains("/")
    }

    public func allowsBridge(
        isMainFrame: Bool,
        scheme: String,
        host: String,
        port framePort: Int
    ) -> Bool {
        isMainFrame
            && scheme.lowercased() == "http"
            && host.lowercased() == "127.0.0.1"
            && framePort == port
    }

    public func allowsBridgeAction(_ action: String) -> Bool {
        ["snapshot", "permissions.request", "settings.open", "appearance.update",
         "shortcuts.update", "shortcuts.retry", "audio-device.update", "practice.scope", "practice.arm", "practice.disarm",
         "meeting.capture.start", "meeting.capture.stop", "meeting.capture.cancel",
          "meeting.state", "flowbar.position.update", "file.reveal", "folder.reveal", "output-folder.choose", "update.check", "update.auto", "notify.ready"].contains(action)
    }

    public func allowsFileRevealRequest(jobID: String, fileName: String) -> Bool {
        let forbiddenFileName = CharacterSet(charactersIn: "/\\").union(.controlCharacters)
        return allowsFolderRevealRequest(jobID: jobID) && !fileName.isEmpty
            && fileName.count <= 255
            && fileName != "."
            && fileName != ".."
            && fileName.rangeOfCharacter(from: forbiddenFileName) == nil
    }

    public func allowsFolderRevealRequest(jobID: String) -> Bool {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        return !jobID.isEmpty && jobID.count <= 64 && jobID.unicodeScalars.allSatisfy(allowed.contains)
    }

    /// Only a transcript's own folder is opened. Everything else is selected in Finder: the page can set
    /// any path as the output folder, and opening an app bundle would launch it.
    public func opensRevealedFolder(action: String, jobID: String?) -> Bool {
        action == "folder.reveal" && jobID != nil
    }

    public func externalURL(_ url: URL, isMainFrame: Bool) -> URL? {
        guard isMainFrame,
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.host != nil,
              url.user == nil,
              url.password == nil,
              !isInternal(url) else {
            return nil
        }
        return url
    }
}
