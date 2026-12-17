import Foundation
import TaskbotKit

/// Thrown when the device could not store the login token.
struct KeychainSaveFailure: Error {}

/// The device token and its base URL, stored as a generic password in the Keychain.
enum KeychainStore {
    /// Saves the token and base URL, replacing any previous session. Returns false when the
    /// Keychain refuses the write.
    @discardableResult
    static func save(token: String, baseURL: String) -> Bool {
        SessionKeychain.save(token: token, baseURL: baseURL)
    }

    /// The saved token and base URL, or nil when nothing is stored.
    static func load() -> (token: String, baseURL: String)? {
        SessionKeychain.load()
    }

    /// Removes the stored session.
    static func clear() {
        SessionKeychain.clear()
    }
}