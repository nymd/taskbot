import Foundation

public enum ComputerStatus: String, Codable, Sendable, Hashable {
    case absent
    case creating
    case starting
    case running
    case suspending
    case suspended
    case resuming
    case error
    case stopped
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct ComputerScreen: Codable, Sendable, Hashable, Equatable {
    public let botId: String
    public let screenId: String

    public init(botId: String, screenId: String) {
        self.botId = botId
        self.screenId = screenId
    }
}

/// The user's remote computer, as carried by `GET /api/computer` and the `computer` server event.
public struct ComputerState: Codable, Sendable, Hashable, Equatable {
    public let status: ComputerStatus
    public let computerId: String?
    public let error: String?
    public let screens: [ComputerScreen]

    public init(status: ComputerStatus, computerId: String?, error: String?, screens: [ComputerScreen]) {
        self.status = status
        self.computerId = computerId
        self.error = error
        self.screens = screens
    }

    private enum CodingKeys: String, CodingKey {
        case status
        case computerId
        case error
        case screens
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = (try? c.decode(ComputerStatus.self, forKey: .status)) ?? .unknown
        computerId = try c.decodeIfPresent(String.self, forKey: .computerId)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        screens = (try? c.decode([ComputerScreen].self, forKey: .screens)) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(computerId, forKey: .computerId)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encode(screens, forKey: .screens)
    }
}

public struct ComputerResponse: Codable, Sendable, Hashable, Equatable {
    public let computer: ComputerState

    public init(computer: ComputerState) {
        self.computer = computer
    }
}
