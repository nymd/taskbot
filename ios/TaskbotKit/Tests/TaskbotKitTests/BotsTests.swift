import Foundation
import Testing

@testable import TaskbotKit

/// Bots feature: requests, responses and model decoding, built from the server code.
extension StubbedTests {
    private static let botJSON = #"{"id":"bot_1","name":"Taskbot","label":"","description":"","instructions":"","avatarShape":"heart","avatarColor":"blue","mode":"personal","isPrimary":true,"kind":"agent","pinned":false,"effort":"high","voice":"eve","voiceSpeed":1.0,"voiceLanguage":"en","generation":1,"unread":0,"lastPreview":null,"lastActivityAt":1,"createdAt":1}"#

    private static let skillJSON = #"{"id":"skl_1","botId":"bot_1","name":"Weekly report","description":"When asked","body":"1. gather\n2. write","createdAt":2,"updatedAt":3}"#

    private static let memoryJSON = #"{"id":"mem_1","botId":"bot_1","text":"Lives in Berlin","createdAt":1734500000000,"source":"learned"}"#

    // MARK: - bots

    @Test func botsCreateSendsNameShapeColorAndMode() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"bot":\#(Self.botJSON)}"#)
            let client = makeStubClient()
            let bot = try await client.createBot(name: "Helper", avatarShape: .heart, avatarColor: .blue, mode: .personal)
            #expect(bot.id == "bot_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(object["name"] == "Helper")
            #expect(object["avatarShape"] == "heart")
            #expect(object["avatarColor"] == "blue")
            #expect(object["mode"] == "personal")
        }
    }

    @Test func botsUpdateSendsOnlyChangedFields() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"bot":\#(Self.botJSON)}"#)
            let client = makeStubClient()
            let bot = try await client.updateBot(id: "bot_1", patch: BotPatch(name: "Renamed", effort: .xhigh))
            #expect(bot.id == "bot_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/bots/bot_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(Set(object.keys) == ["name", "effort"])
            #expect(object["name"] as? String == "Renamed")
            #expect(object["effort"] as? String == "xhigh")
        }
    }

    @Test func botsDeleteHitsBotRouteAndDecodesOk() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteBot(id: "bot 1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsMakePrimaryPostsToPrimaryRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.makeBotPrimary(id: "bot_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/primary")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    // MARK: - settings, memories, skills

    @Test func botsSettingsLoadsBundle() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"memories":[\#(Self.memoryJSON)],"skills":[\#(Self.skillJSON)],"routines":[],"tasks":[],"memory":{"lastConsolidatedAt":null,"historyChars":10,"compactAtChars":100,"lastCompaction":null}}"#)
            let client = makeStubClient()
            let settings = try await client.botSettings(id: "bot_1")
            #expect(settings.memories.first?.id == "mem_1")
            #expect(settings.skills.first?.id == "skl_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/bots/bot_1/settings")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsDeleteMemoryHitsMemoriesRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteBotMemory(id: "mem_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/memories/mem_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsCreateSkillSendsNameDescriptionAndBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"skill":\#(Self.skillJSON)}"#)
            let client = makeStubClient()
            let skill = try await client.createBotSkill(id: "bot_1", name: "Weekly report", description: "When asked", body: "1. gather")
            #expect(skill.id == "skl_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/skills")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(object["name"] == "Weekly report")
            #expect(object["description"] == "When asked")
            #expect(object["body"] == "1. gather")
        }
    }

    @Test func botsUpdateSkillPatchesSkillRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"skill":\#(Self.skillJSON)}"#)
            let client = makeStubClient()
            let skill = try await client.updateBotSkill(id: "skl_1", name: "Renamed", description: "", body: "steps")
            #expect(skill.id == "skl_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/skills/skl_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(object["name"] == "Renamed")
            #expect(object["body"] == "steps")
        }
    }

    @Test func botsDeleteSkillHitsSkillRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteBotSkill(id: "skl_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/skills/skl_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    // MARK: - files

    @Test func botsFilesListsWithEncodedPath() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"status":"ok","path":"reports","files":[{"name":"q1.txt","size":12,"modifiedAt":1734500000000,"isDir":false}]}"#)
            let client = makeStubClient()
            let listing = try await client.botFiles(id: "bot_1", path: "reports/2025 q1")
            #expect(listing.status == .ok)
            #expect(listing.files.first?.name == "q1.txt")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            let query = request.url?.query ?? ""
            #expect(query == "path=reports%2F2025%20q1")
            #expect(request.url?.path == "/api/bots/bot_1/files")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsFilesWakeSendsWakeFlagWithLongTimeout() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"status":"asleep","path":"","files":[]}"#)
            let client = makeStubClient()
            let listing = try await client.botFiles(id: "bot_1", wake: true)
            #expect(listing.status == .asleep)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.query == "path=&wake=1")
            #expect(request.timeoutInterval == 200)
        }
    }

    @Test func botsDownloadPostsPathAndReturnsUrl() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"url":"/api/desktop-files/tok123"}"#)
            let client = makeStubClient()
            let url = try await client.downloadBotFile(id: "bot_1", path: "reports/q1.txt")
            #expect(url == "/api/desktop-files/tok123")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/files/download")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect(request.timeoutInterval == 200)
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(try JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(object["path"] == "reports/q1.txt")
        }
    }

    @Test func botsFileBytesSendTokenToSameServerOnly() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "x", headers: ["Content-Disposition": "attachment; filename=\"q1.txt\""])
            let client = makeStubClient()
            let relative = try await client.fetchBotFileBytes(from: "https://office.example.ts.net/api/desktop-files/tok123")
            #expect(relative.data == Data("x".utf8))
            #expect(relative.fileName == "q1.txt")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/desktop-files/tok123")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsFileBytesStripsApiFromRelativeUrl() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "x", headers: ["Content-Disposition": "attachment; filename=\"q1.txt\""])
            let client = makeStubClient()
            let result = try await client.fetchBotFileBytes(from: "/api/desktop-files/tok")
            #expect(result.fileName == "q1.txt")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/desktop-files/tok")
            #expect(request.url?.host == "office.example.ts.net")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func botsFileBytesUnauthorizedOnSameServer() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 401, json: #"{"error":"expired"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.unauthorized) {
                _ = try await client.fetchBotFileBytes(from: "/api/desktop-files/tok")
            }
        }
    }

    @Test func botsFileBytesOmitTokenOnAnotherHost() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "x")
            let client = makeStubClient()
            _ = try await client.fetchBotFileBytes(from: "https://other.example.com/api/desktop-files/tok123")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.host == "other.example.com")
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        }
    }

    // MARK: - decoding

    @Test func botsMemoryDecodesWithUnknownSourceTolerated() throws {
        let memory = try decodeFixture(Self.memoryJSON, as: BotMemory.self)
        #expect(memory.id == "mem_1")
        #expect(memory.botId == "bot_1")
        #expect(memory.text == "Lives in Berlin")
        #expect(memory.createdAt == 1734500000000)
        #expect(memory.source == .learned)

        let unknown = try decodeFixture(#"{"id":"mem_2","botId":"bot_1","text":"t","createdAt":1,"source":"dream"}"#, as: BotMemory.self)
        #expect(unknown.source == .unknown)

        let missing = try decodeFixture(#"{"id":"mem_3","botId":"bot_1","text":"t","createdAt":1}"#, as: BotMemory.self)
        #expect(missing.source == .chat)
    }

    @Test func botsSkillDecodes() throws {
        let skill = try decodeFixture(Self.skillJSON, as: BotSkill.self)
        #expect(skill.id == "skl_1")
        #expect(skill.botId == "bot_1")
        #expect(skill.name == "Weekly report")
        #expect(skill.description == "When asked")
        #expect(skill.body == "1. gather\n2. write")
        #expect(skill.createdAt == 2)
        #expect(skill.updatedAt == 3)
    }

    @Test func botsSettingsDecodesAndIgnoresOtherSections() throws {
        let settings = try decodeFixture(
            #"{"memories":[\#(Self.memoryJSON)],"skills":[],"routines":[{"id":"r1"}],"tasks":[],"memory":{"lastConsolidatedAt":null,"historyChars":1,"compactAtChars":2,"lastCompaction":null}}"#,
            as: BotSettingsResponse.self
        )
        #expect(settings.memories.count == 1)
        #expect(settings.skills.isEmpty)
    }

    @Test func botsFileListingDecodesEveryStatus() throws {
        let ok = try decodeFixture(
            #"{"status":"ok","path":"a/b","files":[{"name":"f.txt","size":7,"modifiedAt":9,"isDir":false}]}"#,
            as: BotFileListing.self
        )
        #expect(ok.status == .ok)
        #expect(ok.path == "a/b")
        #expect(ok.files.first == BotFile(name: "f.txt", size: 7, modifiedAt: 9, isDir: false))
        #expect(ok.error == nil)

        let asleep = try decodeFixture(#"{"status":"asleep","path":"","files":[]}"#, as: BotFileListing.self)
        #expect(asleep.status == .asleep)

        let failed = try decodeFixture(#"{"status":"error","path":"","files":[],"error":"boom"}"#, as: BotFileListing.self)
        #expect(failed.status == .error)
        #expect(failed.error == "boom")

        let future = try decodeFixture(#"{"status":"dreaming","path":"","files":[]}"#, as: BotFileListing.self)
        #expect(future.status == .unknown)
    }

    @Test func botsDownloadResponseDecodesUrl() throws {
        let response = try decodeFixture(#"{"url":"/api/desktop-files/tok123"}"#, as: BotDownloadResponse.self)
        #expect(response.url == "/api/desktop-files/tok123")
    }

    @Test func botsPatchOmitsNilFields() throws {
        let data = try JSONEncoder().encode(BotPatch(name: "Renamed"))
        let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: String])
        #expect(object == ["name": "Renamed"])
    }

    @Test func botsEnvelopeDecodesBot() throws {
        let envelope = try decodeFixture(#"{"bot":\#(Self.botJSON)}"#, as: BotEnvelope.self)
        #expect(envelope.bot.id == "bot_1")
        #expect(envelope.bot.name == "Taskbot")
    }

    // MARK: - download helpers

    @Test func botsIsSameServerComparesSchemeHostAndPort() throws {
        let base = URL(string: "https://office.example.ts.net")!
        #expect(TaskbotClient.isSameServer(URL(string: "https://office.example.ts.net/api/desktop-files/t")!, baseURL: base))
        #expect(TaskbotClient.isSameServer(URL(string: "https://office.example.ts.net:443/api/desktop-files/t")!, baseURL: base))
        #expect(!TaskbotClient.isSameServer(URL(string: "https://other.example.com/api/desktop-files/t")!, baseURL: base))
        #expect(!TaskbotClient.isSameServer(URL(string: "http://office.example.ts.net/api/desktop-files/t")!, baseURL: base))
        #expect(!TaskbotClient.isSameServer(URL(string: "https://office.example.ts.net:8443/api/desktop-files/t")!, baseURL: base))
    }

    @Test func botsFileNameParsesContentDisposition() throws {
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"q1.txt\"; filename*=UTF-8''q1%2Etxt") == "q1.txt")
        #expect(TaskbotClient.fileName(from: "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf") == "résumé.pdf")
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"notes.txt\"") == "notes.txt")
        #expect(TaskbotClient.fileName(from: nil) == nil)
        #expect(TaskbotClient.fileName(from: "inline") == nil)
    }

    @Test func botsFileNameKeepsLastPathComponentOnly() throws {
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"../../etc/passwd\"") == "passwd")
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"..\\windows\\system32\"") == "system32")
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"/api/desktop-files/report.txt\"") == "report.txt")
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"..\"") == nil)
        #expect(TaskbotClient.fileName(from: "attachment; filename=\".\"") == nil)
        #expect(TaskbotClient.fileName(from: "attachment; filename*=UTF-8''%2E%2E") == nil)
        #expect(TaskbotClient.fileName(from: "attachment; filename=\"reports/..\"") == nil)
    }

    @Test func botsFileBytesFallBackToUrlPathName() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "x")
            let client = makeStubClient()
            let result = try await client.fetchBotFileBytes(from: "https://office.example.ts.net/api/desktop-files/tok123")
            #expect(result.fileName == "tok123")
        }
    }
}
