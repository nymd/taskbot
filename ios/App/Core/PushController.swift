import SwiftUI
import TaskbotKit

@preconcurrency import UserNotifications

/// A deep link extracted from a push notification payload.
struct PushLink: Equatable {
    enum Kind: String {
        case approval
        case inbox
        case task
        case question
    }

    let kind: Kind
    let id: String
}

/// Handles APNs registration, notification delivery and deep-link routing.
final class PushController: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    weak var session: AppSession? {
        didSet {
            guard let session else { return }
            if !session.isSignedIn {
                heldLink = nil
            } else if let link = heldLink {
                session.pendingLink = link
                heldLink = nil
            }
        }
    }

    /// A link that arrived before `session` was assigned, held until it is.
    private var heldLink: PushLink?

    // MARK: - UIApplicationDelegate

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        let environment: TaskbotClient.ApnsEnvironment = {
            #if DEBUG
            return .sandbox
            #else
            return .production
            #endif
        }()
        Task { @MainActor in
            guard let session, case .signedIn(let client) = session.state else { return }
            do {
                try await client.registerApns(token: hex, environment: environment)
                session.pushRegistrationError = nil
            } catch {
                session.pushRegistrationError = "Registration failed."
            }
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        Task { @MainActor in
            session?.pushRegistrationError = "Registration failed."
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge])
        Task { @MainActor in
            session?.sceneBecameActive()
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let kindStr = userInfo["kind"] as? String
        let idStr = userInfo["id"] as? String
        completionHandler()

        guard let kindStr, let idStr,
              let kind = PushLink.Kind(rawValue: kindStr) else { return }

        let link = PushLink(kind: kind, id: idStr)
        Task { @MainActor in
            guard let session else {
                heldLink = link
                return
            }
            if session.isSignedIn {
                session.pendingLink = link
            } else {
                heldLink = link
            }
        }
    }
}
