import Foundation
import Security

/// The device token and its base URL, stored as a generic password in the Keychain.
public enum SessionKeychain {
    private static let service = "ai.taskbot.app"
    private static let account = "device-session"

    /// Saves the token and base URL, replacing any previous session. Returns false when the
    /// Keychain refuses the write.
    @discardableResult
    public static func save(token: String, baseURL: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: Data("\(token)\n\(baseURL)".utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        return SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess
    }

    /// The saved token and base URL, or nil when nothing is stored. Malformed stored data is
    /// removed and reported as nil.
    public static func load() -> (token: String, baseURL: String)? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        let parts = String(decoding: data, as: UTF8.self).split(separator: "\n", maxSplits: 1)
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else {
            clear()
            return nil
        }
        return (token: String(parts[0]), baseURL: String(parts[1]))
    }

    /// Removes the stored session.
    public static func clear() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    /// A client for the saved session, or nil when nothing is saved or the URL is bad.
    public static func client() -> TaskbotClient? {
        guard let saved = load(), let url = URL(string: saved.baseURL), url.host != nil else {
            return nil
        }
        return TaskbotClient(baseURL: url, token: saved.token)
    }
}