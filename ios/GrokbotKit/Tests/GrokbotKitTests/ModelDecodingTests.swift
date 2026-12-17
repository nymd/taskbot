import Foundation
import Testing

@testable import GrokbotKit

/// One fixture of each model, shaped from the server code, plus the unknown-value tolerance cases.
@Suite(.timeLimit(.minutes(1)))
struct ModelDecodingTests {
    private let botJSON = """
    {"id":"bot_1","name":"Grok","label":"Main","description":"My bot","instructions":"Be helpful",
     "avatarShape":"blob","avatarColor":"black","mode":"personal","isPrimary":true,"kind":"agent",
     "pinned":true,"effort":"high","voice":"eve","voiceSpeed":1.1,"voiceLanguage":"auto",
     "generation":3,"unread":2,"lastPreview":"Hello","lastActivityAt":1734500000000,"createdAt":1734400000000}
    """

    @Test func botDecodes() throws {
        let bot = try decodeFixture(botJSON, as: Bot.self)
        #expect(bot.id == "bot_1")
        #expect(bot.name == "Grok")
        #expect(bot.label == "Main")
        #expect(bot.description == "My bot")
        #expect(bot.instructions == "Be helpful")
        #expect(bot.avatarShape == .blob)
        #expect(bot.avatarColor == .black)
        #expect(bot.mode == .personal)
        #expect(bot.isPrimary == true)
        #expect(bot.kind == .agent)
        #expect(bot.pinned == true)
        #expect(bot.effort == .high)
        #expect(bot.voice == "eve")
        #expect(bot.voiceSpeed == 1.1)
        #expect(bot.voiceLanguage == "auto")
        #expect(bot.generation == 3)
        #expect(bot.unread == 2)
        #expect(bot.lastPreview == "Hello")
        #expect(bot.lastActivityAt == 1734500000000)
        #expect(bot.createdAt == 1734400000000)
    }

    @Test func botUnknownEnumValuesDecodeToUnknown() throws {
        let json = """
        {"id":"bot_2","name":"Future","label":"","description":"","instructions":"",
         "avatarShape":"diamond","avatarColor":"chartreuse","mode":"hybrid","isPrimary":false,"kind":"swarm",
         "pinned":false,"effort":"maximal","voice":"ara","voiceSpeed":1.0,"voiceLanguage":"en",
         "generation":1,"unread":0,"lastPreview":null,"lastActivityAt":1,"createdAt":1}
        """
        let bot = try decodeFixture(json, as: Bot.self)
        #expect(bot.avatarShape == .unknown)
        #expect(bot.avatarColor == .unknown)
        #expect(bot.mode == .unknown)
        #expect(bot.kind == .unknown)
        #expect(bot.effort == .unknown)
    }

    @Test func taskItemDecodes() throws {
        let json = """
        {"id":"tsk_1","botId":"bot_1","title":"Send the report","state":"needs_input","note":"waiting on prices",
         "area":"work","updatedAt":1734500000000}
        """
        let task = try decodeFixture(json, as: TaskItem.self)
        #expect(task.id == "tsk_1")
        #expect(task.botId == "bot_1")
        #expect(task.title == "Send the report")
        #expect(task.state == .needsInput)
        #expect(task.note == "waiting on prices")
        #expect(task.area == .work)
        #expect(task.updatedAt == 1734500000000)
    }

    @Test func taskItemUnknownStateAndNullArea() throws {
        let json = """
        {"id":"tsk_2","botId":"bot_1","title":"Blocked","state":"stalled","note":"","area":null,"updatedAt":2}
        """
        let task = try decodeFixture(json, as: TaskItem.self)
        #expect(task.state == .unknown)
        #expect(task.area == nil)
    }

    @Test func inboxItemDecodes() throws {
        let json = """
        {"id":"inb_1","botId":"bot_1","kind":"decision","priority":"urgent","title":"Approve the refund",
         "body":"Customer wants $50 back","recommendation":"Approve","source":"chat","dedupeKey":"refund-50",
         "dueAt":1734600000000,"status":"open","snoozedUntil":null,"area":"work",
         "createdAt":1734500000000,"updatedAt":1734500000000}
        """
        let item = try decodeFixture(json, as: InboxItem.self)
        #expect(item.id == "inb_1")
        #expect(item.botId == "bot_1")
        #expect(item.kind == .decision)
        #expect(item.priority == .urgent)
        #expect(item.title == "Approve the refund")
        #expect(item.body == "Customer wants $50 back")
        #expect(item.recommendation == "Approve")
        #expect(item.source == "chat")
        #expect(item.dedupeKey == "refund-50")
        #expect(item.dueAt == 1734600000000)
        #expect(item.status == .open)
        #expect(item.snoozedUntil == nil)
        #expect(item.area == .work)
        #expect(item.createdAt == 1734500000000)
        #expect(item.updatedAt == 1734500000000)
    }

    @Test func inboxItemUnknownEnumsAndNullBot() throws {
        let json = """
        {"id":"inb_2","botId":null,"kind":"hunch","priority":"critical","title":"Something",
         "body":"","recommendation":"","source":"","dedupeKey":"","dueAt":null,"status":"archived",
         "snoozedUntil":null,"area":null,"createdAt":1,"updatedAt":1}
        """
        let item = try decodeFixture(json, as: InboxItem.self)
        #expect(item.botId == nil)
        #expect(item.kind == .unknown)
        #expect(item.priority == .unknown)
        #expect(item.status == .unknown)
        #expect(item.area == nil)
    }

