import Foundation

extension TaskbotClient {
    /// `GET /api/deliverables` -> `{ items }`.
    public func documents() async throws -> [DeliverableSummary] {
        let response: DocumentsResponse = try await send(path: "/deliverables", method: "GET")
        return response.items
    }

    /// `GET /api/deliverables/:id` -> `{ item, versions }`.
    public func document(id: String) async throws -> DeliverableDetailResponse {
        try await send(path: "/deliverables/\(Self.escaped(id))", method: "GET")
    }

    /// `POST /api/deliverables/:id/versions/:version/accept` -> `{ ok }`.
    public func acceptDocumentVersion(id: String, version: Int) async throws {
        let response: OkResponse = try await send(
            path: "/deliverables/\(Self.escaped(id))/versions/\(version)/accept",
            method: "POST"
        )
        _ = response
    }

    /// `DELETE /api/deliverables/:id` -> `{ ok }`. Deletes the whole document.
    public func deleteDocument(id: String) async throws {
        let response: OkResponse = try await send(path: "/deliverables/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }
}
