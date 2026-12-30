import Darwin
import Foundation

public enum BackendProcessError: Error, Equatable, LocalizedError, Sendable {
    case invalidPythonExecutable
    case stateRootUnavailable
    case launchFailed
    case backendExitedBeforeReady
    case handshakeTimedOut
    case invalidHandshake
    case healthCheckFailed
    case incompatibleBackend
    case foreignOrigin
    case diskFull

    /// The engine cannot start on a full disk and cannot say why.
    public static func startFailure(_ error: Error, freeBytes: Int?) -> Error {
        guard let freeBytes, freeBytes < 200_000_000 else { return error }
        return BackendProcessError.diskFull
    }

    public var errorDescription: String? {
        switch self {
        case .invalidPythonExecutable, .incompatibleBackend:
            return "Parts of Parello are missing. Install Parello again."
        case .stateRootUnavailable:
            return "Parello could not open its folder in your Library. Check that your disk is not full, then choose Retry."
        case .launchFailed, .backendExitedBeforeReady, .invalidHandshake, .healthCheckFailed:
            return "Choose Retry. If that does not help, restart your Mac."
        case .handshakeTimedOut:
            return "Parello took too long to start. Choose Retry."
        case .foreignOrigin:
            return "The native request must target this Parello backend."
        case .diskFull:
            return "The disk of this Mac is full. Free some space, then choose Retry."
        }
    }
}

public struct BackendEndpoint: Equatable, Sendable {
    public let port: Int
    public let token: String
    public let pid: Int32

    public init(port: Int, token: String, pid: Int32) {
        self.port = port
        self.token = token
        self.pid = pid
    }

    public var baseURL: URL {
        URL(string: "http://127.0.0.1:\(port)/")!
    }

    public func authorizedRequest(path: String) throws -> URLRequest {
        guard path.hasPrefix("/"), !path.hasPrefix("//"),
              let target = URL(string: path, relativeTo: baseURL)?.absoluteURL else {
            throw BackendProcessError.foreignOrigin
        }
        return try authorizedRequest(to: target)
    }

    public func authorizedWebSocketRequest(path: String) throws -> URLRequest {
        var request = try authorizedRequest(path: path)
        guard let url = request.url,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme == "http",
              components.host == "127.0.0.1",
              components.port == port else {
            throw BackendProcessError.foreignOrigin
        }
        components.scheme = "ws"
        guard let webSocketURL = components.url else {
            throw BackendProcessError.foreignOrigin
        }
        request.url = webSocketURL
        request.setValue("http://127.0.0.1:\(port)", forHTTPHeaderField: "Origin")
        return request
    }

    public func authorizedRequest(to url: URL) throws -> URLRequest {
        guard url.scheme?.lowercased() == "http",
              url.host?.lowercased() == "127.0.0.1",
              (url.port ?? 80) == port,
              url.user == nil, url.password == nil else {
            throw BackendProcessError.foreignOrigin
        }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }
}

@MainActor
public final class BackendProcess {
    public typealias HealthCheck = (BackendEndpoint) async throws -> Void

    private struct ReadyHandshake: Decodable {
        let version: Int
        let port: Int
        let token: String
        let pid: Int32
    }

    private struct HealthResponse: Decodable {
        let status: String
        let protocolVersion: Int
        let workspaceAPIVersion: Int?
        let version: String

        enum CodingKeys: String, CodingKey {
            case status, protocolVersion = "protocol_version", version
            case workspaceAPIVersion = "workspace_api_version"
        }
    }

    private let resourcesURL: URL?
    private let startupTimeout: TimeInterval
    private let healthCheck: HealthCheck
    private var child: Process?
    private var output: Pipe?
    private var ownerPipe: Pipe?

    public private(set) var endpoint: BackendEndpoint?
    public var onUnexpectedTermination: (() -> Void)?

    public var isRunning: Bool { child?.isRunning == true }
    public var processIdentifier: Int32 { child?.processIdentifier ?? 0 }

    public init(
        startupTimeout: TimeInterval = 10,
        resourcesURL: URL? = Bundle.main.resourceURL,
        healthCheck: HealthCheck? = nil
    ) {
        self.resourcesURL = resourcesURL
        self.startupTimeout = startupTimeout
        self.healthCheck = healthCheck ?? Self.verifyHealth
    }

