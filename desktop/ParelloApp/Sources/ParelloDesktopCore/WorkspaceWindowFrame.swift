import AppKit

/// The workspace window's first size, and the name macOS keeps the user's own size and place under.
public enum WorkspaceWindowFrame {
    public static let contentSize = NSSize(width: 960, height: 640)
    public static let minSize = NSSize(width: 760, height: 520)

    /// QA runs (`PARELLO_QA_HOME`) share the app's defaults domain with the owner's own Parello,
    /// so they keep their window frame under another name and never move the owner's window.
    public static func autosaveName(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        environment["PARELLO_QA_HOME"]?.isEmpty == false ? "ParelloWorkspaceQA" : "ParelloWorkspace"
    }

    /// Attaches the content, then sizes the window. AppKit resizes a window to its content view
    /// controller's view, and that view starts empty, so a size set before attaching is lost.
    @MainActor
    public static func attach(_ content: NSViewController, to window: NSWindow, autosaveName: String = autosaveName()) {
        window.minSize = minSize
        window.contentViewController = content
        window.setContentSize(contentSize)
        window.center()
        // The size and place the user left the window in replace the first-launch frame.
        window.setFrameUsingName(autosaveName)
        window.setFrameAutosaveName(autosaveName)
    }
}
