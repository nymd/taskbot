import Foundation
import Testing

@testable import TaskbotKit

/// Tolerance cases: a new server enum value, row type or card kind must never fail decoding.
@Suite(.timeLimit(.minutes(1)))
struct UnknownToleranceTests {
    @Test func rowUnknownTypeDecodes() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":1,"updatedSeq":1,"kind":"holosuite",
         "body":{"type":"holosuite","holograms":3},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        #expect(row.kind == .unknown)
        guard case .unknown(let type) = row.body else {
            Issue.record("Expected an unknown body, got \(row.body)")
            return
        }
        #expect(type == "holosuite")
    }

    @Test func rowUnknownCardKindDecodes() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":2,"updatedSeq":2,"kind":"card",
         "body":{"type":"card","card":"hologram","whatever":true},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        #expect(row.kind == .card)
        guard case .unknownCard = row.body else {
            Issue.record("Expected unknownCard, got \(row.body)")
            return
        }
    }

    @Test func rowMissingDiscriminatorDecodes() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":3,"updatedSeq":3,"kind":"card","body":{"type":"card"},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        guard case .unknownCard = row.body else {
            Issue.record("Expected unknownCard, got \(row.body)")
            return
        }
    }

    @Test func questionCardMissingQuestionBecomesUnknownCard() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":4,"updatedSeq":4,"kind":"card",
         "body":{"type":"card","card":"question","options":["yes","no"],"status":"pending"},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        guard case .unknownCard = row.body else {
            Issue.record("Expected unknownCard, got \(row.body)")
            return
        }
    }

    @Test func questionCardNonStringOptionIsSkipped() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":5,"updatedSeq":5,"kind":"card",
         "body":{"type":"card","card":"question","question":"Pick one","options":["yes",{"maybe":true}],"status":"pending"},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        guard case .questionCard(let card) = row.body else {
            Issue.record("Expected a question card, got \(row.body)")
            return
        }
        #expect(card.question == "Pick one")
        #expect(card.options == ["yes"])
    }

    @Test func connectCardMissingReasonBecomesUnknownCard() throws {
        let json = """
        {"botId":"bot_1","generation":1,"seq":6,"updatedSeq":6,"kind":"card",
         "body":{"type":"card","card":"connect","toolkit":"gmail","toolkitName":"Gmail","status":"pending"},"createdAt":1}
        """
        let row = try decodeFixture(json, as: Row.self)
        guard case .unknownCard = row.body else {
            Issue.record("Expected unknownCard, got \(row.body)")
            return
        }
    }

    @Test func badCardBodyDoesNotFailTheRowsList() throws {
        let json = """
        {"generation":1,"rows":[
          {"botId":"bot_1","generation":1,"seq":1,"updatedSeq":1,"kind":"message","body":{"type":"message","role":"user","text":"hi"},"createdAt":1},
          {"botId":"bot_1","generation":1,"seq":2,"updatedSeq":2,"kind":"card","body":{"type":"card","card":"question","options":["a"]},"createdAt":2},
          {"botId":"bot_1","generation":1,"seq":3,"updatedSeq":3,"kind":"card","body":{"type":"card","card":"connect","toolkit":"t","toolkitName":"T","reason":"because","status":"pending"},"createdAt":3}
        ]}
        """
        let response = try decodeFixture(json, as: RowsResponse.self)
        #expect(response.rows.count == 3)
        guard case .message(let message) = response.rows[0].body else {
            Issue.record("Expected a message body, got \(response.rows[0].body)")
            return
        }
        #expect(message.text == "hi")
        guard case .unknownCard = response.rows[1].body else {
            Issue.record("Expected unknownCard, got \(response.rows[1].body)")
            return
        }
        guard case .connectCard(let connect) = response.rows[2].body else {
            Issue.record("Expected a connect card, got \(response.rows[2].body)")
            return
        }
        #expect(connect.toolkit == "t")
    }

    @Test func messageBodyUnknownRoleAndOrigin() throws {
        let json = """
        {"type":"message","role":"narrator","text":"once upon","origin":"dream"}
        """
        let body = try decodeFixture(json, as: MessageBody.self)
        #expect(body.role == .unknown)
        #expect(body.origin == .unknown)
        #expect(body.text == "once upon")
    }

    @Test func toolCallBodyUnknownStatusAndArgs() throws {
        let json = """
        {"type":"tool-call","callId":"c1","name":"search","label":"Searching","status":"exploding",
         "args":{"query":"cats","depth":2},"origin":"self"}
        """
        let body = try decodeFixture(json, as: ToolCallBody.self)
        #expect(body.status == .unknown)
        #expect(body.origin == .selfOrigin)
        guard case .object(let args) = body.args else {
            Issue.record("Expected object args")
            return
        }
        #expect(args["query"] == .string("cats"))
        #expect(args["depth"] == .int(2))
    }

    @Test func approvalCardUnknownStatus() throws {
        let json = """
        {"type":"card","card":"approval","approvalId":"apr_1","title":"T","detail":"d","tool":"bash",
         "args":null,"status":"vetoed"}
        """
        let body = try decodeFixture(json, as: ApprovalCard.self)
        #expect(body.status == .unknown)
        #expect(body.approvalId == "apr_1")
    }

    @Test func eventBodyUnknownEventValue() throws {
        let json = #"{"type":"event","event":"time-travel","text":"later"}"#
        let body = try decodeFixture(json, as: EventBody.self)
        #expect(body.event == "time-travel")
        #expect(body.text == "later")
    }

    @Test func noticeBodyUnknownTone() throws {
        let json = #"{"type":"notice","text":"careful","tone":"apocalyptic"}"#
        let body = try decodeFixture(json, as: NoticeBody.self)
        #expect(body.tone == .unknown)
        #expect(body.text == "careful")
    }

    @Test func serverEventLiveWithUnknownActivity() throws {
        let json = """
        {"type":"live","state":{"botId":"bot_1","isRunning":true,
         "activity":{"kind":"phasing","since":1},"awaiting":null,"startedAt":null}}
        """
        let event = try decodeFixture(json, as: ServerEvent.self)
        guard case .live(let state) = event else {
            Issue.record("Expected live")
            return
        }
        #expect(state.activity?.kind == .unknown)
    }

    @Test func rowBodyRoundTrips() throws {
        let body = RowBody.notice(NoticeBody(text: "hello", tone: .warn))
        let data = try JSONEncoder().encode(body)
        let decoded = try JSONDecoder().decode(RowBody.self, from: data)
        #expect(decoded == body)
    }

    @Test func unknownCardBodyRoundTrips() throws {
        let body = RowBody.unknownCard
        let data = try JSONEncoder().encode(body)
        let decoded = try JSONDecoder().decode(RowBody.self, from: data)
        #expect(decoded == body)
    }

    @Test func unknownTypeRoundTrips() throws {
        let body = RowBody.unknown(type: "holosuite")
        let data = try JSONEncoder().encode(body)
        let decoded = try JSONDecoder().decode(RowBody.self, from: data)
        #expect(decoded == body)
    }
}
