import Foundation

/// Search, past conversations, group chats, channel edit and login waits.
extension TaskbotClient {
    // MARK: - conversations

    /// `GET /api/bots/:id/conversations` -> `{ conversations }`.
    public func conversations(botId: String) async throws -> [ConversationSummary] {
        let response: ConversationsResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/conversations",
            method: "GET"
        )
        return response.conversations
    }

    /// `POST /api/bots/:id/conversations/:generation/open` -> `{ ok, generation }`.
    /// - Throws: `.notFound` when the bot or the generation is gone; `.conflict(_)` with the
    /// server's message when the bot is busy, has a pending card or approval, or is on a call.
    public func openConversation(botId: String, generation: Int) async throws -> Int {
        let response: OpenConversationResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/conversations/\(generation)/open",
            method: "POST"
        )
        return response.generation
    }

    /// `DELETE /api/bots/:id/conversations/:generation` -> `{ ok }`.
    /// - Throws: `.conflict(_)` when the generation is the open one; `.notFound` when it is gone.
    public func deleteConversation(botId: String, generation: Int) async throws {
        let response: OkResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/conversations/\(generation)",
            method: "DELETE"
        )
        _ = response
    }

    // MARK: - groups

    /// `GET /api/rooms/:id/members` -> `{ members }`.
    public func roomMembers(roomId: String) async throws -> [RoomMember] {
        let response: RoomMembersResponse = try await send(path: "/rooms/\(Self.escaped(roomId))/members", method: "GET")
        return response.members
    }

    /// `POST /api/rooms` with `{ name, botIds }` -> `{ id }`. Needs a name and at least two Bots.
    public func createRoom(name: String, botIds: [String]) async throws -> String {
        struct Body: Encodable {
            let name: String
            let botIds: [String]
        }
        let response: CreateRoomResponse = try await send(
            path: "/rooms",
            method: "POST",
            body: Body(name: name, botIds: botIds)
        )
        return response.id
    }

    /// `PUT /api/rooms/:id/members` with `{ botIds }` -> `{ ok, members }`.
    public func setRoomMembers(roomId: String, botIds: [String]) async throws -> [String] {
        struct Body: Encodable {
            let botIds: [String]
        }
        let response: SetRoomMembersResponse = try await send(
            path: "/rooms/\(Self.escaped(roomId))/members",
            method: "PUT",
            body: Body(botIds: botIds)
        )
        return response.members
    }

    /// `DELETE /api/bots/:id` -> `{ ok }`. Deletes a group chat; `deleteBot` belongs to another task.
    public func deleteGroup(id: String) async throws {
        let response: OkResponse = try await send(path: "/bots/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - channel edit

    /// `PATCH /api/channels/:id` with `{ name, color, purpose }` -> `{ channel }`. Never sends an icon.
    public func updateChannel(id: String, name: String, color: String, purpose: String) async throws -> Channel {
        struct Body: Encodable {
            let name: String
            let color: String
            let purpose: String
        }
        let response: ChannelResponse = try await send(
            path: "/channels/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(name: name, color: color, purpose: purpose)
        )
        return response.channel
    }

    // MARK: - login waits

    /// `POST /api/login-waits/:id/done` -> `{ ok }`.
    /// - Throws: `.notFound` when the wait is gone; `.conflict(_)` when it is no longer open.
    public func loginWaitDone(waitId: String) async throws {
        let response: OkResponse = try await send(path: "/login-waits/\(Self.escaped(waitId))/done", method: "POST")
        _ = response
    }

    /// `POST /api/login-waits/:id/cancel` -> `{ ok }`.
    /// - Throws: `.notFound` when the wait is gone; `.conflict(_)` when it is no longer open.
    public func loginWaitCancel(waitId: String) async throws {
        let response: OkResponse = try await send(path: "/login-waits/\(Self.escaped(waitId))/cancel", method: "POST")
        _ = response
    }
}