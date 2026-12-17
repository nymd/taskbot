import Foundation
import Testing

@testable import TaskbotKit

/// The Connected apps requests and the decoding of their replies. The fixtures are shaped from
/// `server/src/routes.ts` (`GET /api/apps`, `PATCH /api/apps/:slug/accounts/:id`, the two DELETEs
/// and `GET /api/policies`) and from `toAccount` in `server/src/app-accounts.ts`.
extension StubbedTests {
    /// One account exactly as `toAccount` builds it: alias present, provider identity and createdAt.
    private static let accountJSON = #"{"id":"ca_1","toolkit":"gmail","alias":"work","status":"ACTIVE","displayName":"me@example.com","createdAt":"2026-01-02T03:04:05.000Z"}"#

    /// A `connectedApps` entry: a whole `Toolkit` plus `connected: true` and its accounts.
    private static let appJSON = #"{"slug":"gmail","name":"Gmail","logo":"https://cdn.example.com/gmail.png","description":"Email and calendar","categories":["email"],"managedAuth":false,"noAuth":false,"connected":true,"accounts":[\#(StubbedTests.accountJSON)]}"#

    /// The whole `GET /api/apps` envelope, including the catalogue fields the phone ignores.
    private static let appsJSON = #"{"apps":[\#(StubbedTests.appJSON)],"connected":["gmail"],"connectedApps":[\#(StubbedTests.appJSON)],"categories":["email"],"groups":[],"total":1,"accounts":{"gmail":[\#(StubbedTests.accountJSON)]}}"#

