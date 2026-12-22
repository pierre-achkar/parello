import Foundation
import XCTest
@testable import ParelloDesktopCore

final class WorkspacePolicyTests: XCTestCase {
    func test_only_the_exact_loopback_workspace_origin_is_internal() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        XCTAssertTrue(policy.isInternal(URL(string: "http://127.0.0.1:45678/dictation")!))
        XCTAssertFalse(policy.isInternal(URL(string: "http://127.0.0.1:45679/dictation")!))
        XCTAssertFalse(policy.isInternal(URL(string: "http://localhost:45678/dictation")!))
        XCTAssertFalse(policy.isInternal(URL(string: "https://127.0.0.1:45678/dictation")!))
    }

    func test_only_internal_job_output_urls_are_downloads() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        XCTAssertTrue(policy.isDownload(URL(string: "http://127.0.0.1:45678/api/jobs/meeting-1/files/meeting.diarized.txt")!))
        XCTAssertFalse(policy.isDownload(URL(string: "http://127.0.0.1:45678/api/jobs/meeting-1/transcript")!))
        XCTAssertFalse(policy.isDownload(URL(string: "http://127.0.0.1:45679/api/jobs/meeting-1/files/meeting.txt")!))
        XCTAssertFalse(policy.isDownload(URL(string: "https://127.0.0.1:45678/api/jobs/meeting-1/files/meeting.txt")!))
        XCTAssertFalse(policy.isDownload(URL(string: "http://127.0.0.1:45678/api/jobs/meeting-1/files/")!))
    }

    func test_bridge_requires_the_main_workspace_frame_and_allowlisted_action() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        XCTAssertTrue(policy.allowsBridge(
            isMainFrame: true, scheme: "http", host: "127.0.0.1", port: 45678
        ))
        XCTAssertFalse(policy.allowsBridge(
            isMainFrame: false, scheme: "http", host: "127.0.0.1", port: 45678
        ))
        XCTAssertFalse(policy.allowsBridge(
            isMainFrame: true, scheme: "https", host: "127.0.0.1", port: 45678
        ))
        XCTAssertFalse(policy.allowsBridgeAction("openExternal"))
        XCTAssertTrue(policy.allowsBridgeAction("snapshot"))
        XCTAssertTrue(policy.allowsBridgeAction("notify.ready"))
        XCTAssertEqual(ReadyNotice.body(for: "local-ai"), "Local AI is ready.")
        XCTAssertEqual(ReadyNotice.body(for: "speech"), "Offline speech is ready.")
        XCTAssertNil(ReadyNotice.body(for: "other"))
        XCTAssertTrue(policy.allowsBridgeAction("permissions.request"))
        XCTAssertTrue(policy.allowsBridgeAction("shortcuts.update"))
        XCTAssertTrue(policy.allowsBridgeAction("audio-device.update"))
        XCTAssertTrue(policy.allowsBridgeAction("appearance.update"))
        XCTAssertTrue(policy.allowsBridgeAction("practice.arm"))
        XCTAssertTrue(policy.allowsBridgeAction("practice.disarm"))
        XCTAssertTrue(policy.allowsBridgeAction("practice.scope"))
        XCTAssertFalse(policy.allowsBridgeAction("practice.start"))
        XCTAssertFalse(policy.allowsBridgeAction("practice.stop"))
        XCTAssertTrue(policy.allowsBridgeAction("meeting.capture.start"))
        XCTAssertTrue(policy.allowsBridgeAction("meeting.capture.stop"))
        XCTAssertTrue(policy.allowsBridgeAction("meeting.capture.cancel"))
        XCTAssertTrue(policy.allowsBridgeAction("meeting.state"))
        XCTAssertTrue(policy.allowsBridgeAction("flowbar.position.update"))
        XCTAssertFalse(policy.allowsBridgeAction("meeting.start"))
        XCTAssertFalse(policy.allowsBridgeAction("flowbar.hide"))
        XCTAssertFalse(policy.allowsBridgeAction("runNativeMethod"))
    }

    func test_file_reveal_is_allowlisted_only_for_safe_job_and_file_names() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        XCTAssertTrue(policy.allowsBridgeAction("file.reveal"))
        XCTAssertTrue(policy.allowsBridgeAction("folder.reveal"))
        XCTAssertTrue(policy.allowsBridgeAction("output-folder.choose"))
        XCTAssertTrue(policy.allowsBridgeAction("update.check"))
        XCTAssertTrue(policy.allowsBridgeAction("update.auto"))
        XCTAssertTrue(policy.allowsFolderRevealRequest(jobID: "meeting-1"))
        XCTAssertFalse(policy.allowsFolderRevealRequest(jobID: "../outside"))
        XCTAssertTrue(policy.allowsFileRevealRequest(jobID: "meeting-1", fileName: "März 20.diarized.txt"))
        XCTAssertFalse(policy.allowsFileRevealRequest(jobID: "../outside", fileName: "meeting.diarized.txt"))
        XCTAssertFalse(policy.allowsFileRevealRequest(jobID: "meeting-1", fileName: "../secret.txt"))
        XCTAssertFalse(policy.allowsFileRevealRequest(jobID: "meeting-1", fileName: ""))
    }

    func test_only_top_level_web_links_can_leave_the_workspace() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        XCTAssertEqual(
            policy.externalURL(URL(string: "https://example.com/help")!, isMainFrame: true),
            URL(string: "https://example.com/help")
        )
        XCTAssertNil(policy.externalURL(URL(string: "https://example.com/help")!, isMainFrame: false))
        XCTAssertNil(policy.externalURL(URL(string: "javascript:alert(1)")!, isMainFrame: true))
        XCTAssertNil(policy.externalURL(URL(string: "http://127.0.0.1:45678/settings")!, isMainFrame: true))
    }

    func test_the_output_folder_is_only_shown_in_finder_never_opened() {
        let policy = WorkspaceOriginPolicy(port: 45678)

        // The page can set any path as the output folder, and opening an .app folder would launch it.
        XCTAssertFalse(policy.opensRevealedFolder(action: "folder.reveal", jobID: nil))
        XCTAssertTrue(policy.opensRevealedFolder(action: "folder.reveal", jobID: "meeting-1"))
        XCTAssertFalse(policy.opensRevealedFolder(action: "file.reveal", jobID: "meeting-1"))
    }

    func test_webview_cookie_is_http_only_host_scoped_and_strict() throws {
        let endpoint = BackendEndpoint(
            port: 45678,
            token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
            pid: 123
        )

        let cookie = try XCTUnwrap(DesktopWorkspaceCookie.make(for: endpoint))
        XCTAssertEqual(cookie.name, "parello_desktop")
        XCTAssertEqual(cookie.value, endpoint.token)
        XCTAssertEqual(cookie.domain, "127.0.0.1")
        XCTAssertEqual(cookie.path, "/")
        XCTAssertTrue(cookie.isHTTPOnly)
        XCTAssertFalse(cookie.isSecure)
        XCTAssertEqual(cookie.properties?[.sameSitePolicy] as? String, "strict")
    }
}
