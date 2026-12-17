import Foundation

extension TaskbotClient {
    // MARK: - objectives

    /// `GET /api/objectives` -> `{ objectives }`.
    public func objectives() async throws -> [Objective] {
        let response: ObjectivesResponse = try await send(path: "/objectives", method: "GET")
        return response.objectives
    }

    /// `PATCH /api/objectives/:id` with `{ status }` (active | paused | canceled) -> `{ objective }`.
    /// - Throws: `.server(400, _)` when reactivating a done or canceled objective.
    /// Only these three values are ever sent back.
    public enum ObjectiveUpdateStatus: String, Codable, Sendable, Hashable {
        case active
        case paused
        case canceled
    }

    public func setObjectiveStatus(id: String, status: ObjectiveUpdateStatus) async throws -> Objective {
        struct Body: Encodable { let status: ObjectiveUpdateStatus }
        let response: ObjectiveEnvelope = try await send(
            path: "/objectives/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(status: status)
        )
        return response.objective
    }

    /// `DELETE /api/objectives/:id` -> `{ ok }`.
    public func deleteObjective(id: String) async throws {
        let response: OkResponse = try await send(path: "/objectives/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - commitments

    /// `GET /api/commitments` -> `{ items }`.
    public func commitments() async throws -> [Commitment] {
        let response: CommitmentsResponse = try await send(path: "/commitments", method: "GET")
        return response.items
    }

    /// `POST /api/commitments` with `{ direction, counterparty, summary, dueAt }` -> `{ item }`.
    /// `dueAt` is sent as null when absent.
    public func createCommitment(direction: CommitmentDirection, counterparty: String, summary: String, dueAt: Int? = nil) async throws -> Commitment {
        struct Body: Encodable {
            let direction: CommitmentDirection
            let counterparty: String
            let summary: String
            let dueAt: Int?

            private enum CodingKeys: String, CodingKey {
                case direction
                case counterparty
                case summary
                case dueAt
            }

            func encode(to encoder: any Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(direction, forKey: .direction)
                try c.encode(counterparty, forKey: .counterparty)
                try c.encode(summary, forKey: .summary)
                if let dueAt {
                    try c.encode(dueAt, forKey: .dueAt)
                } else {
                    try c.encodeNil(forKey: .dueAt)
                }
            }
        }
        let response: CommitmentEnvelope = try await send(
            path: "/commitments",
            method: "POST",
            body: Body(direction: direction, counterparty: counterparty, summary: summary, dueAt: dueAt)
        )
        return response.item
    }

    /// `PATCH /api/commitments/:id` with `{ status }` -> `{ item }`. `.unknown` is a decoding
    /// fallback, not a real status: it is refused instead of sent to the server.
    public func setCommitmentStatus(id: String, status: CommitmentStatus) async throws -> Commitment {
        guard status != .unknown else {
            throw TaskbotError.transport("Cannot set an unknown commitment status.")
        }
        struct Body: Encodable { let status: CommitmentStatus }
        let response: CommitmentEnvelope = try await send(
            path: "/commitments/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(status: status)
        )
        return response.item
    }

    /// `DELETE /api/commitments/:id` -> `{ ok }`.
    public func deleteCommitment(id: String) async throws {
        let response: OkResponse = try await send(path: "/commitments/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - delegations

    /// `GET /api/delegations` -> `{ items }`.
    public func delegations() async throws -> [Delegation] {
        let response: DelegationsResponse = try await send(path: "/delegations", method: "GET")
        return response.items
    }

    /// `POST /api/delegations/:id/accept` -> `{ item }`. Only in status `review`, else 409.
    public func acceptDelegation(id: String) async throws -> Delegation {
        let response: DelegationEnvelope = try await send(
            path: "/delegations/\(Self.escaped(id))/accept",
            method: "POST"
        )
        return response.item
    }

    /// `POST /api/delegations/:id/reject` -> `{ item }`. Only in status `review`, else 409.
    public func rejectDelegation(id: String) async throws -> Delegation {
        let response: DelegationEnvelope = try await send(
            path: "/delegations/\(Self.escaped(id))/reject",
            method: "POST"
        )
        return response.item
    }

    /// `POST /api/delegations/:id/cancel` -> `{ item }`. Only for `running`; the kill may fail with 502.
    public func cancelDelegation(id: String) async throws -> Delegation {
        let response: DelegationEnvelope = try await send(
            path: "/delegations/\(Self.escaped(id))/cancel",
            method: "POST"
        )
        return response.item
    }
}