    @Test func approvalDecodes() throws {
        let json = """
        {"id":"apr_1","botId":"bot_1","status":"pending","origin":"user","title":"Run a command",
         "tool":"bash","detail":"rm -rf /tmp/x","paused":false}
        """
        let approval = try decodeFixture(json, as: Approval.self)
        #expect(approval.id == "apr_1")
        #expect(approval.botId == "bot_1")
        #expect(approval.status == "pending")
        #expect(approval.origin == .user)
        #expect(approval.title == "Run a command")
        #expect(approval.tool == "bash")
        #expect(approval.detail == "rm -rf /tmp/x")
        #expect(approval.paused == false)
    }

    @Test func approvalUnknownOrigin() throws {
        let json = """
        {"id":"apr_2","botId":"bot_1","status":"weird","origin":"dream","title":"T","tool":"t","detail":"d","paused":true}
        """
        let approval = try decodeFixture(json, as: Approval.self)
        #expect(approval.status == "weird")
        #expect(approval.origin == .unknown)
        #expect(approval.paused == true)
    }

    @Test func liveStateDecodes() throws {
        let json = """
        {"botId":"bot_1","isRunning":true,
         "activity":{"kind":"browsing_web","detail":"reading docs","since":1734500000000},
         "awaiting":{"reason":"approval","since":1734500001000},"startedAt":1734499999000}
        """
        let state = try decodeFixture(json, as: LiveState.self)
        #expect(state.botId == "bot_1")
        #expect(state.isRunning == true)
        #expect(state.activity?.kind == .browsingWeb)
        #expect(state.activity?.detail == "reading docs")
        #expect(state.activity?.since == 1734500000000)
        #expect(state.awaiting?.reason == "approval")
        #expect(state.awaiting?.since == 1734500001000)
        #expect(state.startedAt == 1734499999000)
    }

    @Test func liveStateIdleWithUnknownActivity() throws {
        let json = """
        {"botId":"bot_1","isRunning":false,"activity":{"kind":"teleporting","since":1},"awaiting":null,"startedAt":null}
        """
        let state = try decodeFixture(json, as: LiveState.self)
        #expect(state.isRunning == false)
        #expect(state.activity?.kind == .unknown)
        #expect(state.awaiting == nil)
        #expect(state.startedAt == nil)
    }

    @Test func userDecodes() throws {
        let json = """
        {"id":"usr_1","email":"alex@example.com","name":"Alex","avatarUrl":null}
        """
        let user = try decodeFixture(json, as: User.self)
        #expect(user.id == "usr_1")
        #expect(user.email == "alex@example.com")
        #expect(user.name == "Alex")
        #expect(user.avatarUrl == nil)
    }

    @Test func computerStateDecodes() throws {
        let json = """
        {"status":"running","orgoId":"orgo_1","error":null,"screens":[{"botId":"bot_1","screenId":"default"}]}
        """
        let state = try decodeFixture(json, as: ComputerState.self)
        #expect(state.status == .running)
        #expect(state.orgoId == "orgo_1")
        #expect(state.error == nil)
        #expect(state.screens.count == 1)
        #expect(state.screens.first?.botId == "bot_1")
        #expect(state.screens.first?.screenId == "default")
    }

    @Test func jsonValueRoundTrips() throws {
        let json = #"{"a":1,"b":"two","c":[true,null,3.5],"d":{"e":"f"}}"#
        let value = try decodeFixture(json, as: JSONValue.self)
        guard case .object(let fields) = value else {
            Issue.record("Expected an object")
            return
        }
        #expect(fields["a"] == .int(1))
        #expect(fields["b"] == .string("two"))
        #expect(fields["c"] == .array([.bool(true), .null, .double(3.5)]))
        #expect(fields["d"] == .object(["e": .string("f")]))
    }

    @Test func serverEventDecodes() throws {
        let json = """
        {"type":"hello","serverTime":1734500000000}
        """
        let event = try decodeFixture(json, as: ServerEvent.self)
        #expect(event == .hello(serverTime: 1734500000000))
    }

    @Test func serverEventRowsDecodes() throws {
        let json = """
        {"type":"rows","botId":"bot_1","generation":3,"rows":[
          {"botId":"bot_1","generation":3,"seq":7,"updatedSeq":7,"kind":"message",
           "body":{"type":"message","role":"user","text":"hi"},"createdAt":1734500000000}]}
        """
        let event = try decodeFixture(json, as: ServerEvent.self)
        guard case .rows(let botId, let generation, let rows) = event else {
            Issue.record("Expected rows")
            return
        }
        #expect(botId == "bot_1")
        #expect(generation == 3)
        #expect(rows.count == 1)
        #expect(rows.first?.kind == .message)
        guard case .message(let body) = rows.first?.body else {
            Issue.record("Expected a message body")
            return
        }
        #expect(body.role == .user)
        #expect(body.text == "hi")
    }

    @Test func serverEventUnknownType() throws {
        let json = #"{"type":"telepathy","payload":42}"#
        let event = try decodeFixture(json, as: ServerEvent.self)
        #expect(event == .unknown(type: "telepathy"))
    }
}
