import Foundation
import XCTest
@testable import ParelloDesktopCore

final class BackendProcessTests: XCTestCase {
    @MainActor
    func test_start_uses_the_ready_handshake_and_stop_terminates_its_owned_child() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let python = try makeFakePython(at: directory, version: 1)
        let process = BackendProcess(startupTimeout: 2) { endpoint in
            guard endpoint.port == 45678 else { throw BackendProcessError.healthCheckFailed }
        }

        let endpoint = try await process.start(pythonURL: python, stateRoot: directory)
        XCTAssertEqual(endpoint.token, "unit-test-token-abcdefghijklmnopqrstuvwxyz")
        XCTAssertEqual(endpoint.pid, process.processIdentifier)
        XCTAssertEqual(endpoint.baseURL.absoluteString, "http://127.0.0.1:45678/")
        XCTAssertTrue(process.isRunning)

        await process.stop()
        XCTAssertFalse(process.isRunning)
    }

    @MainActor
    func test_wrong_protocol_version_rejects_the_handshake_and_stops_the_child() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let python = try makeFakePython(at: directory, version: 2)
        let process = BackendProcess(startupTimeout: 2) { _ in }

        do {
            _ = try await process.start(pythonURL: python, stateRoot: directory)
            XCTFail("a mismatched desktop protocol version must be rejected")
        } catch BackendProcessError.invalidHandshake {
            XCTAssertFalse(process.isRunning)
        }
    }

    @MainActor
    func test_authorized_requests_carry_token_only_to_the_owned_origin() throws {
        let endpoint = BackendEndpoint(
            port: 45678,
            token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
            pid: 123
        )
        let request = try endpoint.authorizedRequest(path: "/api/desktop/health")

        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"),
                       "Bearer unit-test-token-abcdefghijklmnopqrstuvwxyz")
        XCTAssertFalse(request.url!.absoluteString.contains(endpoint.token))
        XCTAssertThrowsError(try endpoint.authorizedRequest(
            to: URL(string: "http://example.invalid/private")!
        ))
    }

    @MainActor
    func test_authorized_websocket_request_stays_on_owned_loopback_origin() throws {
        let endpoint = BackendEndpoint(
            port: 45678,
            token: "unit-test-token-abcdefghijklmnopqrstuvwxyz",
            pid: 123
        )

        let request = try endpoint.authorizedWebSocketRequest(path: "/api/dictation")

        XCTAssertEqual(request.url?.absoluteString, "ws://127.0.0.1:45678/api/dictation")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"),
                       "Bearer unit-test-token-abcdefghijklmnopqrstuvwxyz")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:45678")
        XCTAssertFalse(request.url!.absoluteString.contains(endpoint.token))
        XCTAssertThrowsError(try endpoint.authorizedWebSocketRequest(path: "//example.invalid/private"))
        XCTAssertThrowsError(try endpoint.authorizedWebSocketRequest(path: "ws://example.invalid/private"))
    }

    @MainActor
    func test_unexpected_backend_exit_notifies_the_owner_for_retry() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let python = try makeFakePython(at: directory, version: 1, exitsAfterReady: true)
        let process = BackendProcess(startupTimeout: 2) { _ in }
        let stopped = expectation(description: "backend termination is surfaced to the owner")
        process.onUnexpectedTermination = { stopped.fulfill() }

        _ = try await process.start(pythonURL: python, stateRoot: directory)
        await fulfillment(of: [stopped], timeout: 3)
        XCTAssertFalse(process.isRunning)
        XCTAssertNil(process.endpoint)
    }

    @MainActor
    func test_old_backend_health_is_rejected_before_loading_workspace() {
        let old = Data(#"{"status":"ok","protocol_version":1,"version":"1.0.0"}"#.utf8)
        let current = Data(#"{"status":"ok","protocol_version":1,"workspace_api_version":1,"version":"1.0.0"}"#.utf8)
        XCTAssertFalse(BackendProcess.isCompatibleHealth(old))
        XCTAssertTrue(BackendProcess.isCompatibleHealth(current))
    }

    @MainActor
    func test_launch_uses_bundled_backend_instead_of_installed_checkout() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let resources = directory.appendingPathComponent("Resources")
        let backend = resources.appendingPathComponent("backend")
        let desktop = backend.appendingPathComponent("parello/cli/desktop.py")
        try FileManager.default.createDirectory(at: desktop.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try "# bundled source".write(to: desktop, atomically: true, encoding: .utf8)
        let python = try makeFakePython(at: directory, version: 1)
        var script = try String(contentsOf: python, encoding: .utf8)
        script = script.replacingOccurrences(of: "#!/bin/sh", with: "#!/bin/sh\n/usr/bin/printenv PYTHONPATH > '\(directory.path)/source-path'\n/usr/bin/printenv PYTHONDONTWRITEBYTECODE > '\(directory.path)/no-bytecode'")
        try script.write(to: python, atomically: true, encoding: .utf8)
        let process = BackendProcess(resourcesURL: resources) { _ in }
        _ = try await process.start(pythonURL: python, stateRoot: directory)
        await process.stop()
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("source-path"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), backend.path)
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("no-bytecode"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), "1")
    }

    @MainActor
    func test_bundled_interpreter_runs_isolated_from_user_site_and_pythonhome() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let resources = directory.appendingPathComponent("Resources")
        let bundled = resources.appendingPathComponent("python/bin/python3")
        try FileManager.default.createDirectory(at: bundled.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let fake = try makeFakePython(at: directory, version: 1)
        var script = try String(contentsOf: fake, encoding: .utf8)
        script = script.replacingOccurrences(of: "#!/bin/sh", with: "#!/bin/sh\n/usr/bin/printenv PYTHONNOUSERSITE > '\(directory.path)/no-user-site'\n/usr/bin/printenv PYTHONHOME > '\(directory.path)/python-home'")
        try script.write(to: bundled, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bundled.path)
        setenv("PYTHONHOME", "/stray/home", 1)
        defer { unsetenv("PYTHONHOME") }
        let process = BackendProcess(resourcesURL: resources) { _ in }
        _ = try await process.start(pythonURL: bundled, stateRoot: directory)
        await process.stop()
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("no-user-site"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), "1")
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("python-home"), encoding: .utf8), "")
    }

    @MainActor
    func test_bundled_ffmpeg_folder_leads_the_child_path() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let resources = directory.appendingPathComponent("Resources")
        let ffmpeg = resources.appendingPathComponent("ffmpeg/ffmpeg")
        try FileManager.default.createDirectory(at: ffmpeg.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try "#!/bin/sh\n".write(to: ffmpeg, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: ffmpeg.path)
        let fake = try makeFakePython(at: directory, version: 1)
        var script = try String(contentsOf: fake, encoding: .utf8)
        script = script.replacingOccurrences(of: "#!/bin/sh", with: "#!/bin/sh\n/usr/bin/printenv PATH > '\(directory.path)/child-path'")
        try script.write(to: fake, atomically: true, encoding: .utf8)
        let process = BackendProcess(resourcesURL: resources) { _ in }
        _ = try await process.start(pythonURL: fake, stateRoot: directory)
        await process.stop()
        let path = try String(contentsOf: directory.appendingPathComponent("child-path"), encoding: .utf8)
        XCTAssertTrue(path.hasPrefix(ffmpeg.deletingLastPathComponent().path + ":"), path)
    }

    @MainActor
    func test_bundled_ollama_path_is_passed_to_the_backend() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let resources = directory.appendingPathComponent("Resources")
        let ollama = resources.appendingPathComponent("ollama/ollama")
        try FileManager.default.createDirectory(at: ollama.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try "#!/bin/sh\n".write(to: ollama, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: ollama.path)
        let fake = try makeFakePython(at: directory, version: 1)
        var script = try String(contentsOf: fake, encoding: .utf8)
        script = script.replacingOccurrences(of: "#!/bin/sh", with: "#!/bin/sh\n/usr/bin/printenv PARELLO_OLLAMA_BIN > '\(directory.path)/child-ollama'")
        try script.write(to: fake, atomically: true, encoding: .utf8)
        let process = BackendProcess(resourcesURL: resources) { _ in }
        _ = try await process.start(pythonURL: fake, stateRoot: directory)
        await process.stop()
        let passed = try String(contentsOf: directory.appendingPathComponent("child-ollama"), encoding: .utf8)
        XCTAssertEqual(passed.trimmingCharacters(in: .whitespacesAndNewlines), ollama.path)
    }

    @MainActor
    func test_packaged_frontend_without_backend_cannot_fall_back_to_installed_source() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let frontend = directory.appendingPathComponent("frontend")
        try FileManager.default.createDirectory(at: frontend, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try "fixture".write(to: frontend.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        let python = try makeFakePython(at: directory, version: 1)
        let process = BackendProcess(resourcesURL: directory) { _ in }
        do {
            _ = try await process.start(pythonURL: python, stateRoot: directory)
            XCTFail("a partial app bundle must not launch installed backend code")
        } catch BackendProcessError.incompatibleBackend {
            XCTAssertFalse(process.isRunning)
        }
    }

    private func makeFakePython(
        at directory: URL,
        version: Int,
        exitsAfterReady: Bool = false
    ) throws -> URL {
        let script = directory.appendingPathComponent("fake-python")
        let lifecycle = exitsAfterReady ? "sleep 0.5" : "while IFS= read -r _; do :; done"
        let content = """
        #!/bin/sh
        printf '{"version":\(version),"port":45678,"token":"unit-test-token-abcdefghijklmnopqrstuvwxyz","pid":%s}\\n' "$$"
        \(lifecycle)
        """
        try content.write(to: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
        return script
    }
}
