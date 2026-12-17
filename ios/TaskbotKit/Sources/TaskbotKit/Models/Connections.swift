import Foundation

/// The state of a connected account. Composio reports `ACTIVE` or `EXPIRED` for the accounts a
/// phone shows; any other value decodes to `.unknown` and is never sent back.
public enum ConnectionsAccountStatus: String, Codable, Sendable, Hashable {
    case active = "ACTIVE"
    case expired = "EXPIRED"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// The mode of a tool policy: `always_allow` or `blocked`. Anything else reads "asks first".
public enum ConnectionsPolicyMode: String, Codable, Sendable, Hashable {
    case alwaysAllow = "always_allow"
    case blocked
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One connected account of an app. The server never sends credentials, only this label and state.
public struct ConnectionsAccount: Codable, Sendable, Hashable, Equatable {
    /// The Composio connected account id, `ca_...`.
    public let id: String
    /// The app slug this account belongs to, lowercase.
    public let toolkit: String
    /// null = the user never labelled the account.
    public let alias: String?
    public let status: ConnectionsAccountStatus
    /// The provider identity, e.g. an email address.
    public let displayName: String?
    /// An ISO string from the provider, or absent.
    public let createdAt: String?

    public init(
        id: String,
        toolkit: String,
        alias: String?,
        status: ConnectionsAccountStatus,
        displayName: String? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.toolkit = toolkit
        self.alias = alias
        self.status = status
        self.displayName = displayName
        self.createdAt = createdAt
    }

    /// The label to show: the user's alias, or "Unnamed" when there is none.
    public var label: String {
        alias ?? "Unnamed"
    }

    public var isExpired: Bool {
        status == .expired
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case toolkit
        case alias
        case status
        case displayName
        case createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        toolkit = try c.decodeIfPresent(String.self, forKey: .toolkit) ?? ""
        alias = try c.decodeIfPresent(String.self, forKey: .alias)
        status = (try c.decodeIfPresent(ConnectionsAccountStatus.self, forKey: .status)) ?? .unknown
        displayName = try c.decodeIfPresent(String.self, forKey: .displayName)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(toolkit, forKey: .toolkit)
        // The server reads `alias: null` as "never labelled", so a missing label is sent as null.
        if let alias { try c.encode(alias, forKey: .alias) } else { try c.encodeNil(forKey: .alias) }
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(displayName, forKey: .displayName)
        try c.encodeIfPresent(createdAt, forKey: .createdAt)
    }
}

/// An app the user has connected, with its accounts. `logo` is a URL or absent.
public struct ConnectionsApp: Codable, Sendable, Hashable, Equatable {
    public let slug: String
    public let name: String
    public let logo: String?
    public let description: String?
    public var accounts: [ConnectionsAccount]

    public init(
        slug: String,
        name: String,
        logo: String? = nil,
        description: String? = nil,
        accounts: [ConnectionsAccount]
    ) {
        self.slug = slug
        self.name = name
        self.logo = logo
        self.description = description
        self.accounts = accounts
    }

    private enum CodingKeys: String, CodingKey {
        case slug
        case name
        case logo
        case description
        case accounts
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        slug = try c.decode(String.self, forKey: .slug)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? slug
        logo = try c.decodeIfPresent(String.self, forKey: .logo)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        accounts = try c.decodeIfPresent([ConnectionsAccount].self, forKey: .accounts) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(slug, forKey: .slug)
        try c.encode(name, forKey: .name)
        try c.encodeIfPresent(logo, forKey: .logo)
        try c.encodeIfPresent(description, forKey: .description)
        try c.encode(accounts, forKey: .accounts)
    }
}

/// `GET /api/apps` -> `{ apps, connected, connectedApps, categories, groups, total, accounts }`.
/// The catalogue in `apps` is ignored here; only the connected apps are shown on a phone.
public struct ConnectionsResponse: Codable, Sendable, Hashable, Equatable {
    public let connectedApps: [ConnectionsApp]

    public init(connectedApps: [ConnectionsApp]) {
        self.connectedApps = connectedApps
    }
}

/// `PATCH /api/apps/:slug/accounts/:id` -> `{ account }`.
public struct ConnectionAccountResponse: Codable, Sendable, Hashable, Equatable {
    public let account: ConnectionsAccount

    public init(account: ConnectionsAccount) {
        self.account = account
    }
}

/// One tool permission, e.g. `GMAIL@work` in mode `always_allow`. Read-only from a phone.
public struct ConnectionsPolicy: Codable, Sendable, Hashable, Equatable {
    /// A tool key of the form `TOOL` or `TOOL@account`.
    public let tool: String
    public let mode: ConnectionsPolicyMode

    public init(tool: String, mode: ConnectionsPolicyMode) {
        self.tool = tool
        self.mode = mode
    }

    /// The key split at `@`, the way the web reads it: `[tool, account]`.
    private var parts: [Substring] {
        tool.split(separator: "@")
    }

    /// The app part of the key, before the `@account` suffix.
    public var toolName: String {
        parts.isEmpty ? tool : String(parts[0])
    }

    /// The account part of the key, or nil when the policy covers every account.
    public var accountName: String? {
        parts.count > 1 ? String(parts[1]) : nil
    }
}

/// `GET /api/policies` -> `{ policies }`.
public struct ConnectionsPoliciesResponse: Codable, Sendable, Hashable, Equatable {
    public let policies: [ConnectionsPolicy]

    public init(policies: [ConnectionsPolicy]) {
        self.policies = policies
    }
}
