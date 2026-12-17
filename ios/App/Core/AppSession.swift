import Foundation
import Observation
import UIKit
import GrokbotKit

/// Where the session stands: signed out shows pairing, signed in owns a live client.
enum SessionState {
    case signedOut
    case signedIn(GrokbotClient)
}

/// The app's single session: credentials, the event stream and the shared inbox.
@MainActor
@Observable
final class AppSession {
    var state: SessionState = .signedOut
    var inbox = InboxStore()
    var isOffline = false
    var lastEventAt: Date?

    /// Kept because `GrokbotClient.token` is private and `EventStream` needs both values.
    private var token: String?
    private var baseURL: URL?

    private var streamTask: Task<Void, Never>?
    private var offlineTask: Task<Void, Never>?

    private static let offlineAfter: TimeInterval = 45

    init() {
        restore()
    }

    /// Restores a saved session from the Keychain and starts the event stream.
    func restore() {
        guard let saved = KeychainStore.load() else { return }
        signIn(token: saved.token, baseURLString: saved.baseURL)
    }

    /// Validates the URL, pairs with the code and becomes `.signedIn`. Throws a `GrokbotError` on
    /// failure; the pairing screen maps it to a sentence.
    func pair(urlString: String, code: String) async throws {
        guard let url = URL(string: urlString), url.scheme == "https", url.host != nil else {
            throw GrokbotError.transport("Enter the full https address from the QR code.")
        }
        let token = try await GrokbotClient.pair(baseURL: url, code: code, name: UIDevice.current.name, session: .shared)
        KeychainStore.save(token: token, baseURL: url.absoluteString)
        signIn(token: token, baseURLString: url.absoluteString)
    }

    /// Clears the Keychain, stops the stream and shows the pairing screen.
    func signOut() {
        streamTask?.cancel()
        streamTask = nil
        offlineTask?.cancel()
        offlineTask = nil
        token = nil
        baseURL = nil
        lastEventAt = nil
        isOffline = false
        KeychainStore.clear()
        inbox.clear()
        state = .signedOut
    }

    /// Called when `RootView` sees `scenePhase == .active`.
    func sceneBecameActive() {
        guard case .signedIn = state else { return }
        Task { await inbox.reload() }
    }

    /// Signs out after a `GrokbotError.unauthorized` from a call or the event stream.
    func handleUnauthorized() {
        signOut()
    }

    private func signIn(token: String, baseURLString: String) {
        guard let url = URL(string: baseURLString) else { return }
        self.token = token
        self.baseURL = url
        let client = GrokbotClient(baseURL: url, token: token)
        state = .signedIn(client)
        inbox.setClient(client)
        inbox.onUnauthorized = { [weak self] in
            self?.signOut()
        }
        startStream(token: token, baseURL: url)
        startOfflineWatch()
        Task { await inbox.reload() }
    }

    private func startStream(token: String, baseURL: URL) {
        streamTask?.cancel()
        let stream = EventStream(baseURL: baseURL, token: token)
        streamTask = Task { @MainActor [weak self] in
            do {
                for try await event in stream.events() {
                    self?.handle(event)
                }
            } catch {
                if Task.isCancelled { return }
                if let e = error as? GrokbotError, case .unauthorized = e {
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
        switch event {
        case .inbox:
            Task { await inbox.reload() }
        default:
            break
        }
    }

    private func startOfflineWatch() {
        offlineTask?.cancel()
        offlineTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                if Task.isCancelled { return }
                await MainActor.run {
                    guard let self else { return }
                    if let last = self.lastEventAt, Date().timeIntervalSince(last) > Self.offlineAfter {
                        self.isOffline = true
                    }
                }
            }
        }
    }
}

