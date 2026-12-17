import Foundation

/// `POST /api/files` and `GET /api/files/:id` wrap the file in `{ file }`.
public struct FileEnvelope: Codable, Sendable, Hashable, Equatable {
    public let file: Attachment

    public init(file: Attachment) {
        self.file = file
    }
}

/// The taskbot HTTP API. Every method sends `Authorization: Bearer <token>`; the token is never logged.
public actor TaskbotClient {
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

    /// `POST /api/bots/:id/messages` with `{ text, fileIds? }` -> `{ row }`. At most 10 file ids;
    /// the text may be empty when a file is attached.
    /// - Throws: `.conflict(_)` while an attached file is still `processing`; nothing is written then.
    public func sendMessage(botId: String, text: String, fileIds: [String] = []) async throws -> Row {
        struct Body: Encodable {
            let text: String
            let fileIds: [String]?

            private enum CodingKeys: String, CodingKey {
                case text
                case fileIds
            }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(text, forKey: .text)
                if let fileIds {
                    try container.encode(fileIds, forKey: .fileIds)
                } else {
                    try container.encodeNil(forKey: .fileIds)
                }
            }
        }
        let response: MessageResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/messages",
            method: "POST",
            body: Body(text: text, fileIds: fileIds.isEmpty ? nil : fileIds)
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

    /// `POST /api/tasks` with `{ title }` -> `{ task }`.
    public func createTask(title: String) async throws -> TaskItem {
        struct Body: Encodable { let title: String }
        let response: TaskEnvelope = try await send(path: "/tasks", method: "POST", body: Body(title: title))
        return response.task
    }

    /// `POST /api/tasks/:id/start` -> `{ task }`.
    public func startTask(id: String) async throws -> TaskItem {
        let response: TaskEnvelope = try await send(path: "/tasks/\(Self.escaped(id))/start", method: "POST")
        return response.task
    }

    /// `POST /api/tasks/:id/reply` with `{ text, fileIds? }` -> `{ task }`. At most 10 file ids;
    /// the text may be empty when a file is attached.
    /// - Throws: `.conflict(_)` while an attached file is still `processing`; nothing is written then.
    public func replyTask(id: String, text: String, fileIds: [String] = []) async throws -> TaskItem {
        struct Body: Encodable {
            let text: String
            let fileIds: [String]?

            private enum CodingKeys: String, CodingKey {
                case text
                case fileIds
            }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(text, forKey: .text)
                if let fileIds {
                    try container.encode(fileIds, forKey: .fileIds)
                } else {
                    try container.encodeNil(forKey: .fileIds)
                }
            }
        }
        let response: TaskEnvelope = try await send(
            path: "/tasks/\(Self.escaped(id))/reply",
            method: "POST",
            body: Body(text: text, fileIds: fileIds.isEmpty ? nil : fileIds)
        )
        return response.task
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

    /// `GET /api/tasks/:id/drafts` -> `{ drafts }` (discarded rows included).
    public func drafts(taskId: String) async throws -> [TaskDraft] {
        let response: DraftsResponse = try await send(path: "/tasks/\(Self.escaped(taskId))/drafts", method: "GET")
        return response.drafts
    }

    /// `PATCH /api/task-drafts/:id` with `{ rev, to, cc, bcc, subject, body, account? }` -> `{ draft }`.
    public func updateDraft(
        id: String,
        rev: Int,
        to: [String],
        cc: [String],
        bcc: [String],
        subject: String,
        body: String,
        account: String? = nil
    ) async throws -> TaskDraft {
        struct Body: Encodable {
            let rev: Int
            let to: [String]
            let cc: [String]
            let bcc: [String]
            let subject: String
            let body: String
            let account: String?

            private enum CodingKeys: String, CodingKey {
                case rev, to, cc, bcc, subject, body, account
            }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(rev, forKey: .rev)
                try container.encode(to, forKey: .to)
                try container.encode(cc, forKey: .cc)
                try container.encode(bcc, forKey: .bcc)
                try container.encode(subject, forKey: .subject)
                try container.encode(body, forKey: .body)
                if let account {
                    try container.encode(account, forKey: .account)
                }
            }
        }
        let response: TaskDraftResponse = try await send(
            path: "/task-drafts/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(rev: rev, to: to, cc: cc, bcc: bcc, subject: subject, body: body, account: account)
        )
        return response.draft
    }

    /// `POST /api/task-drafts/:id/discard` with `{ rev }` -> `{ draft }`.
    public func discardDraft(id: String, rev: Int) async throws -> TaskDraft {
        struct Body: Encodable { let rev: Int }
        let response: TaskDraftResponse = try await send(
            path: "/task-drafts/\(Self.escaped(id))/discard",
            method: "POST",
            body: Body(rev: rev)
        )
        return response.draft
    }

    /// `POST /api/task-drafts/:id/send` with `{ rev, attempt, accountId, checkedSent? }` -> `{ draft }`.
    public func sendDraft(id: String, rev: Int, attempt: Int, accountId: String? = nil, checkedSent: Bool = false) async throws -> TaskDraft {
        struct Body: Encodable {
            let rev: Int
            let attempt: Int
            let accountId: String?
            let checkedSent: Bool

            private enum CodingKeys: String, CodingKey {
                case rev, attempt, accountId, checkedSent
            }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(rev, forKey: .rev)
                try container.encode(attempt, forKey: .attempt)
                if let accountId {
                    try container.encode(accountId, forKey: .accountId)
                } else {
                    try container.encodeNil(forKey: .accountId)
                }
                if checkedSent {
                    try container.encode(checkedSent, forKey: .checkedSent)
                }
            }
        }
        // The server's own send deadline is 60 s, so the session default would time out first;
        // give this call 90 s.
        let response: TaskDraftResponse = try await send(
            path: "/task-drafts/\(Self.escaped(id))/send",
            method: "POST",
            body: Body(rev: rev, attempt: attempt, accountId: accountId, checkedSent: checkedSent),
            timeout: 90
        )
        return response.draft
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

    // MARK: - channels

    /// `GET /api/channels` -> `{ channels }`.
    public func channels() async throws -> [Channel] {
        let response: ChannelsResponse = try await send(path: "/channels", method: "GET")
        return response.channels
    }

    /// `POST /api/channels` with `{ name, icon, color, purpose }` -> `{ channel }`.
    public func createChannel(name: String, icon: String, color: String, purpose: String = "") async throws -> Channel {
        struct Body: Encodable {
            let name: String
            let icon: String
            let color: String
            let purpose: String
        }
        let response: ChannelResponse = try await send(
            path: "/channels",
            method: "POST",
            body: Body(name: name, icon: icon, color: color, purpose: purpose)
        )
        return response.channel
    }

    /// `PATCH /api/channels/:id` with `{ name }` -> `{ channel }`.
    public func renameChannel(id: String, name: String) async throws -> Channel {
        struct Body: Encodable { let name: String }
        let response: ChannelResponse = try await send(
            path: "/channels/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(name: name)
        )
        return response.channel
    }

    /// `DELETE /api/channels/:id` -> `{ ok }`.
    public func deleteChannel(id: String) async throws {
        let response: OkResponse = try await send(path: "/channels/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    /// `POST /api/channels/:id/greeting` with `{ choice }` -> `{ channel }`.
    public func channelGreeting(id: String, choice: GreetingChoice) async throws -> Channel {
        struct Body: Encodable { let choice: GreetingChoice }
        let response: ChannelResponse = try await send(
            path: "/channels/\(Self.escaped(id))/greeting",
            method: "POST",
            body: Body(choice: choice)
        )
        return response.channel
    }

    /// `POST /api/bots/:id/read` -> `{ ok }`.
    public func markRead(botId: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(botId))/read", method: "POST")
        _ = response
    }

    // MARK: - chat

    /// `POST /api/bots/:id/interrupt` -> `{ ok }`. Stops a running turn.
    public func interrupt(botId: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(botId))/interrupt", method: "POST")
        _ = response
    }

    /// `POST /api/bots/:id/cards/:seq/answer` with `{ "answer": String }` -> `{ ok }`.
    /// - Throws: `.server(400, _)` if the row is not a question card; `.conflict(_)` if the bot's own work is paused.
    public func answerQuestion(botId: String, seq: Int, answer: String) async throws {
        struct Body: Encodable { let answer: String }
        let response: OkResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/cards/\(seq)/answer",
            method: "POST",
            body: Body(answer: answer)
        )
        _ = response
    }

    /// `POST /api/bots/:id/cards/:seq/dismiss` -> `{ ok }`.
    public func dismissCard(botId: String, seq: Int) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(botId))/cards/\(seq)/dismiss", method: "POST")
        _ = response
    }

    /// `POST /api/bots/:id/fresh` -> `{ ok }`.
    public func freshConversation(botId: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(botId))/fresh", method: "POST")
        _ = response
    }

    // MARK: - devices

    /// The APNs environment a device registration targets.
    public enum ApnsEnvironment: String, Codable, Sendable, Hashable {
        case sandbox
        case production
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    /// `PUT /api/devices/me/apns` with `{ token, environment }` -> `{ ok }`.
    public func registerApns(token: String, environment: ApnsEnvironment) async throws {
        struct Body: Encodable {
            let token: String
            let environment: ApnsEnvironment
        }
        let response: OkResponse = try await send(
            path: "/devices/me/apns",
            method: "PUT",
            body: Body(token: token, environment: environment)
        )
        _ = response
    }

    /// `DELETE /api/devices/me` -> `{ ok }`.
    public func revokeSelf() async throws {
        let response: OkResponse = try await send(path: "/devices/me", method: "DELETE")
        _ = response
    }

    /// Exchanges a pairing code for a session token. Unauthenticated: this is the one call
    /// that does not carry the bearer credential.
    /// - Returns: the session token, on 200 `{ "token": "..." }`.
    public static func pair(baseURL: URL, code: String, name: String, session: URLSession = .shared) async throws -> String {
        var urlString = baseURL.absoluteString
        if urlString.hasSuffix("/") { urlString.removeLast() }
        urlString += "/api/devices/pair"
        guard let url = URL(string: urlString) else {
            throw TaskbotError.transport("Could not build the pairing URL")
        }
        struct Body: Encodable {
            let code: String
            let name: String
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        do {
            request.httpBody = try JSONEncoder().encode(Body(code: code, name: name))
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } catch {
            throw TaskbotError.transport("Could not encode request body")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if Self.wasCancelled(error) || Task.isCancelled {
                throw CancellationError()
            }
            throw TaskbotError.transport("Could not reach the server.")
        }
        guard let http = response as? HTTPURLResponse else {
            throw TaskbotError.transport("Not an HTTP response")
        }
        switch http.statusCode {
        case 200...299:
            break
        case 401:
            throw TaskbotError.unauthorized
        case 404:
            throw TaskbotError.notFound
        case 409:
            throw TaskbotError.conflict(Self.errorMessage(from: data) ?? "Conflict")
        default:
            throw TaskbotError.server(http.statusCode, Self.errorMessage(from: data) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
        }
        struct TokenResponse: Decodable { let token: String }
        do {
            return try JSONDecoder().decode(TokenResponse.self, from: data).token
        } catch {
            throw TaskbotError.decoding("The server sent an unexpected reply.")
        }
    }

    // MARK: - bot file download

    /// Fetches the bytes of a downloaded bot file and returns them with a file name.
    /// - The bearer token is sent only when the URL's scheme, host and port all equal `baseURL`'s
    ///   (a relative URL qualifies); an absolute URL on another host gets a plain request.
    /// - `wake=1`-backed links can still take a while, so the timeout is 200 s.
    public func fetchBotFileBytes(from urlString: String) async throws -> (data: Data, fileName: String) {
        // The server's relative links already carry `/api` (`/api/desktop-files/<token>`), so a
        // relative URL is used as-is; only an absolute URL is fetched untouched.
        let downloadURL: URL
        if let absolute = URL(string: urlString), absolute.scheme != nil, absolute.host != nil {
            downloadURL = absolute
        } else {
            let path = urlString.hasPrefix("/") ? String(urlString.dropFirst()) : urlString
            let cleaned = path.hasPrefix("api/") ? String(path.dropFirst("api/".count)) : path
            let base = baseURL.absoluteString.hasSuffix("/") ? String(baseURL.absoluteString.dropLast()) : baseURL.absoluteString
            // A bare `api` (no trailing slash) still hits the desktop-files route.
            let suffix = cleaned.isEmpty || cleaned == "api" ? "" : "/" + cleaned
            downloadURL = URL(string: base + "/api" + suffix) ?? baseURL
        }
        var request = URLRequest(url: downloadURL)
        request.httpMethod = "GET"
        request.timeoutInterval = 200
        if Self.isSameServer(downloadURL, baseURL: baseURL) {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if Self.wasCancelled(error) || Task.isCancelled {
                throw CancellationError()
            }
            throw TaskbotError.transport("Could not reach the server.")
        }
        guard let http = response as? HTTPURLResponse else {
            throw TaskbotError.transport("Not an HTTP response")
        }
        guard (200...299).contains(http.statusCode) else {
            if http.statusCode == 401, Self.isSameServer(downloadURL, baseURL: baseURL) {
                throw TaskbotError.unauthorized
            }
            throw TaskbotError.server(http.statusCode, Self.errorMessage(from: data) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
        }
        let fileName = Self.fileName(from: http.value(forHTTPHeaderField: "Content-Disposition")) ?? downloadURL.lastPathComponent
        return (data, fileName.isEmpty ? "download" : fileName)
    }

    // MARK: - files

    /// The upload size cap the server enforces (25 MB); over it the server answers 413.
    public static let maxUploadBytes = 25 * 1024 * 1024

    /// `POST /api/files` multipart with the `file` part -> `{ file }`; status `processing` on success.
    /// - Throws: `.server(413, _)` over 25 MB, `.server(400, _)` on an empty file.
    public func uploadFile(data: Data, fileName: String, mime: String) async throws -> Attachment {
        let boundary = "TaskbotUpload-\(UUID().uuidString)"
        var request = try makeRequest(path: "/files", method: "POST", timeout: 120)
        // A quoted, CR or LF character in the file name would break the part header.
        let safeName = fileName.replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
        var body = Data()
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\n".data(using: .utf8)!)
        body.append("Content-Type: \(mime)\r\n\r\n".data(using: .utf8)!)
        body.append(data)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let response: FileEnvelope = try await perform(request)
        return response.file
    }

    /// `GET /api/files/:id` -> `{ file }`.
    public func file(id: String) async throws -> Attachment {
        let response: FileEnvelope = try await send(path: "/files/\(Self.escaped(id))", method: "GET")
        return response.file
    }

    /// `DELETE /api/files/:id` -> `{ ok }`. Deletes the file even when it was already sent.
    public func deleteFile(id: String) async throws {
        let response: OkResponse = try await send(path: "/files/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - request building

    /// Builds the URLRequest for a route without sending it. The bearer token is attached.
    /// - Parameter timeout: sets `request.timeoutInterval`; nil keeps the session default.
    public nonisolated func makeRequest(path: String, method: String, body: (any Encodable & Sendable)? = nil, timeout: TimeInterval? = nil) throws -> URLRequest {
        let url = url(for: path)
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let timeout {
            request.timeoutInterval = timeout
        }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            do {
                request.httpBody = try JSONEncoder().encode(body)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            } catch {
                throw TaskbotError.transport("Could not encode request body")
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

    func send<Response: Decodable & Sendable>(path: String, method: String, body: (any Encodable & Sendable)? = nil, timeout: TimeInterval? = nil) async throws -> Response {
        let request = try makeRequest(path: path, method: method, body: body, timeout: timeout)
        return try await perform(request)
    }

    /// Sends an already-built request: the same status mapping and cancellation handling every
    /// route shares, so uploads and plain calls fail identically.
    private func perform<Response: Decodable & Sendable>(_ request: URLRequest) async throws -> Response {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if Self.wasCancelled(error) || Task.isCancelled {
                throw CancellationError()
            }
            throw TaskbotError.transport("Could not reach the server.")
        }
        guard let http = response as? HTTPURLResponse else {
            throw TaskbotError.transport("Not an HTTP response")
        }
        switch http.statusCode {
        case 200...299:
            break
        case 401:
            throw TaskbotError.unauthorized
        case 404:
            throw TaskbotError.notFound
        case 409:
            throw TaskbotError.conflict(Self.errorMessage(from: data) ?? "Conflict")
        default:
            throw TaskbotError.server(http.statusCode, Self.errorMessage(from: data) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
        }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw TaskbotError.decoding("The server sent an unexpected reply.")
        }
    }

    /// True when a `URLSession` failure means the request was cancelled: the caller asked for it,
    /// so it surfaces as `CancellationError`, not as a transport failure.
    private static func wasCancelled(_ error: any Error) -> Bool {
        if error is CancellationError { return true }
        if let urlError = error as? URLError, urlError.code == .cancelled { return true }
        return false
    }

    /// The server's `{ "error": "..." }` message, when the body carries one.
    private static func errorMessage(from data: Data) -> String? {
        struct ErrorBody: Decodable { let error: String }
        return try? JSONDecoder().decode(ErrorBody.self, from: data).error
    }

    /// Percent-encodes a path segment (bot ids, task ids, approval ids, inbox item ids).
    static func escaped(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
    }
}
