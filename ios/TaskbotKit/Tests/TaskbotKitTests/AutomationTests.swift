import Foundation
import Testing

@testable import TaskbotKit

/// The Automation screen's requests, bodies and decodings. Like the other stub tests these share
/// the stub's static state, so they are members of the `.serialized` `StubbedTests` suite.
extension StubbedTests {
    private static let activityJSON = #"{"id":7,"botId":"bot_1","botName":"Taskbot","origin":"self","tool":"search_history","decision":"allow","at":1734500000000}"#

    private static let routineJSON = #"{"id":"rtn_1","botId":"bot_1","name":"Weekly recap","prompt":"Recap my week","schedule":"0 16 * * 5","timezone":"UTC","enabled":true,"nextRunAt":1734600000000,"lastRunAt":1734000000000,"description":"Every Friday at 4pm"}"#

    private static let permissionJSON = #"{"id":"prm_1","slug":"GOOGLECALENDAR_CREATE_EVENT","account":"acc_1","recipient":"*","mode":"needs_approval","unattended":false,"createdAt":1734400000000}"#

    private static let briefingJSON = #"{"morningEnabled":true,"morningTime":"07:30","eveningEnabled":false,"eveningTime":"18:00","weeklyEnabled":true,"weeklyDay":5,"weeklyTime":"16:00","prepEnabled":true,"prepLeadMin":30,"conflictsEnabled":false,"followupEnabled":false,"timezone":"Europe/London"}"#

    // MARK: - autonomy

    @Test func automationAutonomyGetSendsNoBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"paused":true}"#)
            let client = makeStubClient()
            let pause = try await client.autonomy()
            #expect(pause.paused == true)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/autonomy")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func automationSetAutonomyPausedSendsPaused() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"paused":false}"#)
            let client = makeStubClient()
            let pause = try await client.setAutonomyPaused(paused: false)
            #expect(pause.paused == false)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/autonomy")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            #expect((object as? [String: Bool])?["paused"] == false)
        }
    }

    @Test func automationActivityGetSendsLimitQuery() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"activity":[\#(Self.activityJSON)]}"#)
            let client = makeStubClient()
            let activity = try await client.autonomyActivity()
            #expect(activity.count == 1)
            #expect(activity.first?.id == 7)
            #expect(activity.first?.botName == "Taskbot")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/autonomy/activity")
            #expect(request.url?.query == "limit=100")
        }
    }

    // MARK: - budget

    @Test func automationBudgetGetSendsNoBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"perDay":100,"usedToday":3}"#)
            let client = makeStubClient()
            let budget = try await client.autonomyBudget()
            #expect(budget.perDay == 100)
            #expect(budget.usedToday == 3)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/autonomy-budget")
        }
    }

    @Test func automationSetBudgetSendsPerDay() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"perDay":250,"usedToday":3}"#)
            let client = makeStubClient()
            let budget = try await client.setAutonomyBudget(perDay: 250)
            #expect(budget.perDay == 250)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/autonomy-budget")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            let keys = Set((object as? [String: Any] ?? [:]).keys)
            #expect(keys == ["perDay"])
            #expect((object as? [String: Int])?["perDay"] == 250)
        }
    }

    // MARK: - scanner

    @Test func automationScannerGetSendsOneRequestWithNoBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"enabled":false,"intervalMin":30}"#)
            let client = makeStubClient()
            let settings = try await client.scanner()
            #expect(settings.enabled == false)
            #expect(settings.intervalMin == 30)
            #expect(StubURLProtocol.requests.count == 1)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/scanner")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func automationUpdateScannerSendsOnlyTheChangedField() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"enabled":true,"intervalMin":45}"#)
            StubURLProtocol.enqueue(json: #"{"enabled":true,"intervalMin":60}"#)
            let client = makeStubClient()
            _ = try await client.updateScanner(enabled: true)
            _ = try await client.updateScanner(intervalMin: 60)
            #expect(StubURLProtocol.requests.count == 2)
            #expect(StubURLProtocol.requests.allSatisfy { $0.httpMethod == "PUT" })
            #expect(StubURLProtocol.requests.allSatisfy { $0.url?.path == "/api/scanner" })
            let first = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any] ?? [:]
            #expect(Set(first.keys) == ["enabled"])
            #expect(first["enabled"] as? Bool == true)
            let second = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[1]) as? [String: Any] ?? [:]
            #expect(Set(second.keys) == ["intervalMin"])
            #expect(second["intervalMin"] as? Int == 60)
        }
    }

    @Test func automationScanNowPostsToNowRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"started":true}"#)
            let client = makeStubClient()
            let result = try await client.scanNow()
            #expect(result.started == true)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/scanner/now")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    // MARK: - briefings

    @Test func automationBriefingsGetDecodesSettingsEnvelope() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"settings":\#(Self.briefingJSON)}"#)
            let client = makeStubClient()
            let settings = try await client.briefings()
            #expect(settings.morningEnabled == true)
            #expect(settings.morningTime == "07:30")
            #expect(settings.weeklyDay == 5)
            #expect(settings.prepLeadMin == 30)
            #expect(settings.timezone == "Europe/London")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/briefings/settings")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func automationUpdateBriefingsSendsOnlyTheChangedField() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"settings":\#(Self.briefingJSON)}"#)
            let client = makeStubClient()
            let settings = try await client.updateBriefings(morningTime: "08:15")
            #expect(settings.morningTime == "07:30")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/briefings/settings")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            let keys = Set((object as? [String: Any] ?? [:]).keys)
            #expect(keys == ["morningTime"])
            #expect((object as? [String: String])?["morningTime"] == "08:15")
        }
    }

    // MARK: - check-ins

    @Test func automationCheckinsGetDecodesBareBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"enabled":true,"times":["09:00","16:30"],"timezone":"UTC"}"#)
            let client = makeStubClient()
            let checkins = try await client.checkins()
            #expect(checkins.enabled == true)
            #expect(checkins.times == ["09:00", "16:30"])
            #expect(checkins.timezone == "UTC")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/checkins")
        }
    }

    @Test func automationUpdateCheckinsSendsOnlyTheChangedField() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"enabled":true,"times":["09:00"],"timezone":"UTC"}"#)
            let client = makeStubClient()
            _ = try await client.updateCheckins(enabled: false)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/checkins")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            let keys = Set((object as? [String: Any] ?? [:]).keys)
            #expect(keys == ["enabled"])
            #expect((object as? [String: Bool])?["enabled"] == false)
        }
    }

    @Test func automationCheckinNowPostsToNowRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.checkInNow()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/checkins/now")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func automationCheckinNowConflictCarriesTheServerMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"Your main bot is busy."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("Your main bot is busy.")) {
                try await client.checkInNow()
            }
        }
    }

    // MARK: - notification hours

    @Test func automationNotificationHoursGetDecodesBareBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"workStart":"09:00","workEnd":"18:00","timezone":"UTC"}"#)
            let client = makeStubClient()
            let hours = try await client.notificationHours()
            #expect(hours.workStart == "09:00")
            #expect(hours.workEnd == "18:00")
            #expect(hours.timezone == "UTC")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/inbox/settings")
        }
    }

    @Test func automationUpdateNotificationHoursSendsOnlyTheChangedField() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"workStart":"08:30","workEnd":"18:00","timezone":"UTC"}"#)
            let client = makeStubClient()
            _ = try await client.updateNotificationHours(timezone: "Europe/London")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PUT")
            #expect(request.url?.path == "/api/inbox/settings")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            let keys = Set((object as? [String: Any] ?? [:]).keys)
            #expect(keys == ["timezone"])
            #expect((object as? [String: String])?["timezone"] == "Europe/London")
        }
    }

    // MARK: - routines

    @Test func automationRoutinesListsBotRoutines() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"routines":[\#(Self.routineJSON)]}"#)
            let client = makeStubClient()
            let routines = try await client.routines(botId: "bot 1")
            #expect(routines.first?.name == "Weekly recap")
            #expect(routines.first?.nextRunAt == 1734600000000)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.absoluteString.hasSuffix("/api/bots/bot%201/routines") == true)
        }
    }

    @Test func automationSetRoutineEnabledSendsEnabled() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"routine":\#(Self.routineJSON)}"#)
            let client = makeStubClient()
            let routine = try await client.setRoutineEnabled(id: "rtn_1", enabled: false)
            #expect(routine.enabled == true)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/routines/rtn_1")
            let object = try JSONSerialization.jsonObject(with: StubURLProtocol.bodies.first ?? Data())
            let keys = Set((object as? [String: Any] ?? [:]).keys)
            #expect(keys == ["enabled"])
            #expect((object as? [String: Bool])?["enabled"] == false)
        }
    }

    @Test func automationSetRoutineEnabledConflictCarriesTheServerMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"This bot is at its routine limit."}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("This bot is at its routine limit.")) {
                try await client.setRoutineEnabled(id: "rtn_1", enabled: true)
            }
        }
    }

    @Test func automationRunRoutinePostsToRunRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.runRoutine(id: "rtn_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/routines/rtn_1/run")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func automationDeleteRoutineDeletes() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteRoutine(id: "rtn_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/routines/rtn_1")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    // MARK: - permissions

    @Test func automationPermissionsListsRules() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"rules":[\#(Self.permissionJSON)]}"#)
            let client = makeStubClient()
            let rules = try await client.permissions()
            #expect(rules.first?.slug == "GOOGLECALENDAR_CREATE_EVENT")
            #expect(rules.first?.mode == .needsApproval)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/permissions")
        }
    }

    // MARK: - decoding

    @Test func automationActivityEntryDecodesAndToleratesUnknownEnums() throws {
        let entry = try decodeFixture(Self.activityJSON, as: AutomationActivityEntry.self)
        #expect(entry.origin == .selfOrigin)
        #expect(entry.decision == .allow)

        let future = #"{"id":1,"botId":"bot_1","botName":"Taskbot","origin":"swarm","tool":"x","decision":"maybe","at":1}"#
        let tolerated = try decodeFixture(future, as: AutomationActivityEntry.self)
        #expect(tolerated.origin == .unknown)
        #expect(tolerated.decision == .unknown)
    }

    @Test func automationBudgetDecodes() throws {
        let budget = try decodeFixture(#"{"perDay":0,"usedToday":0}"#, as: AutonomyBudget.self)
        #expect(budget.perDay == 0)
        #expect(budget.usedToday == 0)
    }

    @Test func automationScannerDecodesAndIgnoresUnknownFields() throws {
        let settings = try decodeFixture(
            #"{"enabled":true,"intervalMin":15,"nextAt":1734600000000}"#,
            as: AutomationScannerSettings.self
        )
        #expect(settings.enabled == true)
        #expect(settings.intervalMin == 15)
    }

    @Test func automationBriefingSettingsDecodes() throws {
        let settings = try decodeFixture(Self.briefingJSON, as: AutomationBriefingSettings.self)
        #expect(settings.eveningTime == "18:00")
        #expect(settings.weeklyTime == "16:00")
        #expect(settings.conflictsEnabled == false)
        #expect(settings.followupEnabled == false)
    }

    @Test func automationCheckinsDecodesAndDefaultsMissingTimes() throws {
        let checkins = try decodeFixture(#"{"enabled":false,"timezone":"Asia/Tokyo"}"#, as: AutomationCheckins.self)
        #expect(checkins.enabled == false)
        #expect(checkins.times.isEmpty)
        #expect(checkins.timezone == "Asia/Tokyo")
    }

    @Test func automationNotificationHoursDecodes() throws {
        let hours = try decodeFixture(#"{"workStart":"22:00","workEnd":"06:00","timezone":"America/New_York"}"#, as: AutomationNotificationHours.self)
        #expect(hours.workStart == "22:00")
        #expect(hours.workEnd == "06:00")
        #expect(hours.timezone == "America/New_York")
    }

    @Test func automationRoutineDecodesNullRunTimes() throws {
        let json = #"{"id":"rtn_2","botId":"bot_1","name":"Paused","prompt":"p","schedule":"event:x","timezone":"UTC","enabled":false,"nextRunAt":null,"lastRunAt":null}"#
        let routine = try decodeFixture(json, as: AutomationRoutine.self)
        #expect(routine.nextRunAt == nil)
        #expect(routine.lastRunAt == nil)
        #expect(routine.description.isEmpty)
    }

    @Test func automationPermissionRuleDecodesAndToleratesUnknownMode() throws {
        let rule = try decodeFixture(Self.permissionJSON, as: AutomationPermissionRule.self)
        #expect(rule.mode == .needsApproval)
        #expect(rule.account == "acc_1")

        let future = #"{"id":"prm_2","slug":"x","account":"*","recipient":"*","mode":"sometimes","unattended":true,"createdAt":1}"#
        let tolerated = try decodeFixture(future, as: AutomationPermissionRule.self)
        #expect(tolerated.mode == .unknown)
        #expect(tolerated.unattended == true)
    }
}
