import Foundation
import Testing

@testable import TaskbotKit

/// Search, conversations, groups, channel edit and login waits: request building, error mapping
/// and decoding. Members of the shared `.serialized` `StubbedTests` suite.
extension StubbedTests {
    // Built from server/src/conversations.ts: generation, title (nullable until an LLM title is
    // stored), fallbackTitle, lastActivityAt, messageCount, current.
    private static let conversationJSON = #"{"generation":3,"title":"Trip planning","fallbackTitle":"Book flights","lastActivityAt":1734600000000,"messageCount":12,"current":false}"#

    private static let untitledConversationJSON = #"{"generation":2,"title":null,"fallbackTitle":"New conversation","lastActivityAt":1734500000000,"messageCount":0,"current":true}"#

    // Built from server/src/routes-rooms.ts GET /:id/members.
    private static let roomMemberJSON = #"{"id":"bot_1","name":"Taskbot","label":"primary","avatarShape":"blob","avatarColor":"black"}"#

    @Test func searchConversationsListsConversations() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"conversations":[\#(Self.conversationJSON),\#(Self.untitledConversationJSON)]}"#)
            let client = makeStubClient()
            let conversations = try await client.conversations(botId: "bot_1")
            #expect(conversations.count == 2)
            #expect(conversations.first?.generation == 3)
            #expect(conversations.first?.displayTitle == "Trip planning")
            #expect(conversations.last?.displayTitle == "New conversation")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/bots/bot_1/conversations")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchConversationsEscapesBotId() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"conversations":[]}"#)
            let client = makeStubClient()
            _ = try await client.conversations(botId: "bot 1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/conversations") == true)
        }
    }

    @Test func searchOpenConversationPostsOpenRouteAndReturnsGeneration() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true,"generation":3}"#)
            let client = makeStubClient()
            let generation = try await client.openConversation(botId: "bot_1", generation: 3)
            #expect(generation == 3)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/conversations/3/open")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func searchOpenConversationConflictBecomesConflictError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"Stop the bot before switching conversations."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("Stop the bot before switching conversations.")) {
                _ = try await client.openConversation(botId: "bot_1", generation: 3)
            }
        }
    }

    @Test func searchOpenConversationMissingBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.openConversation(botId: "bot_1", generation: 9)
            }
        }
    }

    @Test func searchDeleteConversationDeletesGenerationRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteConversation(botId: "bot_1", generation: 2)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/bots/bot_1/conversations/2")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchDeleteOpenConversationConflictBecomesConflictError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"Can't delete the open conversation."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("Can't delete the open conversation.")) {
                try await client.deleteConversation(botId: "bot_1", generation: 2)
            }
        }
    }

    @Test func searchConversationSummaryDecodesServerShape() async throws {
        let summary = try decodeFixture(Self.conversationJSON, as: ConversationSummary.self)
        #expect(summary.generation == 3)
        #expect(summary.title == "Trip planning")
        #expect(summary.fallbackTitle == "Book flights")
        #expect(summary.lastActivityAt == 1734600000000)
        #expect(summary.messageCount == 12)
        #expect(summary.current == false)
        #expect(summary.displayTitle == "Trip planning")
    }

    @Test func searchConversationSummaryDecodesNullTitleAndIgnoresUnknownFields() async throws {
        let summary = try decodeFixture(
            #"{"generation":2,"title":null,"fallbackTitle":"New conversation","lastActivityAt":1,"messageCount":0,"current":true,"extra":true}"#,
            as: ConversationSummary.self
        )
        #expect(summary.title == nil)
        #expect(summary.fallbackTitle == "New conversation")
        #expect(summary.current == true)
        #expect(summary.displayTitle == "New conversation")
    }

    @Test func searchRoomMembersListsMembers() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"members":[\#(Self.roomMemberJSON)]}"#)
            let client = makeStubClient()
            let members = try await client.roomMembers(roomId: "bot_room")
            #expect(members.first?.id == "bot_1")
            #expect(members.first?.name == "Taskbot")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/rooms/bot_room/members")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchRoomMemberDecodesServerShapeAndToleratesUnknownEnums() async throws {
        let member = try decodeFixture(Self.roomMemberJSON, as: RoomMember.self)
        #expect(member.id == "bot_1")
        #expect(member.label == "primary")
        #expect(member.avatarShape == .blob)
        #expect(member.avatarColor == .black)
        let unknown = try decodeFixture(
            #"{"id":"bot_2","name":"New","label":"","avatarShape":"dodecahedron","avatarColor":"chartreuse"}"#,
            as: RoomMember.self
        )
        #expect(unknown.avatarShape == .unknown)
        #expect(unknown.avatarColor == .unknown)
    }

    @Test func searchCreateRoomSendsNameAndBotIdsAndReturnsId() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"id":"bot_room"}"#)
            let client = makeStubClient()
            let id = try await client.createRoom(name: "Team", botIds: ["bot_1", "bot_2"])
            #expect(id == "bot_room")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/rooms")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            #expect(object?["name"] as? String == "Team")
            #expect(object?["botIds"] as? [String] == ["bot_1", "bot_2"])
        }
    }

    @Test func searchSetRoomMembersSendsBotIdsAndReturnsMemberIds() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true,"members":["bot_1"]}"#)
            let client = makeStubClient()
            let members = try await client.setRoomMembers(roomId: "bot_room", botIds: ["bot_1"])
            #expect(members == ["bot_1"])
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/rooms/bot_room/members")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: [String]])?["botIds"] == ["bot_1"])
        }
    }

    @Test func searchRoomMembersMissingBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.roomMembers(roomId: "bot_missing")
            }
        }
    }

    @Test func searchDeleteGroupDeletesBotRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteGroup(id: "bot room")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%20room") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchUpdateChannelSendsNameColorPurposeWithoutIcon() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"channel":\#(Self.channelJSONForSearch)}"#)
            let client = makeStubClient()
            let channel = try await client.updateChannel(id: "ch_1", name: "Renamed", color: "teal", purpose: "Team space")
            #expect(channel.id == "ch_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/channels/ch_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            #expect(object?["name"] as? String == "Renamed")
            #expect(object?["color"] as? String == "teal")
            #expect(object?["purpose"] as? String == "Team space")
            #expect(object?["icon"] == nil)
            let keys = Set((object ?? [:]).keys)
            #expect(keys == ["name", "color", "purpose"])
        }
    }

    @Test func searchLoginWaitDonePostsDoneRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.loginWaitDone(waitId: "lw_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/login-waits/lw_1/done")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchLoginWaitCancelPostsCancelRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.loginWaitCancel(waitId: "lw_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/login-waits/lw_1/cancel")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func searchLoginWaitNotOpenBecomesConflictError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"not open"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("not open")) {
                try await client.loginWaitDone(waitId: "lw_1")
            }
        }
    }

    // Built from server/src/channels.ts channelJson: enough for the Channel model to decode.
    private static let channelJSONForSearch = #"{"id":"ch_1","name":"Team","slug":"team","icon":"star","color":"blue","purpose":"","unread":false,"greetingPending":true,"createdAt":1,"thread":{"id":"bot_1","name":"Taskbot","label":"","description":"","instructions":"","avatarShape":"blob","avatarColor":"black","mode":"personal","isPrimary":true,"kind":"agent","pinned":false,"effort":"high","voice":"eve","voiceSpeed":1.0,"voiceLanguage":"en","generation":1,"unread":0,"lastPreview":null,"lastActivityAt":1,"createdAt":1,"live":{"botId":"bot_1","isRunning":true,"activity":{"kind":"working","detail":null,"since":1},"awaiting":null,"startedAt":1}}}"#
}