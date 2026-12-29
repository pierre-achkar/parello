import Foundation

public struct SelectedRewriteRequest: Encodable, Sendable {
    public let selectedText: String

    public init(selectedText: String) {
        self.selectedText = selectedText
    }

    private enum CodingKeys: String, CodingKey {
        case selectedText = "selected_text"
    }
}

public struct SelectedRewritePreview: Decodable, Equatable, Sendable {
    public let candidate: String
    public let transformID: String
    public let transformName: String
    public let model: String
    public let elapsedMS: Int

    public init(
        candidate: String,
        transformID: String,
        transformName: String,
        model: String,
        elapsedMS: Int
    ) {
        self.candidate = candidate
        self.transformID = transformID
        self.transformName = transformName
        self.model = model
        self.elapsedMS = elapsedMS
    }

    private enum CodingKeys: String, CodingKey {
        case candidate
        case transformID = "transform_id"
        case transformName = "transform_name"
        case model
        case elapsedMS = "elapsed_ms"
    }
}

public enum SelectedRewriteTransportError: Error, Equatable, LocalizedError, Sendable {
    /// The reason is a sentence for the person who asked for the rewrite.
    case failed(String)

    public static let unknownReason = "The rewrite did not finish. Try again."

    public var errorDescription: String? {
        switch self {
        case let .failed(reason): reason
        }
    }
}

public final class SelectedRewriteTransport {
    private let endpoint: BackendEndpoint
    private let session: URLSession

    public init(endpoint: BackendEndpoint, session: URLSession = .shared) {
        self.endpoint = endpoint
        self.session = session
    }

    public func preview(selectedText: String) async throws -> SelectedRewritePreview {
        var request = try endpoint.authorizedRequest(path: "/api/desktop/selected-rewrite/preview")
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(SelectedRewriteRequest(selectedText: selectedText))
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let reason = status == 503 ? try? JSONDecoder().decode([String: String].self, from: data)["detail"] : nil
            throw SelectedRewriteTransportError.failed(reason ?? SelectedRewriteTransportError.unknownReason)
        }
        return try JSONDecoder().decode(SelectedRewritePreview.self, from: data)
    }
}
