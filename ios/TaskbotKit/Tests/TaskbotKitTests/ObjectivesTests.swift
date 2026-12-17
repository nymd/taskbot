import Foundation
import Testing

@testable import TaskbotKit

/// The objectives, commitments and delegations client calls through a URLProtocol stub, plus the
/// decoding of their models. These tests share the stub's static state with the other stub-using
/// tests, so they are members of the same `.serialized` `StubbedTests` suite.
extension StubbedTests {
    private static let objectiveJSON = #"{"id":"obj_1","botId":"bot_1","title":"Renew the domain","detail":"Before Friday","status":"active","steps":[{"text":"Check the registrar","done":true}],"blocker":"","evidence":"","dependsOn":[],"cadenceMin":null,"nextCheckAt":1734600000000,"createdAt":1,"updatedAt":2}"#

    private static let commitmentJSON = #"{"id":"cmt_1","direction":"by_user","counterparty":"Ann","summary":"Send the report","dueAt":1734600000000,"status":"open","createdAt":1,"updatedAt":2}"#

    private static let delegationJSON = #"{"id":"dlg_1","executor":"claude-code","project":"web","brief":"Fix the tests","dependsOn":[],"status":"review","result":"all green","startedAt":1734600000000,"createdAt":1,"updatedAt":2}"#

    // MARK: - objectives

