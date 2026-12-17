import Foundation

/// The Automation screen's routes: the autonomy pause switch and its activity, the background budget,
/// the proactive scan, briefings, routines, check-ins, notification hours and permissions.
extension TaskbotClient {
    // MARK: - autonomy

    /// `GET /api/autonomy` -> `{ paused }`.
    public func autonomy() async throws -> AutonomyPause {
        try await send(path: "/autonomy", method: "GET")
    }

    /// `PUT /api/autonomy` with `{ paused }` -> `{ paused }`.
    public func setAutonomyPaused(paused: Bool) async throws -> AutonomyPause {
        struct Body: Encodable, Sendable { let paused: Bool }
        return try await send(path: "/autonomy", method: "PUT", body: Body(paused: paused))
    }

    /// `GET /api/autonomy/activity?limit=100` -> `{ activity }`.
    public func autonomyActivity(limit: Int = 100) async throws -> [AutomationActivityEntry] {
        let response: AutomationActivityResponse = try await send(
            path: "/autonomy/activity?limit=\(limit)",
            method: "GET"
        )
        return response.activity
    }

    // MARK: - background budget

    /// `GET /api/autonomy-budget` -> `{ perDay, usedToday }`.
    public func autonomyBudget() async throws -> AutonomyBudget {
        try await send(path: "/autonomy-budget", method: "GET")
    }

    /// `PUT /api/autonomy-budget` with `{ perDay }` -> `{ perDay, usedToday }`.
    public func setAutonomyBudget(perDay: Int) async throws -> AutonomyBudget {
        struct Body: Encodable, Sendable { let perDay: Int }
        return try await send(path: "/autonomy-budget", method: "PUT", body: Body(perDay: perDay))
    }

    // MARK: - scanner

    /// `GET /api/scanner` -> `{ enabled, intervalMin }`. Reads only; a screen never writes on load.
    public func scanner() async throws -> AutomationScannerSettings {
        try await send(path: "/scanner", method: "GET")
    }

    /// `PUT /api/scanner` with the partial settings, `enabled` and `intervalMin` either sent or left out.
    /// `intervalMin` must be an integer in 15..1440.
    public func updateScanner(enabled: Bool? = nil, intervalMin: Int? = nil) async throws -> AutomationScannerSettings {
        let response: AutomationScannerSettings = try await send(
            path: "/scanner",
            method: "PUT",
            body: ScannerBody(enabled: enabled, intervalMin: intervalMin)
        )
        return response
    }

    /// `POST /api/scanner/now` -> `{ started }`.
    public func scanNow() async throws -> AutomationScanStarted {
        try await send(path: "/scanner/now", method: "POST")
    }

    // MARK: - briefings

    /// `GET /api/briefings/settings` -> `{ settings }`.
    public func briefings() async throws -> AutomationBriefingSettings {
        let response: AutomationBriefingSettingsResponse = try await send(path: "/briefings/settings", method: "GET")
        return response.settings
    }

    /// `PUT /api/briefings/settings` with the partial settings -> `{ settings }`.
    public func updateBriefings(
        morningEnabled: Bool? = nil,
        morningTime: String? = nil,
        eveningEnabled: Bool? = nil,
        eveningTime: String? = nil,
        weeklyEnabled: Bool? = nil,
        weeklyDay: Int? = nil,
        weeklyTime: String? = nil,
        prepEnabled: Bool? = nil,
        prepLeadMin: Int? = nil,
        conflictsEnabled: Bool? = nil,
        followupEnabled: Bool? = nil,
        timezone: String? = nil
    ) async throws -> AutomationBriefingSettings {
        let body = BriefingsBody(
            morningEnabled: morningEnabled,
            morningTime: morningTime,
            eveningEnabled: eveningEnabled,
            eveningTime: eveningTime,
            weeklyEnabled: weeklyEnabled,
            weeklyDay: weeklyDay,
            weeklyTime: weeklyTime,
            prepEnabled: prepEnabled,
            prepLeadMin: prepLeadMin,
            conflictsEnabled: conflictsEnabled,
            followupEnabled: followupEnabled,
            timezone: timezone
        )
        let response: AutomationBriefingSettingsResponse = try await send(
            path: "/briefings/settings",
            method: "PUT",
            body: body
        )
        return response.settings
    }

    // MARK: - check-ins

    /// `GET /api/checkins` -> `{ enabled, times, timezone }`.
    public func checkins() async throws -> AutomationCheckins {
        try await send(path: "/checkins", method: "GET")
    }

    /// `PUT /api/checkins` with the partial settings -> `{ enabled, times, timezone }`.
    /// The server drops times that are not `HH:MM`, keeps at most six, and keeps any field the
    /// body leaves out.
    public func updateCheckins(enabled: Bool? = nil, times: [String]? = nil, timezone: String? = nil) async throws -> AutomationCheckins {
        let response: AutomationCheckins = try await send(
            path: "/checkins",
            method: "PUT",
            body: CheckinsBody(enabled: enabled, times: times, timezone: timezone)
        )
        return response
    }

    /// `POST /api/checkins/now` -> `{ ok }`, or 409 with the server's message.
    public func checkInNow() async throws {
        let response: OkResponse = try await send(path: "/checkins/now", method: "POST")
        _ = response
    }

    // MARK: - notification hours

    /// `GET /api/inbox/settings` -> `{ workStart, workEnd, timezone }`.
    public func notificationHours() async throws -> AutomationNotificationHours {
        try await send(path: "/inbox/settings", method: "GET")
    }

