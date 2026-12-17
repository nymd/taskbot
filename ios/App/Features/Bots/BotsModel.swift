import Foundation
import Observation
import UIKit
import TaskbotKit

/// The Bots screen's state: the bot list plus every action the screens offer.
/// Room bots are hidden (group chats belong to the Chats screen).
@MainActor
@Observable
final class BotsModel {
    private(set) var bots: [Bot] = []
    private(set) var isLoading = false
    var loadError: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?

    /// The id of the bot just promoted to primary, so the UI updates before the next reload.
    private var primaryOverrideID: String?

    /// Whether a bot is primary: the fresh server value wins after a reload; otherwise the
    /// promotion just made in this session counts. `Bot.isPrimary` is a `let`, so the override
    /// lives here, not in the model. With an override set, exactly the overridden bot is primary.
    func isPrimary(_ bot: Bot) -> Bool {
        if let overrideID = primaryOverrideID {
            return overrideID == bot.id
        }
        return bot.isPrimary
    }

    func isPrimary(id: String) -> Bool {
        guard let bot = bot(id: id) else { return false }
        return isPrimary(bot)
    }

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    /// Bots shown in the list: rooms hidden, pinned first, primary before the rest.
    var visibleBots: [Bot] {
        bots
            .filter { $0.kind != .room }
            .sorted { lhs, rhs in
                if lhs.pinned != rhs.pinned { return lhs.pinned }
                if isPrimary(lhs) != isPrimary(rhs) { return isPrimary(lhs) }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
    }

    func bot(id: String) -> Bot? {
        bots.first { $0.id == id }
    }

    /// The General draft lives here, not in the view, so switching settings tabs does not drop it.
    var generalDrafts: [String: BotsGeneralDraft] = [:]

    /// The values each draft was seeded with. A field still equal to its seeded value is one the
    /// user has not touched: re-seeding may overwrite it, and the PATCH skips it, so a web edit
    /// is never written back over by a stale draft.
    private var seededDrafts: [String: BotsGeneralDraft] = [:]

    func draft(for bot: Bot) -> BotsGeneralDraft {
        if let existing = generalDrafts[bot.id] {
            return existing
        }
        let fresh = BotsGeneralDraft(bot: bot)
        generalDrafts[bot.id] = fresh
        seededDrafts[bot.id] = fresh
        return fresh
    }

    func saveDraft(_ draft: BotsGeneralDraft, for botID: String) {
        generalDrafts[botID] = draft
    }

    /// The seeded baseline of a bot's draft; nil when no draft exists for the bot.
    func seed(for botID: String) -> BotsGeneralDraft? {
        seededDrafts[botID]
    }

    /// Re-seeds a field the user never touched; keeps the user's edits on everything else.
    /// The baseline is the last seeded values, not the bot: after a web edit the untouched
    /// fields take the server's new values and the touched ones stay the user's.
    func reseedDraft(_ draft: BotsGeneralDraft, for bot: Bot) -> BotsGeneralDraft {
        let seed = seededDrafts[bot.id] ?? draft
        var reseeded = draft
        if reseeded.name == seed.name { reseeded.name = bot.name }
        if reseeded.label == seed.label { reseeded.label = bot.label }
        if reseeded.description == seed.description { reseeded.description = bot.description }
        if reseeded.instructions == seed.instructions { reseeded.instructions = bot.instructions }
        if reseeded.avatarShape == seed.avatarShape { reseeded.avatarShape = bot.avatarShape }
        if reseeded.avatarColor == seed.avatarColor { reseeded.avatarColor = bot.avatarColor }
        if reseeded.effort == seed.effort { reseeded.effort = bot.effort }
        if reseeded.mode == seed.mode { reseeded.mode = bot.mode }
        let freshSeed = BotsGeneralDraft(bot: bot)
        seededDrafts[bot.id] = freshSeed
        generalDrafts[bot.id] = reseeded
        return reseeded
    }

    func clearDraft(for botID: String) {
        generalDrafts[botID] = nil
        seededDrafts[botID] = nil
    }

    func replace(_ bot: Bot) {
        if let index = bots.firstIndex(where: { $0.id == bot.id }) {
            bots[index] = bot
        } else {
            bots.append(bot)
        }
    }

    func reload() async {
        guard let client else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let response = try await client.bots()
            bots = response.bots
            primaryOverrideID = nil
            loadError = nil
        } catch {
            loadError = Self.errorMessage(from: error, fallback: "Could not load bots.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    // MARK: - actions

    func create(name: String, avatarShape: AvatarShape, avatarColor: AvatarColor, mode: BotMode) async throws -> Bot {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let bot = try await client.createBot(name: name, avatarShape: avatarShape, avatarColor: avatarColor, mode: mode)
        replace(bot)
        return bot
    }

    /// Patches only `patch` fields; the server's reply replaces the stored bot.
    func update(id: String, patch: BotPatch) async throws -> Bot {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let bot = try await client.updateBot(id: id, patch: patch)
        replace(bot)
        return bot
    }

    /// Deletes a bot. The server deletes the primary bot too, so the model refuses, like the web.
    func delete(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        guard let bot = bot(id: id) else { return }
        guard !isPrimary(id: id) else { throw BotDeleteError.primary }
        try await client.deleteBot(id: id)
        bots.removeAll { $0.id == id }
    }

    func makePrimary(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.makeBotPrimary(id: id)
        primaryOverrideID = id
        await reload()
    }

    func deleteMemory(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.deleteBotMemory(id: id)
    }

    func createSkill(botId: String, name: String, description: String, body: String) async throws -> BotSkill {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        return try await client.createBotSkill(id: botId, name: name, description: description, body: body)
    }

    func updateSkill(id: String, name: String, description: String, body: String) async throws -> BotSkill {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        return try await client.updateBotSkill(id: id, name: name, description: description, body: body)
    }

    func deleteSkill(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.deleteBotSkill(id: id)
    }

    /// Downloads a file and shares it. The token only rides along when the link points at the
    /// session's own server (the client decides); a foreign link is fetched plainly.
    func downloadAndShare(botId: String, path: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let url = try await client.downloadBotFile(id: botId, path: path)
        let file = try await client.fetchBotFileBytes(from: url)
        try await Self.share(data: file.data, fileName: file.fileName)
    }

    private static func share(data: Data, fileName: String) async throws {
        let name = fileName.isEmpty ? "download" : fileName
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathComponent(name)
        try FileManager.default.createDirectory(at: tmp.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: tmp)
        let activity = UIActivityViewController(activityItems: [tmp], applicationActivities: nil)
        // The share sheet's completion runs exactly once; the temp file is removed only after.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var resumed = false
            MainActor.assumeIsolated {
                guard let scene = UIApplication.shared.connectedScenes
                    .compactMap({ $0 as? UIWindowScene })
                    .first(where: { $0.activationState == .foregroundActive }),
                      let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
                    continuation.resume()
                    try? FileManager.default.removeItem(at: tmp)
                    return
                }
                var presented = root
                while let child = presented.presentedViewController {
                    presented = child
                }
                activity.completionWithItemsHandler = { _, _, _, _ in
                    guard !resumed else { return }
                    resumed = true
                    continuation.resume()
                    try? FileManager.default.removeItem(at: tmp)
                }
                presented.present(activity, animated: true)
            }
        }
    }

    /// Turns an error into a sentence. A cancelled request is not an error: with a
    /// `CancellationError` (or a cancelled task) it returns nil, so no error text appears.
    static func errorMessage(from error: Error, fallback: String) -> String? {
        if error is CancellationError || Task.isCancelled { return nil }
        if let error = error as? BotDeleteError {
            switch error {
            case .primary: return "Make another Bot primary first."
            }
        }
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized, .notFound:
            return fallback
        }
    }
}

