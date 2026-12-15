import Foundation
import XCTest
@testable import ParelloDesktopCore

final class PythonExecutableLocatorTests: XCTestCase {
    func test_finds_named_pyenv_virtualenv_when_finder_has_no_shell_environment() throws {
        let fileManager = FileManager.default
        let home = fileManager.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let versions = home.appendingPathComponent(".pyenv/versions", isDirectory: true)
        let base = versions.appendingPathComponent("3.12.7", isDirectory: true)
        let virtualenv = base.appendingPathComponent("envs/transc", isDirectory: true)
        let namedVirtualenv = versions.appendingPathComponent("transc", isDirectory: true)
        let basePython = base.appendingPathComponent("bin/python3")
        let virtualenvPython = virtualenv.appendingPathComponent("bin/python3")
        let namedVirtualenvPython = namedVirtualenv.appendingPathComponent("bin/python3")
        try fileManager.createDirectory(at: basePython.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fileManager.createDirectory(at: virtualenvPython.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: home) }

        for python in [basePython, virtualenvPython] {
            try "#!/bin/sh\nexit 0\n".write(to: python, atomically: true, encoding: .utf8)
            try fileManager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: python.path)
        }
        try "home = /usr/local/bin\n".write(
            to: virtualenv.appendingPathComponent("pyvenv.cfg"), atomically: true, encoding: .utf8
        )
        try fileManager.createSymbolicLink(at: namedVirtualenv, withDestinationURL: virtualenv)
        try "3.12.7\n".write(
            to: home.appendingPathComponent(".pyenv/version"), atomically: true, encoding: .utf8
        )

        let result = PythonExecutableLocator.find(
            environment: ["PATH": "/usr/bin"],
            homeDirectory: home,
            probe: { $0 == namedVirtualenvPython }
        )

        XCTAssertEqual(result, namedVirtualenvPython)
    }

    func test_bundled_interpreter_wins_without_probing_or_other_candidates() throws {
        let fileManager = FileManager.default
        let root = fileManager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let bundled = root.appendingPathComponent("python/bin/python3")
        let other = root.appendingPathComponent("other/python3")
        try fileManager.createDirectory(at: bundled.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fileManager.createDirectory(at: other.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: root) }
        for python in [bundled, other] {
            try "#!/bin/sh\nexit 0\n".write(to: python, atomically: true, encoding: .utf8)
            try fileManager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: python.path)
        }

        let result = PythonExecutableLocator.find(
            environment: ["PYTHON": other.path, "PATH": "/usr/bin"],
            homeDirectory: root,
            resourcesURL: root,
            probe: { _ in XCTFail("the bundled interpreter must not be probed"); return true }
        )

        XCTAssertEqual(result, bundled)
    }

    func test_finds_documented_application_support_environment_for_finder_launch() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let python = home.appendingPathComponent(
            "Library/Application Support/Parello/venv/bin/python3"
        )
        try FileManager.default.createDirectory(
            at: python.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        defer { try? FileManager.default.removeItem(at: home) }
        try "#!/bin/sh\nexit 0\n".write(to: python, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: python.path)

        let result = PythonExecutableLocator.find(
            environment: ["PATH": "/usr/bin"],
            homeDirectory: home,
            probe: { $0 == python }
        )

        XCTAssertEqual(result, python)
    }

    func test_skips_executable_python_that_cannot_import_parello() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let first = root.appendingPathComponent("configured-python")
        let second = root.appendingPathComponent("bin/python3")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(
            at: second.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        defer { try? FileManager.default.removeItem(at: root) }
        for url in [first, second] {
            try "#!/bin/sh\nexit 0\n".write(to: url, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        }
        let environment = [
            "PARELLO_PYTHON": first.path,
            "VIRTUAL_ENV": root.path,
            "PATH": "/usr/bin",
        ]
        var probed: [URL] = []

        let result = PythonExecutableLocator.find(
            environment: environment,
            homeDirectory: root,
            probe: { executable in
                probed.append(executable)
                return executable == second
            }
        )

        XCTAssertEqual(result, second)
        XCTAssertEqual(Array(probed.prefix(2)), [first, second])
    }
    func test_stalled_interpreter_probe_is_killed_and_returns_within_deadline() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let executable = directory.appendingPathComponent("stalled-python")
        try "#!/bin/sh\nexec /bin/sleep 30\n".write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        let start = Date()
        XCTAssertFalse(PythonExecutableLocator.canImportParello(executable, timeout: 0.05))
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
    }

    func test_discovery_probes_bundled_source_from_its_own_directory() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let backend = directory.appendingPathComponent("backend")
        let desktop = backend.appendingPathComponent("parello/cli/desktop.py")
        try FileManager.default.createDirectory(at: desktop.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try "# fixture".write(to: desktop, atomically: true, encoding: .utf8)
        let executable = directory.appendingPathComponent("probe-python")
        try "#!/bin/sh\n[ \"$PYTHONPATH\" = '\(backend.path)' ] && [ \"$PYTHONDONTWRITEBYTECODE\" = 1 ]\n".write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        XCTAssertTrue(PythonExecutableLocator.canImportParello(executable, resourcesURL: directory))
    }

}
