import Foundation
import Observation
import TaskbotKit

/// The Connected apps screen's state: the connected apps with their accounts, the read-only tool
/// policies, and the actions that change them. Follows `TasksModel`: the session hands over the
/// client, a `TaskbotError.unauthorized` is passed to `onUnauthorized` so the shell can sign out.
@MainActor
@Observable
final class ConnectionsModel {
    private(set) var apps: [ConnectionsApp] = []
    private(set) var policies: [ConnectionsPolicy] = []
    private(set) var isLoading = false
    /// True once a `reload()` has finished without an error, so "empty" text is only shown after
    /// a successful load.
    private(set) var hasLoaded = false
    var loadError: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var isReloading = false
    private var reloadQueued = false

    // MARK: - labels

    /// The server lowercases and trims a label before validating it.
    static func normalizedAlias(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// The server's rule, `^[a-z0-9][a-z0-9_-]{0,31}$`: a label starts with a letter or a digit,
    /// is at most 32 characters and uses only letters, digits, `-` and `_`. An empty label is
    /// invalid, so an account's label can never be cleared.
    static func isValidAlias(_ alias: String) -> Bool {
        guard (1...32).contains(alias.count), let first = alias.first else { return false }
        guard first.isASCII, first.isLetter || first.isNumber else { return false }
        return alias.allSatisfy { character in
            character.isASCII && (character.isLetter || character.isNumber || character == "-" || character == "_")
        }
    }

    /// Reads a policy mode the way the web does: anything but the two known modes asks first.
    static func policyModeLabel(_ mode: ConnectionsPolicyMode) -> String {
        switch mode {
        case .alwaysAllow: return "Always allowed"
        case .blocked: return "Never allowed"
        case .unknown: return "Asks first"
        }
    }

    /// Reads a policy key `TOOL` or `TOOL@account` as a sentence.
    static func policyTitle(_ policy: ConnectionsPolicy) -> String {
        var title = policy.toolName
            .split(whereSeparator: { $0 == "_" || $0 == ":" || $0 == "-" })
            .map { $0.capitalized }
            .joined(separator: " ")
        if title.isEmpty { title = policy.toolName }
        if let account = policy.accountName, !account.isEmpty {
            title += " · \(account) account"
        }
        return title
    }

    // MARK: - client

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    // MARK: - loading

    /// Loads the connected apps and the policies independently: each is applied as soon as it
    /// arrives, and either failure is shown as `loadError`. Concurrent reloads are coalesced: a
    /// call that arrives while another is running only asks for one more pass after it finishes,
    /// so two pulls or taps never run at once and an older answer cannot overwrite a newer one.
    func reload() async {
        guard client != nil else { return }
        guard !isReloading else {
            reloadQueued = true
            return
        }
        isReloading = true
        defer { isReloading = false }
        repeat {
            reloadQueued = false
            await loadOnce()
        } while reloadQueued
    }

    /// One pass of `reload()`: fetches both endpoints and applies whatever arrived.
    private func loadOnce() async {
        guard let client else { return }
        isLoading = true
        defer { isLoading = false }
        var failure: Error?
        do {
            apps = try await client.connectionApps()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            failure = failure ?? error
        }
        do {
            policies = try await client.connectionPolicies()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            failure = failure ?? error
        }
        if let failure {
            loadError = Self.errorMessage(from: failure, fallback: "Could not load connections.")
            handleUnauthorizedIfNeeded(failure)
        } else {
            loadError = nil
            hasLoaded = true
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    // MARK: - actions

    /// Renames one account; the server's answer replaces the stored account. A failed rename
    /// still reloads, so the list agrees with the server.
    func renameAccount(slug: String, accountID: String, alias: String) async throws -> ConnectionsAccount {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        do {
            let account = try await client.renameConnectionAccount(slug: slug, accountID: accountID, alias: alias)
            replace(account)
            return account
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if Task.isCancelled { throw error }
            await reload()
            throw error
        }
    }

    /// Disconnects one account of an app. A failed disconnect still reloads, so the list agrees
    /// with the server. An account that is already gone — a second tap before the list updates —
    /// is not a failure.
    func disconnectAccount(slug: String, accountID: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        do {
            try await client.disconnectConnectionAccount(slug: slug, accountID: accountID)
        } catch TaskbotError.notFound {
            await reload()
            return
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if Task.isCancelled { throw error }
            await reload()
            throw error
        }
        await reload()
    }

    /// Disconnects every account of an app. A failed disconnect still reloads, so the list agrees
    /// with the server. An app that is already gone — a second tap before the list updates —
    /// is not a failure.
    func disconnectApp(slug: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        do {
            try await client.disconnectConnection(slug: slug)
        } catch TaskbotError.notFound {
            await reload()
            return
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if Task.isCancelled { throw error }
            await reload()
            throw error
        }
        await reload()
    }

    /// Puts a renamed account back where it was, so the list and any open sheet agree.
    private func replace(_ account: ConnectionsAccount) {
        for index in apps.indices {
            guard let accountIndex = apps[index].accounts.firstIndex(where: { $0.id == account.id }) else { continue }
            apps[index].accounts[accountIndex] = account
            return
        }
    }

    static func errorMessage(from error: Error, fallback: String) -> String {
        if error is CancellationError { return fallback }
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized, .notFound:
            return fallback
        }
    }
}