/// Why a delete was refused before the request went out.
enum BotDeleteError: Error {
    case primary
}

/// The editable copy of a bot's General fields, as the web's draft.
struct BotsGeneralDraft: Equatable {
    var name: String
    var label: String
    var description: String
    var instructions: String
    var avatarShape: AvatarShape
    var avatarColor: AvatarColor
    var effort: BotEffort
    var mode: BotMode

    /// The effort as the picker's enum, so an unknown server value still shows somewhere.
    var effortOption: BotsEffort {
        get { BotsEffort(kit: effort) }
        set { effort = newValue.kit }
    }

    init(bot: Bot) {
        name = bot.name
        label = bot.label
        description = bot.description
        instructions = bot.instructions
        avatarShape = bot.avatarShape
        avatarColor = bot.avatarColor
        effort = bot.effort
        mode = bot.mode
    }

    /// The PATCH body: only fields that differ from the seeded values, never an empty name.
    func patch(against seed: BotsGeneralDraft) -> BotPatch {
        var patch = BotPatch()
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty, trimmedName != seed.name { patch.name = trimmedName }
        if label != seed.label { patch.label = label }
        if description != seed.description { patch.description = description }
        if instructions != seed.instructions { patch.instructions = instructions }
        if avatarShape != seed.avatarShape { patch.avatarShape = avatarShape }
        if avatarColor != seed.avatarColor { patch.avatarColor = avatarColor }
        if effort != seed.effort { patch.effort = effort }
        if mode != seed.mode { patch.mode = mode }
        return patch
    }

    /// The fields that differ from the seeded values; drives the "Save" enablement.
    func changedKeys(against seed: BotsGeneralDraft) -> Set<String> {
        var keys = Set<String>()
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty, trimmedName != seed.name { keys.insert("name") }
        if label != seed.label { keys.insert("label") }
        if description != seed.description { keys.insert("description") }
        if instructions != seed.instructions { keys.insert("instructions") }
        if avatarShape != seed.avatarShape { keys.insert("avatarShape") }
        if avatarColor != seed.avatarColor { keys.insert("avatarColor") }
        if effort != seed.effort { keys.insert("effort") }
        if mode != seed.mode { keys.insert("mode") }
        return keys
    }
}