    @Test func objectivesListsUserObjectives() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"objectives":[\#(Self.objectiveJSON)]}"#)
            let client = makeStubClient()
            let objectives = try await client.objectives()
            #expect(objectives.first?.id == "obj_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/objectives")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func setObjectiveStatusPatchesStatusAndReturnsObjective() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"objective":\#(Self.objectiveJSON)}"#)
            let client = makeStubClient()
            let objective = try await client.setObjectiveStatus(id: "obj_1", status: .paused)
            #expect(objective.id == "obj_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/objectives/obj_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["status"] == "paused")
        }
    }

    @Test func deleteObjectiveDeletesAndDecodesOk() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteObjective(id: "obj_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/objectives/obj_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func objectiveDecodesServerShape() throws {
        let objective = try decodeFixture(Self.objectiveJSON, as: Objective.self)
        #expect(objective.id == "obj_1")
        #expect(objective.botId == "bot_1")
        #expect(objective.title == "Renew the domain")
        #expect(objective.detail == "Before Friday")
        #expect(objective.status == .active)
        #expect(objective.steps == [ObjectiveStep(text: "Check the registrar", done: true)])
        #expect(objective.blocker == "")
        #expect(objective.evidence == "")
        #expect(objective.dependsOn == [])
        #expect(objective.cadenceMin == nil)
        #expect(objective.nextCheckAt == 1734600000000)
        #expect(objective.createdAt == 1)
        #expect(objective.updatedAt == 2)
    }

    @Test func objectiveToleratesUnknownStatusAndFields() throws {
        let json = #"{"id":"obj_1","botId":"bot_1","title":"T","detail":"","status":"later","steps":[{"text":"x","done":false,"extra":1}],"blocker":"","evidence":"","dependsOn":["obj_0"],"cadenceMin":30,"nextCheckAt":null,"createdAt":1,"updatedAt":2,"future":true}"#
        let objective = try decodeFixture(json, as: Objective.self)
        #expect(objective.status == .unknown)
        #expect(objective.dependsOn == ["obj_0"])
        #expect(objective.cadenceMin == 30)
        #expect(objective.nextCheckAt == nil)
    }

    // MARK: - commitments

    @Test func commitmentsListsUserCommitments() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"items":[\#(Self.commitmentJSON)]}"#)
            let client = makeStubClient()
            let items = try await client.commitments()
            #expect(items.first?.id == "cmt_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/commitments")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func createCommitmentSendsFullBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.commitmentJSON)}"#)
            let client = makeStubClient()
            let item = try await client.createCommitment(direction: .byUser, counterparty: "Ann", summary: "Send the report", dueAt: 1734600000000)
            #expect(item.id == "cmt_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/commitments")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            #expect(object?["direction"] as? String == "by_user")
            #expect(object?["counterparty"] as? String == "Ann")
            #expect(object?["summary"] as? String == "Send the report")
            #expect(object?["dueAt"] as? Int == 1734600000000)
        }
    }

    @Test func createCommitmentSendsNullDueAt() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.commitmentJSON)}"#)
            let client = makeStubClient()
            _ = try await client.createCommitment(direction: .toUser, counterparty: "", summary: "Ping me")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            #expect(object?["dueAt"] is NSNull)
            #expect(object?["direction"] as? String == "to_user")
        }
    }

    @Test func setCommitmentStatusPatchesStatusAndReturnsItem() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.commitmentJSON)}"#)
            let client = makeStubClient()
            let item = try await client.setCommitmentStatus(id: "cmt_1", status: .done)
            #expect(item.id == "cmt_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/commitments/cmt_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["status"] == "done")
        }
    }

    @Test func deleteCommitmentDeletesAndDecodesOk() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteCommitment(id: "cmt_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/commitments/cmt_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func commitmentDecodesServerShape() throws {
        let commitment = try decodeFixture(Self.commitmentJSON, as: Commitment.self)
        #expect(commitment.id == "cmt_1")
        #expect(commitment.direction == .byUser)
        #expect(commitment.counterparty == "Ann")
        #expect(commitment.summary == "Send the report")
        #expect(commitment.dueAt == 1734600000000)
        #expect(commitment.status == .open)
        #expect(commitment.createdAt == 1)
        #expect(commitment.updatedAt == 2)
    }

    @Test func commitmentToleratesUnknownValuesAndFields() throws {
        let json = #"{"id":"cmt_1","direction":"sideways","counterparty":"Ann","summary":"S","dueAt":null,"status":"retired","createdAt":1,"updatedAt":2,"future":1}"#
        let commitment = try decodeFixture(json, as: Commitment.self)
        #expect(commitment.direction == .unknown)
        #expect(commitment.status == .unknown)
        #expect(commitment.dueAt == nil)
    }

    // MARK: - delegations

    @Test func delegationsListsUserDelegations() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"items":[\#(Self.delegationJSON)]}"#)
            let client = makeStubClient()
            let items = try await client.delegations()
            #expect(items.first?.id == "dlg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/delegations")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func acceptDelegationPostsToAcceptRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.delegationJSON)}"#)
            let client = makeStubClient()
            let item = try await client.acceptDelegation(id: "dlg 1")
            #expect(item.id == "dlg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.absoluteString.hasSuffix("/api/delegations/dlg%201/accept") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func rejectDelegationPostsToRejectRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.delegationJSON)}"#)
            let client = makeStubClient()
            _ = try await client.rejectDelegation(id: "dlg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/delegations/dlg_1/reject")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func cancelDelegationPostsToCancelRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.delegationJSON)}"#)
            let client = makeStubClient()
            _ = try await client.cancelDelegation(id: "dlg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/delegations/dlg_1/cancel")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func delegationCancelConflictBecomesConflictError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"conflict"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("conflict")) {
                _ = try await client.cancelDelegation(id: "dlg_1")
            }
        }
    }

    @Test func delegationDecodesServerShape() throws {
        let delegation = try decodeFixture(Self.delegationJSON, as: Delegation.self)
        #expect(delegation.id == "dlg_1")
        #expect(delegation.executor == .claudeCode)
        #expect(delegation.project == "web")
        #expect(delegation.brief == "Fix the tests")
        #expect(delegation.dependsOn == [])
        #expect(delegation.status == .review)
        #expect(delegation.result == "all green")
        #expect(delegation.startedAt == 1734600000000)
        #expect(delegation.createdAt == 1)
        #expect(delegation.updatedAt == 2)
    }

    @Test func delegationToleratesUnknownValuesAndFields() throws {
        let json = #"{"id":"dlg_1","executor":"gpt-5","project":"","brief":"","dependsOn":["dlg_0"],"status":"shipped","result":"","startedAt":null,"createdAt":1,"updatedAt":2,"future":[]}"#
        let delegation = try decodeFixture(json, as: Delegation.self)
        #expect(delegation.executor == .unknown)
        #expect(delegation.status == .unknown)
        #expect(delegation.dependsOn == ["dlg_0"])
        #expect(delegation.startedAt == nil)
    }
}