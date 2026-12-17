import Foundation
import Observation
import UIKit
import UserNotifications
import WidgetKit
import TaskbotKit

/// Where the session stands: signed out shows pairing, signed in owns a live client.
enum SessionState {
    case signedOut
    case signedIn(TaskbotClient)
}

/// The app's single session: credentials, the event stream and the shared inbox.
@MainActor
@Observable
final class AppSession {
    var state: SessionState = .signedOut
    var inbox = InboxStore()
    var isOffline = false
    var lastEventAt: Date?

    /// Set by `PushController` when a notification tap arrives.
    var pendingLink: PushLink?

    /// The tab the root `TabView` shows; reset to Needs you on sign-out.
    var selectedTab: Tab = .needsYou

    /// Set when APNs registration fails; surfaced in More.
    var pushRegistrationError: String?

    /// Set when a sign-out's APNs revocation failed or timed out; the app-level alert shows it
    /// on the pairing screen.
    var removeDeviceNotice: String?

    /// Screens subscribe to server events here. Each call returns a stream that receives every
    /// event; the continuation is removed when its consumer finishes or the session stops.
    @ObservationIgnored private var eventListeners: [UUID: AsyncStream<ServerEvent>.Continuation] = [:]

    /// A stream of every server event, for screens that need to react to them.
    func events() -> AsyncStream<ServerEvent> {
        AsyncStream { continuation in
            let id = UUID()
            eventListeners[id] = continuation
            continuation.onTermination = { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.eventListeners[id] = nil
                }
            }
        }
    }

    var isSignedIn: Bool {
        if case .signedIn = state { return true }
        return false
    }

    /// Kept because `TaskbotClient.token` is private and `EventStream` needs both values.
    private var token: String?
    private var baseURL: URL?

    private var streamTask: Task<Void, Never>?
    private var offlineTask: Task<Void, Never>?
    private var inboxReloadTask: Task<Void, Never>?
    private var didStart = false
    private var didAskPushPermission = false

    private static let offlineAfter: TimeInterval = 45

    /// `init` has no side effects, so SwiftUI re-evaluating the app struct cannot create a
    /// second live session. The root view calls `start()` once from its `.task`.
    func start() {
        guard !didStart else { return }
        didStart = true
        restore()
    }

    /// Cancels everything the session owns: the stream, the offline watch and inbox reloads.
    func stop() {
        streamTask?.cancel()
        streamTask = nil
        offlineTask?.cancel()
        offlineTask = nil
        inboxReloadTask?.cancel()
        inboxReloadTask = nil
        for continuation in eventListeners.values {
            continuation.finish()
        }
        eventListeners.removeAll()
    }

    /// Restores a saved session from the Keychain and starts the event stream.
    func restore() {
        guard let saved = KeychainStore.load() else { return }
        // Save the same values again so an item stored before the shared access group moves into it.
        _ = KeychainStore.save(token: saved.token, baseURL: saved.baseURL)
        signIn(token: saved.token, baseURLString: saved.baseURL)
    }

    /// Validates the URL, pairs with the code and becomes `.signedIn`. Throws a `TaskbotError` on
    /// failure; the pairing screen maps it to a sentence.
    func pair(urlString: String, code: String) async throws {
        guard var url = URL(string: urlString), url.scheme?.lowercased() == "https", url.host != nil, url.user == nil else {
            throw TaskbotError.transport("Enter the full https address from the QR code.")
        }
        // A QR code may carry a query or fragment; only the address belongs in the Keychain and
        // the live client, so strip them before saving and signing in.
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.query = nil
        components?.fragment = nil
        if let stripped = components?.url {
            url = stripped
        }
        let token = try await TaskbotClient.pair(baseURL: url, code: code, name: UIDevice.current.name, session: .shared)
        guard KeychainStore.save(token: token, baseURL: url.absoluteString) else {
            throw KeychainSaveFailure()
        }
        signIn(token: token, baseURLString: url.absoluteString)
    }

    /// Clears the Keychain, stops the stream and shows the pairing screen.
    func signOut() {
        stop()
        token = nil
        baseURL = nil
        lastEventAt = nil
        isOffline = false
        KeychainStore.clear()
        WidgetCenter.shared.reloadAllTimelines()
        inbox.clear()
        pendingLink = nil
        selectedTab = .needsYou
        state = .signedOut
        UIApplication.shared.unregisterForRemoteNotifications()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(0) }
    }

    /// Revokes this phone's APNs token on the server (best effort, 5 s cap) and signs out either
    /// way. Returns whether the revocation is complete — a 401 or 404 means the server no longer
    /// knows this device, which counts as such; when it is not, `removeDeviceNotice` holds the
    /// message telling the user to remove this phone under Settings, iPhone on the web.
    @discardableResult
    func signOutFromMore() async -> Bool {
        guard case .signedIn(let client) = state else { return true }
        let revoked = await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                do {
                    try await client.revokeSelf()
                    return true
                } catch TaskbotError.unauthorized, TaskbotError.notFound {
                    return true
                } catch {
                    return false
                }
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(5))
                return false
            }
            let outcome = await group.next() ?? false
            group.cancelAll()
            return outcome
        }
        removeDeviceNotice = revoked
            ? nil
            : "The server did not confirm removing this phone. Under Settings, iPhone on the web, remove this device from the list."
        if case .signedIn(let currentClient) = state, currentClient === client {
            signOut()
        }
        return revoked
    }

    /// Called when `RootView` sees `scenePhase == .active`.
    func sceneBecameActive() {
        guard case .signedIn = state else { return }
        reloadInbox()
    }

    /// Signs out after a `TaskbotError.unauthorized` from a call or the event stream.
    func handleUnauthorized() {
        signOut()
    }

    /// Called by `PushController` when a notification tap delivers a link.
    func handlePushLink(_ link: PushLink) {
        pendingLink = link
    }

    private func signIn(token: String, baseURLString: String) {
        guard let url = URL(string: baseURLString) else { return }
        self.token = token
        self.baseURL = url
        let client = TaskbotClient(baseURL: url, token: token)
        state = .signedIn(client)
        WidgetCenter.shared.reloadAllTimelines()
        inbox.setClient(client)
        inbox.onUnauthorized = { [weak self] in
            self?.signOut()
        }
        startStream(token: token, baseURL: url)
        startOfflineWatch()
        reloadInbox()
        requestPushPermissionIfNeeded()
    }

    private func requestPushPermissionIfNeeded() {
        guard !didAskPushPermission else {
            UIApplication.shared.registerForRemoteNotifications()
            return
        }
        didAskPushPermission = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { @Sendable _, _ in
            Task { @MainActor in
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
    }

    private func reloadInbox() {
        inboxReloadTask = Task { @MainActor [weak self] in
            await self?.inbox.reload()
            guard let self, self.inbox.loadError == nil else { return }
            try? await UNUserNotificationCenter.current().setBadgeCount(self.inbox.badge)
        }
    }

    private func startStream(token: String, baseURL: URL) {
        streamTask?.cancel()
        lastEventAt = Date()
        let stream = EventStream(baseURL: baseURL, token: token)
        streamTask = Task { @MainActor [weak self] in
            do {
                for try await event in stream.events() {
                    self?.handle(event)
                }
            } catch {
                if Task.isCancelled { return }
                if let e = error as? TaskbotError, case .unauthorized = e {
                    self?.signOut()
                    return
                }
                self?.isOffline = true
                try? await Task.sleep(for: .seconds(30))
                if !Task.isCancelled, let self, case .signedIn = self.state {
                    self.startStream(token: token, baseURL: baseURL)
                }
                return
            }
            if Task.isCancelled { return }
            self?.isOffline = true
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled, let self, case .signedIn = self.state {
                self.startStream(token: token, baseURL: baseURL)
            }
        }
    }

    @MainActor
    private func handle(_ event: ServerEvent) {
        lastEventAt = Date()
        isOffline = false
        for continuation in eventListeners.values {
            continuation.yield(event)
        }
        switch event {
        case .inbox:
            reloadInbox()
        default:
            break
        }
    }

    private func startOfflineWatch() {
        offlineTask?.cancel()
        offlineTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                if Task.isCancelled { return }
                guard let self else { return }
                if let last = self.lastEventAt, Date().timeIntervalSince(last) > Self.offlineAfter {
                    self.isOffline = true
                }
            }
        }
    }
}
