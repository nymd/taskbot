import Foundation
import Testing

@testable import TaskbotKit

/// The events the Chats tab lives on: `channels`, `cleared`, `switched` and `bot`.
@Suite(.timeLimit(.minutes(1)))
struct ChatsTests {
    @Test func channelsEventDecodes() throws {
        let event = try decodeFixture(#"{"type":"channels"}"#, as: ServerEvent.self)
        #expect(event == .channels)
    }

    @Test func channelsEventRoundTrips() throws {
        let data = try JSONEncoder().encode(ServerEvent.channels)
        #expect(try JSONDecoder().decode(ServerEvent.self, from: data) == .channels)
    }

    @Test func clearedEventDecodes() throws {
        let event = try decodeFixture(#"{"type":"cleared","botId":"bot_1","generation":4}"#, as: ServerEvent.self)
        #expect(event == .cleared(botId: "bot_1", generation: 4))
    }

    @Test func switchedEventDecodes() throws {
        let event = try decodeFixture(#"{"type":"switched","botId":"bot_2","generation":7}"#, as: ServerEvent.self)
        #expect(event == .switched(botId: "bot_2", generation: 7))
    }

    @Test func botEventDecodes() throws {
        let json = """
        {"type":"bot","bot":{"id":"bot_1","name":"Taskbot","label":"Main","description":"My bot",
         "instructions":"Be helpful","avatarShape":"blob","avatarColor":"black","mode":"personal",
         "isPrimary":true,"kind":"agent","pinned":true,"effort":"high","voice":"eve","voiceSpeed":1.1,
         "voiceLanguage":"auto","generation":3,"unread":2,"lastPreview":"Hello",
         "lastActivityAt":1734500000000,"createdAt":1734400000000}}
        """
        let event = try decodeFixture(json, as: ServerEvent.self)
        guard case .bot(let bot) = event else {
            Issue.record("Expected a .bot event, got \(event)")
            return
        }
        #expect(bot.id == "bot_1")
        #expect(bot.name == "Taskbot")
    }
}