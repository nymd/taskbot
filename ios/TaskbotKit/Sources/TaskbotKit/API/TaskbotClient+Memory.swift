import Foundation

extension TaskbotClient {
    /// `GET /api/shared-memory` -> `{ items }`.
    public func memories() async throws -> [SharedMemory] {
        let response: MemoryResponse = try await send(path: "/shared-memory", method: "GET")
        return response.items
    }

    /// `POST /api/shared-memory` with `{ kind, subject, text }` -> `{ item }`.
    public func createMemory(kind: MemoryKind, subject: String, text: String) async throws -> SharedMemory {
        struct Body: Encodable, Sendable {
            let kind: MemoryKind
            let subject: String
            let text: String
        }
        let response: MemoryItemResponse = try await send(
            path: "/shared-memory",
            method: "POST",
            body: Body(kind: kind, subject: subject, text: text)
        )
        return response.item
    }

    /// `PATCH /api/shared-memory/:id` with the patch's fields (only the ones set) -> `{ item }`.
    public func updateMemory(id: String, patch: SharedMemoryPatch) async throws -> SharedMemory {
        let response: MemoryItemResponse = try await send(
            path: "/shared-memory/\(Self.escaped(id))",
            method: "PATCH",
            body: patch
        )
        return response.item
    }

    /// `DELETE /api/shared-memory/:id` -> `{ ok }`.
    public func deleteMemory(id: String) async throws {
        let response: OkResponse = try await send(path: "/shared-memory/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }
}
