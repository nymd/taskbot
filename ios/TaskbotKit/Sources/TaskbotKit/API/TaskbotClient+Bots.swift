import Foundation

extension TaskbotClient {
    // MARK: - bots

    /// `POST /api/bots` with `{ name, avatarShape, avatarColor, mode }` -> `{ bot }`.
    public func createBot(name: String, avatarShape: AvatarShape, avatarColor: AvatarColor, mode: BotMode) async throws -> Bot {
        struct Body: Encodable {
            let name: String
            let avatarShape: AvatarShape
            let avatarColor: AvatarColor
            let mode: BotMode
        }
        let response: BotEnvelope = try await send(
            path: "/bots",
            method: "POST",
            body: Body(name: name, avatarShape: avatarShape, avatarColor: avatarColor, mode: mode)
        )
        return response.bot
    }

    /// `PATCH /api/bots/:id` with only the changed fields -> `{ bot }`.
    public func updateBot(id: String, patch: BotPatch) async throws -> Bot {
        let response: BotEnvelope = try await send(
            path: "/bots/\(Self.escaped(id))",
            method: "PATCH",
            body: patch
        )
        return response.bot
    }

    /// `DELETE /api/bots/:id` -> `{ ok }`. The server deletes the primary bot too; the UI refuses.
    public func deleteBot(id: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    /// `POST /api/bots/:id/primary` -> `{ ok }`.
    public func makeBotPrimary(id: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(id))/primary", method: "POST")
        _ = response
    }

    // MARK: - settings, memories, skills

    /// `GET /api/bots/:id/settings` -> the settings bundle (memories, skills; routines ignored).
    public func botSettings(id: String) async throws -> BotSettingsResponse {
        try await send(path: "/bots/\(Self.escaped(id))/settings", method: "GET")
    }

    /// `DELETE /api/memories/:id` -> `{ ok }`.
    public func deleteBotMemory(id: String) async throws {
        let response: OkResponse = try await send(path: "/memories/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    /// `POST /api/bots/:id/skills` with `{ name, description, body }` -> `{ skill }`.
    public func createBotSkill(id: String, name: String, description: String, body: String) async throws -> BotSkill {
        struct Body: Encodable {
            let name: String
            let description: String
            let body: String
        }
        let response: BotSkillEnvelope = try await send(
            path: "/bots/\(Self.escaped(id))/skills",
            method: "POST",
            body: Body(name: name, description: description, body: body)
        )
        return response.skill
    }

    /// `PATCH /api/skills/:id` with `{ name, description, body }` -> `{ skill }`.
    public func updateBotSkill(id: String, name: String, description: String, body: String) async throws -> BotSkill {
        struct Body: Encodable {
            let name: String
            let description: String
            let body: String
        }
        let response: BotSkillEnvelope = try await send(
            path: "/skills/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(name: name, description: description, body: body)
        )
        return response.skill
    }

    /// `DELETE /api/skills/:id` -> `{ ok }`.
    public func deleteBotSkill(id: String) async throws {
        let response: OkResponse = try await send(path: "/skills/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - files

    /// `GET /api/bots/:id/files?path=...&wake=1` -> the listing. Waking can take up to 180 s,
    /// so the wake call gets a 200 s timeout.
    public func botFiles(id: String, path: String = "", wake: Bool = false) async throws -> BotFileListing {
        let query = "path=\(Self.escapedQuery(path))" + (wake ? "&wake=1" : "")
        return try await send(
            path: "/bots/\(Self.escaped(id))/files?\(query)",
            method: "GET",
            timeout: wake ? 200 : nil
        )
    }

    /// `POST /api/bots/:id/files/download` with `{ path }` -> `{ url }`. The server exports the
    /// file and wakes the computer, so this also gets the long timeout.
    public func downloadBotFile(id: String, path: String) async throws -> String {
        struct Body: Encodable { let path: String }
        let response: BotDownloadResponse = try await send(
            path: "/bots/\(Self.escaped(id))/files/download",
            method: "POST",
            body: Body(path: path),
            timeout: 200
        )
        return response.url
    }

    // MARK: - download helpers

    /// True when the URL points at `baseURL`'s server: same scheme, host and port (defaulted).
    static func isSameServer(_ url: URL, baseURL: URL) -> Bool {
        guard url.scheme?.lowercased() == baseURL.scheme?.lowercased(),
              url.host?.lowercased() == baseURL.host?.lowercased() else { return false }
        let port = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)
        let basePort = baseURL.port ?? (baseURL.scheme?.lowercased() == "https" ? 443 : 80)
        return port == basePort
    }

    /// The attachment file name from an RFC 6266 `Content-Disposition` header. Only the last
    /// path component is kept; `.` and `..` are rejected.
    static func fileName(from contentDisposition: String?) -> String? {
        guard let contentDisposition else { return nil }
        var candidate: String?
        if let range = contentDisposition.range(of: "filename*=UTF-8''", options: .caseInsensitive) {
            let encoded = contentDisposition[range.upperBound...].trimmingCharacters(in: CharacterSet(charactersIn: " \t;"))
            if let decoded = encoded.removingPercentEncoding, !decoded.isEmpty {
                candidate = decoded
            }
        }
        if candidate == nil, let range = contentDisposition.range(of: "filename=\"", options: .caseInsensitive) {
            let rest = contentDisposition[range.upperBound...]
            if let end = rest.firstIndex(of: "\""), end > rest.startIndex {
                candidate = String(rest[rest.startIndex..<end])
            }
        }
        guard var name = candidate, !name.isEmpty else { return nil }
        name = name.replacingOccurrences(of: "\\", with: "/")
        if let slash = name.lastIndex(of: "/") {
            name = String(name[name.index(after: slash)...])
        }
        if name == "." || name == ".." { return nil }
        return name
    }

    /// Percent-encodes a query value (paths, file names).
    static func escapedQuery(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
