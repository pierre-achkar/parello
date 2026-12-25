import AppKit
import XCTest
@testable import ParelloDesktopCore

@MainActor
final class WorkspaceWindowFrameTests: XCTestCase {
    func test_window_opens_at_the_designed_size_although_its_content_starts_empty() {
        let name = uniqueName()
        let window = makeWindow()

        WorkspaceWindowFrame.attach(emptyContent(), to: window, autosaveName: name)

        XCTAssertEqual(window.contentRect(forFrameRect: window.frame).size, WorkspaceWindowFrame.contentSize)
        XCTAssertEqual(window.frameAutosaveName, name)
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
