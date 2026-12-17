import Foundation

/// Where a document version came from. Older servers and future sources fall back to `.unknown`.
public enum DeliverableOrigin: String, Codable, Sendable, Hashable {
    case user
    case routine
    case `self` = "self"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Whether a document version has been accepted by the user.
public enum DeliverableStatus: String, Codable, Sendable, Hashable {
    case proposed
    case accepted
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One document row: the title, version and status of its newest version.
public struct DeliverableSummary: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let title: String
    public let latestVersion: Int
    public let latestStatus: DeliverableStatus
    public let updatedAt: Int

    public init(id: String, title: String, latestVersion: Int, latestStatus: DeliverableStatus, updatedAt: Int) {
        self.id = id
        self.title = title
        self.latestVersion = latestVersion
        self.latestStatus = latestStatus
        self.updatedAt = updatedAt
    }
}

/// One version of a document, newest first in the detail response.
public struct DeliverableVersion: Codable, Sendable, Hashable, Equatable {
    public let version: Int
    public let title: String
    public let text: String
    public let origin: DeliverableOrigin
    public let status: DeliverableStatus
    public let createdAt: Int

    public init(version: Int, title: String, text: String, origin: DeliverableOrigin, status: DeliverableStatus, createdAt: Int) {
        self.version = version
        self.title = title
        self.text = text
        self.origin = origin
        self.status = status
        self.createdAt = createdAt
    }
}

/// `GET /api/deliverables` -> `{ items }`.
public struct DocumentsResponse: Codable, Sendable, Hashable, Equatable {
    public let items: [DeliverableSummary]

    public init(items: [DeliverableSummary]) {
        self.items = items
    }
}

/// `GET /api/deliverables/:id` -> `{ item, versions }`.
public struct DeliverableDetailResponse: Codable, Sendable, Hashable, Equatable {
    public let item: DeliverableSummary
    public let versions: [DeliverableVersion]

    public init(item: DeliverableSummary, versions: [DeliverableVersion]) {
        self.item = item
        self.versions = versions
    }
}