    /// `PUT /api/inbox/settings` with the partial settings -> `{ workStart, workEnd, timezone }`.
    /// Like the other settings routes the server keeps any field the body leaves out, so a
    /// partial call cannot save the placeholder `09:00–18:00 UTC` by accident.
    public func updateNotificationHours(workStart: String? = nil, workEnd: String? = nil, timezone: String? = nil) async throws -> AutomationNotificationHours {
        let response: AutomationNotificationHours = try await send(
            path: "/inbox/settings",
            method: "PUT",
            body: NotificationHoursBody(workStart: workStart, workEnd: workEnd, timezone: timezone)
        )
        return response
    }

    // MARK: - routines

    /// `GET /api/bots/:id/routines` -> `{ routines }`.
    public func routines(botId: String) async throws -> [AutomationRoutine] {
        let response: AutomationRoutinesResponse = try await send(
            path: "/bots/\(Self.escaped(botId))/routines",
            method: "GET"
        )
        return response.routines
    }

    /// `PATCH /api/routines/:id` with `{ enabled }` -> `{ routine }`. 409 when the bot is at its
    /// routine limit and the routine is being turned back on.
    public func setRoutineEnabled(id: String, enabled: Bool) async throws -> AutomationRoutine {
        struct Body: Encodable, Sendable { let enabled: Bool }
        let response: AutomationRoutineResponse = try await send(
            path: "/routines/\(Self.escaped(id))",
            method: "PATCH",
            body: Body(enabled: enabled)
        )
        return response.routine
    }

    /// `POST /api/routines/:id/run` -> `{ ok }`. 409 when the routine is already running.
    public func runRoutine(id: String) async throws {
        let response: OkResponse = try await send(path: "/routines/\(Self.escaped(id))/run", method: "POST")
        _ = response
    }

    /// `DELETE /api/routines/:id` -> `{ ok }`.
    public func deleteRoutine(id: String) async throws {
        let response: OkResponse = try await send(path: "/routines/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }

    // MARK: - permissions

    /// `GET /api/permissions` -> `{ rules }`. The server refuses changes from a phone, so this is
    /// the only call a phone makes here.
    public func permissions() async throws -> [AutomationPermissionRule] {
        let response: AutomationPermissionsResponse = try await send(path: "/permissions", method: "GET")
        return response.rules
    }
}

/// `{ enabled?, intervalMin? }` for `PUT /api/scanner`; nil fields are left out entirely.
private struct ScannerBody: Encodable, Sendable {
    let enabled: Bool?
    let intervalMin: Int?

    private enum CodingKeys: String, CodingKey {
        case enabled
        case intervalMin
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(enabled, forKey: .enabled)
        try c.encodeIfPresent(intervalMin, forKey: .intervalMin)
    }
}

/// The partial `PUT /api/briefings/settings` body; only the fields the user changed are sent.
private struct BriefingsBody: Encodable, Sendable {
    let morningEnabled: Bool?
    let morningTime: String?
    let eveningEnabled: Bool?
    let eveningTime: String?
    let weeklyEnabled: Bool?
    let weeklyDay: Int?
    let weeklyTime: String?
    let prepEnabled: Bool?
    let prepLeadMin: Int?
    let conflictsEnabled: Bool?
    let followupEnabled: Bool?
    let timezone: String?

    private enum CodingKeys: String, CodingKey {
        case morningEnabled
        case morningTime
        case eveningEnabled
        case eveningTime
        case weeklyEnabled
        case weeklyDay
        case weeklyTime
        case prepEnabled
        case prepLeadMin
        case conflictsEnabled
        case followupEnabled
        case timezone
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(morningEnabled, forKey: .morningEnabled)
        try c.encodeIfPresent(morningTime, forKey: .morningTime)
        try c.encodeIfPresent(eveningEnabled, forKey: .eveningEnabled)
        try c.encodeIfPresent(eveningTime, forKey: .eveningTime)
        try c.encodeIfPresent(weeklyEnabled, forKey: .weeklyEnabled)
        try c.encodeIfPresent(weeklyDay, forKey: .weeklyDay)
        try c.encodeIfPresent(weeklyTime, forKey: .weeklyTime)
        try c.encodeIfPresent(prepEnabled, forKey: .prepEnabled)
        try c.encodeIfPresent(prepLeadMin, forKey: .prepLeadMin)
        try c.encodeIfPresent(conflictsEnabled, forKey: .conflictsEnabled)
        try c.encodeIfPresent(followupEnabled, forKey: .followupEnabled)
        try c.encodeIfPresent(timezone, forKey: .timezone)
    }
}

/// The partial `PUT /api/checkins` body.
private struct CheckinsBody: Encodable, Sendable {
    let enabled: Bool?
    let times: [String]?
    let timezone: String?

    private enum CodingKeys: String, CodingKey {
        case enabled
        case times
        case timezone
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(enabled, forKey: .enabled)
        try c.encodeIfPresent(times, forKey: .times)
        try c.encodeIfPresent(timezone, forKey: .timezone)
    }
}

/// The partial `PUT /api/inbox/settings` body.
private struct NotificationHoursBody: Encodable, Sendable {
    let workStart: String?
    let workEnd: String?
    let timezone: String?

    private enum CodingKeys: String, CodingKey {
        case workStart
        case workEnd
        case timezone
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(workStart, forKey: .workStart)
        try c.encodeIfPresent(workEnd, forKey: .workEnd)
        try c.encodeIfPresent(timezone, forKey: .timezone)
    }
}