    public func start(pythonURL: URL, stateRoot: URL) async throws -> BackendEndpoint {
        if isRunning, let endpoint { return endpoint }
        await stop()

        guard pythonURL.isFileURL, FileManager.default.isExecutableFile(atPath: pythonURL.path) else {
            throw BackendProcessError.invalidPythonExecutable
        }
        guard stateRoot.isFileURL else { throw BackendProcessError.stateRootUnavailable }
        do {
            try FileManager.default.createDirectory(
                at: stateRoot,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stateRoot.path)
        } catch {
            throw BackendProcessError.stateRootUnavailable
        }

        let child = Process()
        let output = Pipe()
        let ownerPipe = Pipe()
        child.executableURL = pythonURL
        child.arguments = [
            "-m", "parello.cli.desktop",
            "--port", "0",
            "--state-root", stateRoot.path,
        ]
        child.standardOutput = output
        child.standardInput = ownerPipe
        child.standardError = FileHandle.standardError
        var childEnvironment = ProcessInfo.processInfo.environment.merging(
            ["PYTHONUNBUFFERED": "1"], uniquingKeysWith: { _, new in new }
        )
        if let bundledFrontend = resourcesURL?.appendingPathComponent("frontend", isDirectory: true),
           FileManager.default.fileExists(atPath: bundledFrontend.appendingPathComponent("index.html").path) {
            childEnvironment["PARELLO_STATIC_DIR"] = bundledFrontend.path
        }
        if let backend = resourcesURL?.appendingPathComponent("backend", isDirectory: true),
           FileManager.default.fileExists(atPath: backend.appendingPathComponent("parello/cli/desktop.py").path) {
            // The installed Python supplies dependencies; this bundle owns its matching source.
            childEnvironment["PYTHONPATH"] = backend.path
            childEnvironment["PYTHONDONTWRITEBYTECODE"] = "1"
            child.currentDirectoryURL = backend
        } else if let frontend = resourcesURL?.appendingPathComponent("frontend/index.html"),
                  FileManager.default.fileExists(atPath: frontend.path) {
            throw BackendProcessError.incompatibleBackend
        }
        if let ollama = resourcesURL?.appendingPathComponent("ollama/ollama"),
           FileManager.default.isExecutableFile(atPath: ollama.path) {
            // The backend starts this copy only when no Ollama is already running.
            childEnvironment["PARELLO_OLLAMA_BIN"] = ollama.path
        }
        if let bundled = PythonExecutableLocator.bundledInterpreter(resourcesURL: resourcesURL),
           bundled.standardizedFileURL.path == pythonURL.standardizedFileURL.path {
            childEnvironment["PYTHONNOUSERSITE"] = "1"
            childEnvironment.removeValue(forKey: "PYTHONHOME")
        }
        if let ffmpeg = resourcesURL?.appendingPathComponent("ffmpeg", isDirectory: true),
           FileManager.default.isExecutableFile(atPath: ffmpeg.appendingPathComponent("ffmpeg").path) {
            // The bundled tools must win over a Homebrew FFmpeg, which may be a different version.
            childEnvironment["PATH"] = ffmpeg.path + ":" + (childEnvironment["PATH"] ?? "/usr/bin:/bin")
        }
        child.environment = childEnvironment
        self.child = child
        self.output = output
        self.ownerPipe = ownerPipe
        child.terminationHandler = { [weak self] terminatedProcess in
            let identifier = terminatedProcess.processIdentifier
            Task { @MainActor [weak self] in
                guard let self, self.child?.processIdentifier == identifier else { return }
                self.child = nil
                self.output = nil
                self.ownerPipe = nil
                self.endpoint = nil
                self.onUnexpectedTermination?()
            }
        }

        do {
            try child.run()
        } catch {
            self.child = nil
            self.output = nil
            self.ownerPipe = nil
            try? ownerPipe.fileHandleForWriting.close()
            throw BackendProcessError.launchFailed
        }

        do {
            let line = try await readHandshakeLine(from: output.fileHandleForReading)
            let endpoint = try Self.decodeHandshake(line)
            try Task.checkCancellation()
            try await healthCheck(endpoint)
            guard child.isRunning else { throw BackendProcessError.backendExitedBeforeReady }
            self.endpoint = endpoint
            return endpoint
        } catch let error as BackendProcessError {
            await stop()
            throw error
        } catch is CancellationError {
            await stop()
            throw CancellationError()
        } catch {
            await stop()
            throw BackendProcessError.healthCheckFailed
        }
    }

