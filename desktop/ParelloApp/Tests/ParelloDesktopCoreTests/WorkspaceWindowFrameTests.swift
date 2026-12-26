import AppKit
import XCTest
@testable import ParelloDesktopCore

@MainActor
final class WorkspaceWindowFrameTests: XCTestCase {
    func test_window_opens_with_the_first_frame_although_its_content_starts_empty() {
        let name = uniqueName()
        let window = makeWindow()
        // A made-up visible screen area, small enough to lie inside any real screen the tests run on.
        let visible = NSRect(x: 40, y: 40, width: 900, height: 600)

        WorkspaceWindowFrame.attach(emptyContent(), to: window, autosaveName: name, visible: visible)

        XCTAssertEqual(window.frame, visible)
        XCTAssertEqual(window.frameAutosaveName, name)
    }

    func test_the_first_window_fills_the_screen_between_menu_bar_and_dock() {
        let laptopWithDock = NSRect(x: 0, y: 70, width: 1512, height: 879)
        XCTAssertEqual(WorkspaceWindowFrame.firstFrame(in: laptopWithDock), laptopWithDock)
        // The largest screen that is still filled.
        let fullHD = NSRect(x: 0, y: 0, width: 1920, height: 1300)
        XCTAssertEqual(WorkspaceWindowFrame.firstFrame(in: fullHD), fullHD)
    }

    func test_on_a_very_large_screen_the_first_window_is_1440_by_900_in_the_middle() {
        let wide = NSRect(x: 0, y: 0, width: 2560, height: 1415)
        XCTAssertEqual(WorkspaceWindowFrame.firstFrame(in: wide), NSRect(x: 560, y: 258, width: 1440, height: 900))
        // One point over the limit is enough.
        XCTAssertEqual(WorkspaceWindowFrame.firstFrame(in: NSRect(x: 0, y: 0, width: 1921, height: 1000)).size,
                       NSSize(width: 1440, height: 900))
        // A second screen to the right, turned upright: never wider than the screen, never off it.
        let upright = NSRect(x: 1512, y: 0, width: 1080, height: 1895)
        XCTAssertEqual(WorkspaceWindowFrame.firstFrame(in: upright), NSRect(x: 1512, y: 498, width: 1080, height: 900))
    }

    func test_window_reopens_with_the_size_the_user_left_it_in() {
        let name = uniqueName()
        // Two live windows cannot share an autosave name, so this one only saves its frame.
        let saver = makeWindow()
        saver.setFrame(NSRect(x: 40, y: 40, width: 900, height: 600), display: false)
        saver.saveFrame(usingName: name)
        let window = makeWindow()

        WorkspaceWindowFrame.attach(emptyContent(), to: window, autosaveName: name)

        XCTAssertEqual(window.frame.size, NSSize(width: 900, height: 600))
    }

    func test_qa_runs_keep_their_window_frame_apart_from_the_owners() {
        let owners = WorkspaceWindowFrame.autosaveName(environment: [:])

        XCTAssertEqual(WorkspaceWindowFrame.autosaveName(environment: ["PARELLO_QA_HOME": ""]), owners)
        XCTAssertNotEqual(WorkspaceWindowFrame.autosaveName(environment: ["PARELLO_QA_HOME": "/tmp/x"]), owners)
    }

    private func uniqueName() -> String {
        let name = "WorkspaceWindowFrameTests-\(UUID().uuidString)"
        addTeardownBlock { @MainActor in NSWindow.removeFrame(usingName: name) }
        return name
    }

    private func makeWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: WorkspaceWindowFrame.contentSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        return window
    }

    /// An empty view, exactly what the workspace's `loadView` makes.
    private func emptyContent() -> NSViewController {
        let content = NSViewController()
        content.view = NSView()
        return content
    }
}
