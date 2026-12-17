import Foundation

/// Server-sent events on `GET /api/events`. The server sends data-only frames; the discriminator is
/// `type` inside the JSON, including `hello` and `ping` every 20s. Unknown types decode to `.unknown`.
public enum ServerEvent: Codable, Sendable, Hashable, Equatable {
    case hello(serverTime: Int)
    case rows(botId: String, generation: Int, rows: [Row])
    case cleared(botId: String, generation: Int)
    case switched(botId: String, generation: Int)
    case live(state: LiveState)
    case roster
    case bot(Bot)
    case computer(state: ComputerState)
    case routines(botId: String)
    case tasks(botId: String)
    case memories(botId: String)
    case connections
    case channels
    case meetings
    case inbox
    case objectives
    case ping
    case unknown(type: String)

    private enum CodingKeys: String, CodingKey {
        case type
        case serverTime
        case botId
        case generation
        case rows
        case state
        case bot
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "hello":
            self = .hello(serverTime: try container.decode(Int.self, forKey: .serverTime))
        case "rows":
            self = .rows(
                botId: try container.decode(String.self, forKey: .botId),
                generation: try container.decode(Int.self, forKey: .generation),
                rows: try container.decode([Row].self, forKey: .rows)
            )
        case "cleared":
            self = .cleared(
                botId: try container.decode(String.self, forKey: .botId),
                generation: try container.decode(Int.self, forKey: .generation)
            )
        case "switched":
            self = .switched(
                botId: try container.decode(String.self, forKey: .botId),
                generation: try container.decode(Int.self, forKey: .generation)
            )
        case "live":
            self = .live(state: try container.decode(LiveState.self, forKey: .state))
        case "roster":
            self = .roster
        case "bot":
            self = .bot(try container.decode(Bot.self, forKey: .bot))
        case "computer":
            self = .computer(state: try container.decode(ComputerState.self, forKey: .state))
        case "routines":
            self = .routines(botId: try container.decode(String.self, forKey: .botId))
        case "tasks":
            self = .tasks(botId: try container.decode(String.self, forKey: .botId))
        case "memories":
            self = .memories(botId: try container.decode(String.self, forKey: .botId))
        case "connections":
            self = .connections
        case "channels":
            self = .channels
        case "meetings":
            self = .meetings
        case "inbox":
            self = .inbox
        case "objectives":
            self = .objectives
        case "ping":
            self = .ping
        default:
            self = .unknown(type: type)
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .hello(let serverTime):
            try c.encode("hello", forKey: .type)
            try c.encode(serverTime, forKey: .serverTime)
        case .rows(let botId, let generation, let rows):
            try c.encode("rows", forKey: .type)
            try c.encode(botId, forKey: .botId)
            try c.encode(generation, forKey: .generation)
            try c.encode(rows, forKey: .rows)
        case .cleared(let botId, let generation):
            try c.encode("cleared", forKey: .type)
            try c.encode(botId, forKey: .botId)
            try c.encode(generation, forKey: .generation)
        case .switched(let botId, let generation):
            try c.encode("switched", forKey: .type)
            try c.encode(botId, forKey: .botId)
            try c.encode(generation, forKey: .generation)
        case .live(let state):
            try c.encode("live", forKey: .type)
            try c.encode(state, forKey: .state)
        case .roster:
            try c.encode("roster", forKey: .type)
        case .bot(let bot):
            try c.encode("bot", forKey: .type)
            try c.encode(bot, forKey: .bot)
        case .computer(let state):
            try c.encode("computer", forKey: .type)
            try c.encode(state, forKey: .state)
        case .routines(let botId):
            try c.encode("routines", forKey: .type)
            try c.encode(botId, forKey: .botId)
        case .tasks(let botId):
            try c.encode("tasks", forKey: .type)
            try c.encode(botId, forKey: .botId)
        case .memories(let botId):
            try c.encode("memories", forKey: .type)
            try c.encode(botId, forKey: .botId)
        case .connections:
            try c.encode("connections", forKey: .type)
        case .channels:
            try c.encode("channels", forKey: .type)
        case .meetings:
            try c.encode("meetings", forKey: .type)
        case .inbox:
            try c.encode("inbox", forKey: .type)
        case .objectives:
            try c.encode("objectives", forKey: .type)
        case .ping:
            try c.encode("ping", forKey: .type)
        case .unknown(let type):
            try c.encode(type, forKey: .type)
        }
    }
}
