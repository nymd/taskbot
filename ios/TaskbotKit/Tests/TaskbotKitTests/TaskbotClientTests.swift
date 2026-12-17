import Foundation
import Testing

@testable import TaskbotKit

/// Request building and error mapping through a URLProtocol stub. These tests share the stub's
/// static state with the event-stream tests, so they are members of the same `.serialized`
/// `StubbedTests` suite (declared in EventStreamTests.swift).
extension StubbedTests {
    @Test func requestPathMethodAndBearerHeader() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"bots":[],"live":[]}"#)
            let client = makeStubClient()
            _ = try await client.bots()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/bots")
            #expect(request.httpMethod == "GET")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func unauthorizedBecomesUnauthorizedError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 401, json: #"{"error":"unauthenticated"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.unauthorized) {
                _ = try await client.tasks()
            }
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/tasks")
        }
    }

    @Test func notFoundBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.approval(id: "apr_missing")
            }
        }
    }

    @Test func conflictCarriesServerMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"already running"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("already running")) {
                _ = try await client.completeTask(id: "tsk_1")
            }
        }
    }

    @Test func otherErrorsCarryStatusAndMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 503, json: #"{"error":"down"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.server(503, "down")) {
                _ = try await client.bots()
            }
        }
    }

    @Test func badBodyBecomesDecodingError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"nope":true}"#)
            let client = makeStubClient()
            do {
                _ = try await client.bots()
                Issue.record("Expected a decoding error")
            } catch TaskbotError.decoding("The server sent an unexpected reply.") {
                // expected
            }
        }
    }

    @Test func clientCancelledRequestThrowsCancellationError() async throws {
        try await withStub {
            StubURLProtocol.transportError = URLError(.cancelled)
            let client = makeStubClient()
            do {
                _ = try await client.bots()
                Issue.record("Expected a cancellation error")
            } catch is CancellationError {
                // expected
            }
        }
    }

    @Test func sendMessageSendsJsonBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"row":{"botId":"bot_1","generation":1,"seq":1,"updatedSeq":1,"kind":"message","body":{"type":"message","role":"user","text":"hi"},"createdAt":1}}"#)
            let client = makeStubClient()
            let row = try await client.sendMessage(botId: "bot_1", text: "hi")
            #expect(row.seq == 1)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/messages")
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let body = StubURLProtocol.bodies.first ?? Data()
            #expect(!body.isEmpty)
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["text"] == "hi")
        }
    }

    @Test func taskAreaPatchSendsAreaOrNull() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.setTaskArea(id: "tsk_1", area: .work)
            try await client.setTaskArea(id: "tsk_2", area: nil)
            #expect(StubURLProtocol.requests.count == 2)
            let firstBody = StubURLProtocol.bodies.count > 0 ? StubURLProtocol.bodies[0] : Data()
            #expect(!firstBody.isEmpty)
            let first = try JSONSerialization.jsonObject(with: firstBody)
            #expect((first as? [String: String])?["area"] == "work")
            let secondBody = StubURLProtocol.bodies.count > 1 ? StubURLProtocol.bodies[1] : Data()
            #expect(!secondBody.isEmpty)
            let second = try JSONSerialization.jsonObject(with: secondBody)
            #expect((second as? [String: Any])?["area"] is NSNull)
        }
    }

    @Test func approvalDecisionBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.decideApproval(id: "apr_1", decision: .always)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/approvals/apr_1")
            let body = StubURLProtocol.bodies.first ?? Data()
            #expect(!body.isEmpty)
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["decision"] == "always")
        }
    }

    @Test func inboxUpdateReturnsItem() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":{"id":"inb_1","botId":null,"kind":"decision","priority":"normal","title":"T","body":"","recommendation":"","source":"","dedupeKey":"","dueAt":null,"status":"snoozed","snoozedUntil":1734600000000,"area":null,"createdAt":1,"updatedAt":2}}"#)
            let client = makeStubClient()
            let item = try await client.updateInboxItem(id: "inb_1", status: .snoozed, snoozedUntil: 1734600000000)
            #expect(item.status == .snoozed)
            #expect(item.snoozedUntil == 1734600000000)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/inbox/inb_1")
        }
    }

    @Test func transportErrorBecomesTransportError() async throws {
        try await withStub {
            StubURLProtocol.transportError = URLError(.notConnectedToInternet)
            let client = makeStubClient()
            do {
                _ = try await client.bots()
                Issue.record("Expected a transport error")
            } catch TaskbotError.transport("Could not reach the server.") {
                // expected
            }
        }
    }

    @Test func makeRequestExposesPathAndHeader() throws {
        let client = TaskbotClient(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok")
        let request = try client.makeRequest(path: "/bots/bot_1/rows", method: "GET")
        #expect(request.url?.absoluteString == "https://office.example.ts.net/api/bots/bot_1/rows")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
        #expect(request.httpMethod == "GET")
    }

    private static let taskJSON = #"{"id":"tsk_1","botId":"bot_1","title":"T","state":"ready","note":"","area":null,"updatedAt":1}"#

    private static let channelJSON = #"{"id":"ch_1","name":"Team","slug":"team","icon":"star","color":"blue","purpose":"","unread":false,"greetingPending":true,"createdAt":1,"thread":{"id":"bot_1","name":"Taskbot","label":"","description":"","instructions":"","avatarShape":"blob","avatarColor":"black","mode":"personal","isPrimary":true,"kind":"agent","pinned":false,"effort":"high","voice":"eve","voiceSpeed":1.0,"voiceLanguage":"en","generation":1,"unread":0,"lastPreview":null,"lastActivityAt":1,"createdAt":1,"live":{"botId":"bot_1","isRunning":true,"activity":{"kind":"working","detail":null,"since":1},"awaiting":null,"startedAt":1}}}"#

    private static let draftJSON = #"{"id":"dft_1","taskId":"tsk_1","account":null,"accountId":"acc_1","from":null,"to":["a@b.c"],"cc":[],"bcc":[],"subject":"S","body":"B","threadId":null,"rev":3,"attempt":1,"status":"draft","error":null,"updatedAt":5}"#

    @Test func createTaskSendsTitleAndReturnsTask() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"task":\#(Self.taskJSON)}"#)
            let client = makeStubClient()
            let task = try await client.createTask(title: "T")
            #expect(task.id == "tsk_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/tasks")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["title"] == "T")
        }
    }

    @Test func startTaskPostsToStartRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"task":\#(Self.taskJSON)}"#)
            let client = makeStubClient()
            _ = try await client.startTask(id: "tsk_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/tasks/tsk_1/start")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func replyTaskSendsTextBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"task":\#(Self.taskJSON)}"#)
            let client = makeStubClient()
            _ = try await client.replyTask(id: "tsk_1", text: "go ahead")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/tasks/tsk_1/reply")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["text"] == "go ahead")
        }
    }

    @Test func draftsListsTaskDrafts() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"drafts":[\#(Self.draftJSON)]}"#)
            let client = makeStubClient()
            let drafts = try await client.drafts(taskId: "tsk_1")
            #expect(drafts.first?.id == "dft_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/tasks/tsk_1/drafts")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func updateDraftSendsEditBodyAndOmitsNilAccount() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"draft":\#(Self.draftJSON)}"#)
            let client = makeStubClient()
            _ = try await client.updateDraft(id: "dft_1", rev: 3, to: ["a@b.c"], cc: [], bcc: [], subject: "S", body: "B")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/task-drafts/dft_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            #expect(object?["rev"] as? Int == 3)
            #expect(object?["subject"] as? String == "S")
            #expect(object?["account"] == nil)
            let keys = Set((object ?? [:]).keys)
            #expect(keys == ["rev", "to", "cc", "bcc", "subject", "body"])
        }
    }

    @Test func discardDraftSendsRevAndReturnsDraft() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"draft":\#(Self.draftJSON)}"#)
            let client = makeStubClient()
            let draft = try await client.discardDraft(id: "dft_1", rev: 3)
            #expect(draft.id == "dft_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/task-drafts/dft_1/discard")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: Int])?["rev"] == 3)
        }
    }

    @Test func sendDraftSendsRevAttemptAccountIdAndOmitsUncheckedCheckedSent() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"draft":\#(Self.draftJSON)}"#)
            StubURLProtocol.enqueue(json: #"{"draft":\#(Self.draftJSON)}"#)
            let client = makeStubClient()
            _ = try await client.sendDraft(id: "dft_1", rev: 3, attempt: 1)
            _ = try await client.sendDraft(id: "dft_1", rev: 4, attempt: 2, accountId: "acc_1", checkedSent: true)
            #expect(StubURLProtocol.requests.count == 2)
            let firstBody = StubURLProtocol.bodies.count > 0 ? StubURLProtocol.bodies[0] : Data()
            let first = try JSONSerialization.jsonObject(with: firstBody) as? [String: Any]
            let firstKeys = Set((first ?? [:]).keys)
            #expect(firstKeys == ["rev", "attempt", "accountId"])
            #expect(first?["checkedSent"] == nil)
            let secondBody = StubURLProtocol.bodies.count > 1 ? StubURLProtocol.bodies[1] : Data()
            let second = try JSONSerialization.jsonObject(with: secondBody) as? [String: Any]
            #expect(second?["accountId"] as? String == "acc_1")
            #expect(second?["checkedSent"] as? Bool == true)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/task-drafts/dft_1/send")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func sendDraftUsesNinetySecondTimeout() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"draft":\#(Self.draftJSON)}"#)
            let client = makeStubClient()
            _ = try await client.sendDraft(id: "dft_1", rev: 3, attempt: 1)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.timeoutInterval == 90)
        }
    }

    @Test func channelsListsChannels() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"channels":[\#(Self.channelJSON)]}"#)
            let client = makeStubClient()
            let channels = try await client.channels()
            #expect(channels.first?.id == "ch_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/channels")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func createChannelSendsNameIconColorAndPurpose() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"channel":\#(Self.channelJSON)}"#)
            let client = makeStubClient()
            _ = try await client.createChannel(name: "Team", icon: "star", color: "blue")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/channels")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            let map = object as? [String: String]
            #expect(map?["name"] == "Team")
            #expect(map?["icon"] == "star")
            #expect(map?["color"] == "blue")
            #expect(map?["purpose"] == "")
        }
    }

    @Test func renameChannelSendsOnlyName() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"channel":\#(Self.channelJSON)}"#)
            let client = makeStubClient()
            _ = try await client.renameChannel(id: "ch_1", name: "Renamed")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/channels/ch_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["name"] == "Renamed")
        }
    }

    @Test func deleteChannelDeletesAndDecodesOk() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteChannel(id: "ch_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/channels/ch_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func channelGreetingSendsChoice() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"channel":\#(Self.channelJSON)}"#)
            let client = makeStubClient()
            _ = try await client.channelGreeting(id: "ch_1", choice: .yes)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/channels/ch_1/greeting")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["choice"] == "yes")
        }
    }

    @Test func markReadPostsToBotReadRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.markRead(botId: "bot_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/read")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func interruptPostsToBotInterruptRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.interrupt(botId: "bot 1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/interrupt") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func answerQuestionSendsAnswerBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.answerQuestion(botId: "bot 1", seq: 7, answer: "yes")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/cards/7/answer") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            let map = object as? [String: String]
            #expect(map?["answer"] == "yes")
            let dict = (object as? [String: Any]) ?? [:]
            #expect(Set(dict.keys) == ["answer"])
        }
    }

    @Test func answerQuestionConflictBecomesConflictError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"bot paused"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("bot paused")) {
                try await client.answerQuestion(botId: "bot_1", seq: 7, answer: "yes")
            }
        }
    }

    @Test func dismissCardPostsToCardDismissRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.dismissCard(botId: "bot 1", seq: 7)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/cards/7/dismiss") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func freshConversationPostsToBotFreshRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.freshConversation(botId: "bot 1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/fresh") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func registerApnsSendsTokenAndEnvironment() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.registerApns(token: "apns-token", environment: .production)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/devices/me/apns")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            let map = object as? [String: String]
            #expect(map?["token"] == "apns-token")
            #expect(map?["environment"] == "production")
        }
    }

    @Test func revokeSelfDeletesDeviceRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.revokeSelf()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/devices/me")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func pairSendsCodeAndNameWithoutAuthorization() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"token":"tok_1"}"#)
            let token = try await TaskbotClient.pair(
                baseURL: URL(string: "https://office.example.ts.net")!,
                code: "PAIR-CODE",
                name: "Phone",
                session: StubURLProtocol.makeSession()
            )
            #expect(token == "tok_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString == "https://office.example.ts.net/api/devices/pair")
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            #expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            let map = object as? [String: String]
            #expect(map?["code"] == "PAIR-CODE")
            #expect(map?["name"] == "Phone")
        }
    }
}
