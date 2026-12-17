import Foundation

/// The grokbot HTTP API. Every method sends `Authorization: Bearer <token>`; the token is never logged.
public actor GrokbotClient {
    public nonisolated let baseURL: URL

    private let token: String
    private let session: URLSession

    /// - Parameter baseURL: e.g. `https://office.example.ts.net`; `/api` is appended to every request.
    /// - Parameter token: a session token, sent as a bearer credential.
    public init(baseURL: URL, token: String, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    // MARK: - auth

    /// `GET /api/auth/me`. Never 401: answers 200 `{ "user": User | null, "devLogin": Bool }`.
    public func me() async throws -> User? {
        let response: MeResponse = try await send(path: "/auth/me", method: "GET")
        return response.user
    }

    // MARK: - bots

    /// `GET /api/bots` -> `{ bots, live }`.
    public func bots() async throws -> BotsResponse {
        try await send(path: "/bots", method: "GET")
    }

    /// `GET /api/bots/:id/rows` -> `{ generation, rows }`; `beforeSeq` pages backwards.
    public func rows(botId: String, beforeSeq: Int? = nil, limit: Int = 200) async throws -> RowsResponse {
        var query = ""
        if let beforeSeq {
            query += "beforeSeq=\(beforeSeq)&"
        }
        query += "limit=\(limit)"
        return try await send(path: "/bots/\(Self.escaped(botId))/rows?\(query)", method: "GET")
    }

    /// `POST /api/bots/:id/messages` with `{ text }` -> `{ row }`.
    public func sendMessage(botId: String, text: String) async throws -> Row {
        struct Body: Encodable { let text: String }
        let response: MessageResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/messages",
            method: "POST",
            body: Body(text: text)
        )
        return response.row
    }

    // MARK: - approvals

    /// `GET /api/approvals/:id` -> `{ approval }`.
    public func approval(id: String) async throws -> Approval {
        let response: ApprovalResponse = try await send(path: "/approvals/\(Self.escaped(id))", method: "GET")
        return response.approval
    }

    /// `POST /api/approvals/:id` with `{ "decision": "allow" | "always" | "deny" }` -> `{ ok }`.
    public func decideApproval(id: String, decision: ApprovalDecision) async throws {
        let response: OkResponse = try await send(
            path: "/approvals/\(Self.escaped(id))",
            method: "POST",
            body: ApprovalDecisionRequest(decision: decision)
        )
        _ = response
    }

    // MARK: - tasks

    /// `GET /api/tasks` -> `{ tasks }`.
    public func tasks() async throws -> [TaskItem] {
        let response: TasksResponse = try await send(path: "/tasks", method: "GET")
        return response.tasks
    }

    /// `POST /api/tasks/:id/done` -> `{ ok }`.
    public func completeTask(id: String) async throws {
        let response: OkResponse = try await send(path: "/tasks/\(Self.escaped(id))/done", method: "POST")
        _ = response
    }

    /// `DELETE /api/tasks/:id` -> `{ ok }`.
    public func deleteTask(id: String) async throws {
        let response: OkResponse = try await send(path: "/tasks/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    /// `PATCH /api/tasks/:id/area` with `{ area }` ("work" | "personal" | null) -> `{ ok }`.
    public func setTaskArea(id: String, area: Area?) async throws {
        struct Body: Encodable {
            let area: Area?

            private enum CodingKeys: String, CodingKey { case area }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let area {
                    try container.encode(area, forKey: .area)
                } else {
                    try container.encodeNil(forKey: .area)
                }
            }
        }
        let response: OkResponse = try await send(
            path: "/tasks/\(Self.escaped(id))/area",
            method: "PATCH",
            body: Body(area: area)
        )
        _ = response
    }

    // MARK: - inbox

    /// `GET /api/inbox` -> `{ items }`; `status` defaults to "open".
    public func inbox(status: InboxStatus = .open) async throws -> [InboxItem] {
        let response: InboxResponse = try await send(path: "/inbox?status=\(status.rawValue)", method: "GET")
        return response.items
    }

    /// `PATCH /api/inbox/:id` with `{ status, snoozedUntil? }` -> `{ item }`.
    public func updateInboxItem(id: String, status: InboxStatus, snoozedUntil: Int? = nil) async throws -> InboxItem {
        let response: InboxUpdateResponse = try await send(
            path: "/inbox/\(Self.escaped(id))",
            method: "PATCH",
            body: InboxUpdate(status: status, snoozedUntil: snoozedUntil)
        )
        return response.item
    }

    /// `PATCH /api/inbox/:id/area` with `{ area }` ("work" | "personal" | null) -> `{ ok }`.
    public func setInboxItemArea(id: String, area: Area?) async throws {
        struct Body: Encodable {
            let area: Area?

            private enum CodingKeys: String, CodingKey { case area }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let area {
                    try container.encode(area, forKey: .area)
                } else {
                    try container.encodeNil(forKey: .area)
                }
            }
        }
        let response: OkResponse = try await send(
            path: "/inbox/\(Self.escaped(id))/area",
            method: "PATCH",
            body: Body(area: area)
        )
        _ = response
    }

    // MARK: - request building

    /// Builds the URLRequest for a route without sending it. The bearer token is attached.
    public nonisolated func makeRequest(path: String, method: String, body: (any Encodable & Sendable)? = nil) throws -> URLRequest {
        let url = url(for: path)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            do {
                request.httpBody = try JSONEncoder().encode(body)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            } catch {
                throw GrokbotError.transport("Could not encode request body")
            }
        }
        return request
    }

    /// `baseURL` + `/api` + `path`, with the path segment percent-escaped.
    private nonisolated func url(for path: String) -> URL {
        var urlString = baseURL.absoluteString
        if urlString.hasSuffix("/") { urlString.removeLast() }
        urlString += "/api"
        if !path.hasPrefix("/") { urlString += "/" }
        urlString += path
        return URL(string: urlString) ?? baseURL
    }

    // MARK: - sending

    private func send<Response: Decodable & Sendable>(path: String, method: String, body: (any Encodable & Sendable)? = nil) async throws -> Response {
        let request = try makeRequest(path: path, method: method, body: body)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw GrokbotError.transport(String(describing: error))
        }
        guard let http = response as? HTTPURLResponse else {
            throw GrokbotError.transport("Not an HTTP response")
        }
        switch http.statusCode {
        case 200...299:
            break
        case 401:
            throw GrokbotError.unauthorized
        case 404:
            throw GrokbotError.notFound
        case 409:
            throw GrokbotError.conflict(Self.errorMessage(from: data) ?? "Conflict")
        default:
            throw GrokbotError.server(http.statusCode, Self.errorMessage(from: data) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
        }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw GrokbotError.decoding(String(describing: error))
        }
    }

    /// The server's `{ "error": "..." }` message, when the body carries one.
    private static func errorMessage(from data: Data) -> String? {
        struct ErrorBody: Decodable { let error: String }
        return try? JSONDecoder().decode(ErrorBody.self, from: data).error
    }

    /// Percent-encodes a path segment (bot ids, task ids, approval ids, inbox item ids).
    private static func escaped(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
    }
}
