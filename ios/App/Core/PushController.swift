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
        let environment = Self.apnsEnvironment()
        Task { @MainActor in
            guard let session, case .signedIn(let client) = session.state else { return }
            do {
                try await client.registerApns(token: hex, environment: environment)
                session.pushRegistrationError = nil
            } catch {
                // A 401 means the stored token is no longer valid; sign out instead of leaving
                // the user with a permanently failing registration, but only while this client
                // is still the live one.
                if let error = error as? TaskbotError, case .unauthorized = error {
                    if case .signedIn(let current) = session.state, current === client {
                        session.handleUnauthorized()
                    }
                } else {
                    session.pushRegistrationError = "Registration failed."
                }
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

    /// The APNs environment to register with: the embedded provisioning profile's
    /// `aps-environment` when the app was built with one, the build flag when it was not.
    private static func apnsEnvironment() -> TaskbotClient.ApnsEnvironment {
        if let fromProfile = Self.apsEnvironmentFromProvisioningProfile() {
            return fromProfile
        }
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
    }

    /// Reads `aps-environment` from `embedded.mobileprovision`. The profile is a CMS envelope
    /// around an XML plist, so the plist portion is parsed out of the raw bytes.
    private static func apsEnvironmentFromProvisioningProfile() -> TaskbotClient.ApnsEnvironment? {
        guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
              let data = FileManager.default.contents(atPath: path) else { return nil }
        guard let xmlStart = data.range(of: Data("<?xml".utf8)),
              let plistEnd = data.range(of: Data("</plist>".utf8), in: xmlStart.upperBound..<data.endIndex) else {
            return nil
        }
        let xml = data[xmlStart.lowerBound..<plistEnd.upperBound]
        guard let profile = try? PropertyListSerialization.propertyList(from: xml, options: [], format: nil) as? [String: Any] else {
            return nil
        }
        return Self.apnsEnvironment(fromProfile: profile)
    }

    /// Maps a parsed provisioning profile to the APNs environment its `Entitlements` name;
    /// `development` means the sandbox environment.
    private static func apnsEnvironment(fromProfile profile: [String: Any]) -> TaskbotClient.ApnsEnvironment? {
        guard let entitlements = profile["Entitlements"] as? [String: Any],
              let apsEnvironment = entitlements["aps-environment"] as? String else {
            return nil
        }
        switch apsEnvironment {
        case "development":
            return .sandbox
        case "production":
            return .production
        default:
            return nil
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
