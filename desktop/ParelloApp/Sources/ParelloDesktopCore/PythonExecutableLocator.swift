import Foundation
import Darwin

public enum PythonExecutableLocator {
    public static func find(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        resourcesURL: URL? = Bundle.main.resourceURL
    ) -> URL? {
        find(environment: environment, homeDirectory: homeDirectory, resourcesURL: resourcesURL, probe: { canImportParello($0) })
    }

    public static func bundledInterpreter(resourcesURL: URL?) -> URL? {
        guard let python = resourcesURL?.appendingPathComponent("python/bin/python3"),
              FileManager.default.isExecutableFile(atPath: python.path) else { return nil }
        return python
    }

    public static func find(
        environment: [String: String],
        homeDirectory: URL,
        resourcesURL: URL? = Bundle.main.resourceURL,
        probe: (URL) -> Bool
    ) -> URL? {
        // A release bundle must never fall back to a developer Python, which would hide a broken bundle.
        if let bundled = bundledInterpreter(resourcesURL: resourcesURL) { return bundled }
        let fileManager = FileManager.default
        for candidate in candidates(environment: environment, homeDirectory: homeDirectory) {
            guard fileManager.isExecutableFile(atPath: candidate.path), probe(candidate) else { continue }
            return candidate
        }
        return nil
    }

    public static func candidates(
        environment: [String: String],
        homeDirectory: URL
    ) -> [URL] {
        var candidates: [URL] = []
        if let configured = environment["PARELLO_PYTHON"].flatMap { $0.isEmpty ? nil : $0 } {
            candidates.append(URL(fileURLWithPath: configured).standardizedFileURL)
        }
        if let virtualEnvironment = environment["VIRTUAL_ENV"] {
            candidates += interpreters(in: URL(fileURLWithPath: virtualEnvironment, isDirectory: true))
        }
        if let condaEnvironment = environment["CONDA_PREFIX"] {
            candidates += interpreters(in: URL(fileURLWithPath: condaEnvironment, isDirectory: true))
        }

        let developerEnvironment = homeDirectory
            .appendingPathComponent("Library/Application Support/Parello/venv", isDirectory: true)
        candidates += interpreters(in: developerEnvironment)

        let pyenvVersions = homeDirectory.appendingPathComponent(".pyenv/versions", isDirectory: true)
        if let active = try? String(
            contentsOf: homeDirectory.appendingPathComponent(".pyenv/version"), encoding: .utf8
        ).trimmingCharacters(in: .whitespacesAndNewlines), !active.isEmpty {
            candidates += interpreters(in: pyenvVersions.appendingPathComponent(active, isDirectory: true))
        }
        candidates += pyenvVirtualenvInterpreters(in: pyenvVersions)
        for directory in (environment["PATH"] ?? "").split(separator: ":").map(String.init) {
            candidates.append(URL(fileURLWithPath: directory).appendingPathComponent("python3"))
        }
        candidates.append(homeDirectory.appendingPathComponent(".pyenv/shims/python3"))
        candidates.append(URL(fileURLWithPath: "/opt/homebrew/bin/python3"))
        candidates.append(URL(fileURLWithPath: "/usr/local/bin/python3"))
        candidates.append(URL(fileURLWithPath: "/usr/bin/python3"))

        var seen: Set<String> = []
        return candidates.filter { seen.insert($0.standardizedFileURL.path).inserted }
    }

    private static func interpreters(in environmentRoot: URL) -> [URL] {
        ["python3", "python"].map { environmentRoot.appendingPathComponent("bin/\($0)") }
    }

    private static func pyenvVirtualenvInterpreters(in versionsRoot: URL) -> [URL] {
        let fileManager = FileManager.default
        let versions = (try? fileManager.contentsOfDirectory(
            at: versionsRoot, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
        )) ?? []
        var environmentRoots = versions
        for version in versions {
            let nestedEnvironments = version.appendingPathComponent("envs", isDirectory: true)
            environmentRoots += (try? fileManager.contentsOfDirectory(
                at: nestedEnvironments, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
            )) ?? []
        }

        var seen: Set<String> = []
        return environmentRoots
            .map(\.standardizedFileURL)
            .filter { environment in
                fileManager.fileExists(atPath: environment.appendingPathComponent("pyvenv.cfg").path)
                    && seen.insert(environment.path).inserted
            }
            .sorted { $0.path < $1.path }
            .flatMap(interpreters(in:))
    }

    static func canImportParello(
        _ executable: URL,
        resourcesURL: URL? = Bundle.main.resourceURL,
        timeout: TimeInterval = 15
    ) -> Bool {
        let process = Process()
        process.executableURL = executable
        // find_spec locates the modules without importing them: importing fastapi and
        // numpy took over 3 s on a busy Mac and the app reported Python as missing.
        process.arguments = [
            "-c",
            "import importlib.util as u, importlib.metadata as m; m.distribution('parello'); assert all(u.find_spec(n) is not None for n in ('fastapi', 'uvicorn', 'multipart', 'numpy', 'parello.cli.desktop'))",
        ]
        var environment = ProcessInfo.processInfo.environment
        if let backend = resourcesURL?.appendingPathComponent("backend"),
           FileManager.default.fileExists(atPath: backend.appendingPathComponent("parello/cli/desktop.py").path) {
            environment["PYTHONPATH"] = backend.path
            environment["PYTHONDONTWRITEBYTECODE"] = "1"
            process.currentDirectoryURL = backend
        }
        process.environment = environment
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let deadline = Date().addingTimeInterval(timeout)
            while process.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.01)
            }
            if process.isRunning {
                Darwin.kill(process.processIdentifier, SIGKILL)
                process.waitUntilExit()
                return false
            }
            process.waitUntilExit()
            return process.terminationStatus == 0
        } catch {
            return false
        }
    }
}
