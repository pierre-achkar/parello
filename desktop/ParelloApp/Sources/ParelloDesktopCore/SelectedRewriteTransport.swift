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
    case previewUnavailable

    public var errorDescription: String? {
        "The local rewrite preview is unavailable."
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
        guard let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            throw SelectedRewriteTransportError.previewUnavailable
        }
        return try JSONDecoder().decode(SelectedRewritePreview.self, from: data)
    }
}
