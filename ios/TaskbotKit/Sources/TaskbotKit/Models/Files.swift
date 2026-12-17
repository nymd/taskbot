import Foundation

/// A message attachment's processing state. Older servers and future values fall back to `.unknown`.
public enum FileStatus: String, Codable, Sendable, Hashable {
    case processing
    case ready
    case partial
    case unreadable
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One file attached to a message or task reply.
public struct Attachment: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let mime: String
    public let size: Int
    public let status: FileStatus
    public let summary: String?

    public init(id: String, name: String, mime: String, size: Int, status: FileStatus, summary: String?) {
        self.id = id
        self.name = name
        self.mime = mime
        self.size = size
        self.status = status
        self.summary = summary
    }
}

/// Scales a size down so its longest side fits `maxSide`; never enlarges either dimension.
/// - Parameter maxSide: the longest allowed side; a zero or negative value leaves the size unchanged.
public func scaledSize(width: Double, height: Double, maxSide: Double) -> (width: Double, height: Double) {
    guard maxSide > 0 else { return (width, height) }
    let longest = max(width, height)
    guard longest > maxSide, longest > 0 else { return (width, height) }
    let ratio = maxSide / longest
    return (width * ratio, height * ratio)
}
