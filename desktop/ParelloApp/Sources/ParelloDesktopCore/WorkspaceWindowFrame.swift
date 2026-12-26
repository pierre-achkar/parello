import AppKit

/// The workspace window's first frame, and the name macOS keeps the user's own size and place under.
public enum WorkspaceWindowFrame {
    public static let contentSize = NSSize(width: 960, height: 640)
    public static let minSize = NSSize(width: 760, height: 520)

    /// QA runs (`PARELLO_QA_HOME`) share the app's defaults domain with the owner's own Parello,
    /// so they keep their window frame under another name and never move the owner's window.
    public static func autosaveName(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        environment["PARELLO_QA_HOME"]?.isEmpty == false ? "ParelloWorkspaceQA" : "ParelloWorkspace"
    }

    /// A screen whose visible area is larger than this, in either direction, counts as very large.
    static let fillLimit = NSSize(width: 1920, height: 1300)
    static let largeScreenSize = NSSize(width: 1440, height: 900)

    /// The window's frame at the first launch: the whole screen between menu bar and Dock.
    /// On a very large screen a full-screen window is mostly empty, so it gets a fixed size in the middle.
    public static func firstFrame(in visible: NSRect) -> NSRect {
        guard visible.width > fillLimit.width || visible.height > fillLimit.height else { return visible }
        let width = min(largeScreenSize.width, visible.width), height = min(largeScreenSize.height, visible.height)
        return NSRect(x: visible.minX + ((visible.width - width) / 2).rounded(),
                      y: visible.minY + ((visible.height - height) / 2).rounded(), width: width, height: height)
    }

    /// Attaches the content, then sizes the window. AppKit resizes a window to its content view
    /// controller's view, and that view starts empty, so a size set before attaching is lost.
    @MainActor
    public static func attach(_ content: NSViewController, to window: NSWindow, autosaveName: String = autosaveName(),
                              visible: NSRect? = nil) {
        window.minSize = minSize
        window.contentViewController = content
        if let visible = visible ?? NSScreen.main?.visibleFrame {
            window.setFrame(firstFrame(in: visible), display: false)
        } else {   // no screen attached
            window.setContentSize(contentSize)
            window.center()
        }
        // The size and place the user left the window in replace the first-launch frame.
        window.setFrameUsingName(autosaveName)
        window.setFrameAutosaveName(autosaveName)
    }
}