    public func stop() async {
        guard let child else {
            endpoint = nil
            return
        }
        self.child = nil
        endpoint = nil
        output = nil
        let ownerPipe = self.ownerPipe
        self.ownerPipe = nil

        if child.isRunning {
            try? ownerPipe?.fileHandleForWriting.close()
            let deadline = Date().addingTimeInterval(2)
            while child.isRunning && Date() < deadline {
                try? await Task.sleep(nanoseconds: 25_000_000)
            }
            if child.isRunning {
                child.terminate()
                let terminateDeadline = Date().addingTimeInterval(0.5)
                while child.isRunning && Date() < terminateDeadline {
                    try? await Task.sleep(nanoseconds: 25_000_000)
                }
            }
            if child.isRunning {
                _ = Darwin.kill(child.processIdentifier, SIGKILL)
                child.waitUntilExit()
            }
        } else {
            try? ownerPipe?.fileHandleForWriting.close()
        }
    }

    private func readHandshakeLine(from handle: FileHandle) async throws -> Data {
        let descriptor = handle.fileDescriptor
        let originalFlags = Darwin.fcntl(descriptor, F_GETFL)
        guard originalFlags >= 0,
              Darwin.fcntl(descriptor, F_SETFL, originalFlags | O_NONBLOCK) >= 0 else {
            throw BackendProcessError.launchFailed
        }
        defer { _ = Darwin.fcntl(descriptor, F_SETFL, originalFlags) }

        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        let deadline = Date().addingTimeInterval(startupTimeout)
        while Date() < deadline {
            let count = buffer.withUnsafeMutableBytes {
                Darwin.read(descriptor, $0.baseAddress, $0.count)
            }
            if count > 0 {
                data.append(contentsOf: buffer.prefix(count))
                if let newline = data.firstIndex(of: 0x0A) {
                    guard newline <= 8 * 1024 else { throw BackendProcessError.invalidHandshake }
                    return Data(data[..<newline])
                }
                if data.count > 8 * 1024 { throw BackendProcessError.invalidHandshake }
            } else if count == 0 {
                throw BackendProcessError.backendExitedBeforeReady
            } else if errno != EAGAIN && errno != EINTR {
                throw BackendProcessError.backendExitedBeforeReady
            }
            try Task.checkCancellation()
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        throw BackendProcessError.handshakeTimedOut
    }

    private static func decodeHandshake(_ data: Data) throws -> BackendEndpoint {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(object.keys) == ["version", "port", "token", "pid"],
              let handshake = try? JSONDecoder().decode(ReadyHandshake.self, from: data),
              handshake.version == 1,
              (1...65535).contains(handshake.port),
              handshake.token.utf8.count >= 32,
              !handshake.token.contains(where: { $0.isWhitespace }),
              handshake.pid > 0 else {
            throw BackendProcessError.invalidHandshake
        }
        return BackendEndpoint(port: handshake.port, token: handshake.token, pid: handshake.pid)
    }

    private static func verifyHealth(_ endpoint: BackendEndpoint) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.timeoutIntervalForRequest = 5
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }

        let request = try endpoint.authorizedRequest(path: "/api/desktop/health")
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw BackendProcessError.healthCheckFailed
        }
        guard let response = response as? HTTPURLResponse, response.statusCode == 200,
              Self.isCompatibleHealth(data) else {
            throw BackendProcessError.incompatibleBackend
        }
    }

    static func isCompatibleHealth(_ data: Data) -> Bool {
        guard let health = try? JSONDecoder().decode(HealthResponse.self, from: data) else { return false }
        return health.status == "ok" && health.protocolVersion == 1
            && health.workspaceAPIVersion == 1 && !health.version.isEmpty
    }
}