    @Test func connectionsAppsRequestUsesLimitOneAndDecodesConnectedApps() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: Self.appsJSON)
            let client = makeStubClient()
            let apps = try await client.connectionApps()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/apps")
            #expect(request.url?.query == "limit=1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect(apps.count == 1)
            let app = try #require(apps.first)
            #expect(app.slug == "gmail")
            #expect(app.name == "Gmail")
            #expect(app.logo == "https://cdn.example.com/gmail.png")
            #expect(app.description == "Email and calendar")
            let account = try #require(app.accounts.first)
            #expect(account.id == "ca_1")
            #expect(account.toolkit == "gmail")
            #expect(account.alias == "work")
            #expect(account.status == .active)
            #expect(account.displayName == "me@example.com")
            #expect(account.createdAt == "2026-01-02T03:04:05.000Z")
            #expect(account.label == "work")
            #expect(account.isExpired == false)
        }
    }

    @Test func connectionsAppsUnauthorizedBecomesUnauthorizedError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 401, json: #"{"error":"unauthenticated"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.unauthorized) {
                _ = try await client.connectionApps()
            }
        }
    }

    @Test func connectionsAppsMissingBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.connectionApps()
            }
        }
    }

    @Test func connectionsRenameAccountSendsAliasAndReturnsAccount() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"account":\#(StubbedTests.accountJSON)}"#)
            let client = makeStubClient()
            let account = try await client.renameConnectionAccount(slug: "gmail", accountID: "ca_1", alias: "work")
            #expect(account.alias == "work")
            #expect(account.status == .active)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/apps/gmail/accounts/ca_1")
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let body = StubURLProtocol.bodies.first ?? Data()
            #expect(!body.isEmpty)
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["alias"] == "work")
        }
    }

    @Test func connectionsRenameAccountInvalidLabelIsAServerError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 400, json: #"{"error":"Labels use a-z, 0-9, - and _ (max 32 characters)."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.server(400, "Labels use a-z, 0-9, - and _ (max 32 characters).")) {
                _ = try await client.renameConnectionAccount(slug: "gmail", accountID: "ca_1", alias: "Work!")
            }
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/apps/gmail/accounts/ca_1")
        }
    }

    @Test func connectionsRenameAccountTakenLabelIsAConflict() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"gmail already has an account labelled \"work\"."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("gmail already has an account labelled \"work\".")) {
                _ = try await client.renameConnectionAccount(slug: "gmail", accountID: "ca_1", alias: "work")
            }
        }
    }

    @Test func connectionsDisconnectAccountSendsDelete() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.disconnectConnectionAccount(slug: "gmail", accountID: "ca_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/apps/gmail/accounts/ca_1")
            #expect(StubURLProtocol.bodies.first?.isEmpty ?? true)
        }
    }

    @Test func connectionsDisconnectAppSendsDelete() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.disconnectConnection(slug: "gmail")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/apps/gmail")
            #expect(StubURLProtocol.bodies.first?.isEmpty ?? true)
        }
    }

    @Test func connectionsPoliciesRequestDecodesModes() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"policies":[{"tool":"GMAIL@work","mode":"always_allow"},{"tool":"GDRIVE","mode":"blocked"},{"tool":"SLACK","mode":"something_new"}]}"#)
            let client = makeStubClient()
            let policies = try await client.connectionPolicies()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/policies")
            #expect(policies.count == 3)
            #expect(policies[0].tool == "GMAIL@work")
            #expect(policies[0].mode == .alwaysAllow)
            #expect(policies[1].mode == .blocked)
            #expect(policies[2].mode == .unknown)
        }
    }

    @Test func connectionsAccountDecodesNullAliasAndMissingOptionals() throws {
        // `toAccount` sends `alias: null` for an unlabelled account and omits displayName/createdAt.
        let json = #"{"id":"ca_2","toolkit":"gmail","alias":null,"status":"EXPIRED"}"#
        let account = try decodeFixture(json, as: ConnectionsAccount.self)
        #expect(account.id == "ca_2")
        #expect(account.toolkit == "gmail")
        #expect(account.alias == nil)
        #expect(account.status == .expired)
        #expect(account.displayName == nil)
        #expect(account.createdAt == nil)
        #expect(account.label == "Unnamed")
        #expect(account.isExpired == true)
    }

    @Test func connectionsAccountUnknownStatusDecodesToUnknown() throws {
        let json = #"{"id":"ca_3","toolkit":"gmail","alias":null,"status":"INITIALIZING"}"#
        let account = try decodeFixture(json, as: ConnectionsAccount.self)
        #expect(account.status == .unknown)
        #expect(account.isExpired == false)
        // `toAccount` falls back to an empty status when the provider sends none.
        let blank = try decodeFixture(#"{"id":"ca_5","toolkit":"gmail","alias":null,"status":""}"#, as: ConnectionsAccount.self)
        #expect(blank.status == .unknown)
    }

    @Test func connectionsEnvelopesDecode() throws {
        let response = try decodeFixture(#"{"apps":[],"connected":[],"connectedApps":[],"categories":[],"groups":[],"total":0,"accounts":{}}"#, as: ConnectionsResponse.self)
        #expect(response.connectedApps.isEmpty)
        let account = try decodeFixture(#"{"account":\#(StubbedTests.accountJSON)}"#, as: ConnectionAccountResponse.self)
        #expect(account.account.id == "ca_1")
        #expect(account.account.alias == "work")
        let policies = try decodeFixture(#"{"policies":[]}"#, as: ConnectionsPoliciesResponse.self)
        #expect(policies.policies.isEmpty)
    }

    @Test func connectionsAccountRoundTripsNullAlias() throws {
        let account = ConnectionsAccount(id: "ca_4", toolkit: "gmail", alias: nil, status: .active)
        let data = try JSONEncoder().encode(account)
        let object = try JSONSerialization.jsonObject(with: data)
        let fields = try #require(object as? [String: Any])
        #expect(fields["alias"] is NSNull)
        #expect(fields["status"] as? String == "ACTIVE")
    }

    @Test func connectionsAppDecodesWithoutLogoDescriptionOrAccounts() throws {
        let json = #"{"slug":"notion","name":"Notion","connected":true}"#
        let app = try decodeFixture(json, as: ConnectionsApp.self)
        #expect(app.slug == "notion")
        #expect(app.name == "Notion")
        #expect(app.logo == nil)
        #expect(app.description == nil)
        #expect(app.accounts.isEmpty)
    }

    @Test func connectionsPolicySplitsToolAndAccount() throws {
        let json = #"{"tool":"GMAIL@work","mode":"always_allow"}"#
        let policy = try decodeFixture(json, as: ConnectionsPolicy.self)
        #expect(policy.toolName == "GMAIL")
        #expect(policy.accountName == "work")
        let bare = try decodeFixture(#"{"tool":"GDRIVE","mode":"blocked"}"#, as: ConnectionsPolicy.self)
        #expect(bare.toolName == "GDRIVE")
        #expect(bare.accountName == nil)
    }

    @Test func connectionsPolicyUnknownModeDecodesToUnknown() throws {
        let json = #"{"tool":"GDRIVE","mode":"ask_every_time"}"#
        let policy = try decodeFixture(json, as: ConnectionsPolicy.self)
        #expect(policy.mode == .unknown)
    }
}
