import Foundation

/// One Server-Sent Event message. `data` is the payload with the `data:` prefixes stripped and
/// joined by "\n"; taskbot's server sends a single JSON object there.
public struct SSEMessage: Sendable, Hashable, Equatable {
    /// The `event:` field, nil when the frame carried none (taskbot's server sends data-only frames).
    public let event: String?
    public let id: String?
    public let data: String
    /// The JSON payload when `data` parses as JSON, for convenience.
    public let json: JSONValue?

    public init(event: String?, id: String?, data: String, json: JSONValue? = nil) {
        self.event = event
        self.id = id
        self.data = data
        self.json = json
    }
}

/// A pure incremental Server-Sent Events parser: feed it network chunks in any order, including
/// chunks that split a line, a multi-byte UTF-8 character or a frame anywhere; it buffers the rest.
///
/// Handles `event:`, `data:` (multi-line), `id:`, `retry:`, comments (`:` prefix), LF, CRLF and CR
/// line endings, and BOM stripping. A message is emitted on the blank line that ends the frame, and
/// only when it carried at least one data or event field.
public struct SSEParser: Sendable {
    public init() {}

    private var buffer: [UInt8] = []
    private var pendingEvent: String?
    private var pendingID: String?
    private var dataLines: [String] = []
    private var sawCR = false
    private var prefixResolved = false

    /// Feeds one network chunk; returns every complete message the chunk finished.
    public mutating func feed(_ data: Data) -> [SSEMessage] {
        guard !data.isEmpty else { return [] }
        var messages: [SSEMessage] = []
        for byte in data {
            if sawCR && byte == 10 {
                sawCR = false
                continue
            }
            sawCR = false
            if byte == 13 {
                finishLine(into: &messages)
                sawCR = true
            } else if byte == 10 {
                finishLine(into: &messages)
            } else {
                buffer.append(byte)
            }
        }
        return messages
    }

    /// Drops all buffered bytes and resets partial-frame state.
    public mutating func reset() {
        buffer.removeAll(keepingCapacity: true)
        pendingEvent = nil
        pendingID = nil
        dataLines = []
        sawCR = false
        prefixResolved = false
    }

    // MARK: - line reading

    /// Decodes the buffered bytes as one UTF-8 line and runs the per-line logic on it.
    private mutating func finishLine(into messages: inout [SSEMessage]) {
        consumeBOMIfNeeded()
        let line = String(decoding: buffer, as: UTF8.self)
        buffer.removeAll(keepingCapacity: true)
        if process(line: line) {
            if let message = emitMessage() {
                messages.append(message)
            }
        }
    }

    /// Strips a leading UTF-8 BOM, once per stream. A BOM split across chunks is held until enough
    /// bytes have arrived to tell whether it is one.
    private mutating func consumeBOMIfNeeded() {
        if prefixResolved || buffer.isEmpty { return }
        if buffer.count < 3 {
            let bom: [UInt8] = [0xEF, 0xBB, 0xBF]
            let prefix = Array(bom.prefix(buffer.count))
            if buffer.starts(with: prefix) { return } // inconclusive: wait for more bytes
            prefixResolved = true
            return
        }
        if buffer.starts(with: [0xEF, 0xBB, 0xBF]) {
            buffer.removeFirst(3)
        }
        prefixResolved = true
    }

    // MARK: - field handling

    /// Processes one line; returns true when the line was the blank line that ends a frame.
    private mutating func process(line: String) -> Bool {
        if line.isEmpty {
            return true
        }
        if line.hasPrefix(":") {
            return false // comment: keepalive
        }
        let field: String
        var value: String
        if let colon = line.firstIndex(of: ":") {
            field = String(line[line.startIndex..<colon])
            guard !field.isEmpty else { return false } // ":value" has no field name
            value = String(line[line.index(after: colon)...])
            if value.hasPrefix(" ") { value.removeFirst() }
        } else {
            field = line
            value = ""
        }
        switch field {
        case "event":
            pendingEvent = value
        case "data":
            dataLines.append(value)
        case "id":
            if !value.unicodeScalars.contains(where: { $0 == "\u{0000}" }) {
                pendingID = value
            }
        case "retry":
            break // the server does not send retry; ignoring it is the spec's default
        default:
            break
        }
        return false
    }

    /// Builds the message for a finished frame and clears the field state. Returns nil when the
    /// frame carried no data and no event field (the spec emits nothing for those).
    private mutating func emitMessage() -> SSEMessage? {
        defer {
            pendingEvent = nil
            pendingID = nil
            dataLines = []
        }
        guard !dataLines.isEmpty || pendingEvent != nil else { return nil }
        let data = dataLines.joined(separator: "\n")
        let json: JSONValue?
        if data.isEmpty {
            json = nil
        } else {
            json = try? JSONDecoder().decode(JSONValue.self, from: Data(data.utf8))
        }
        return SSEMessage(event: pendingEvent, id: pendingID, data: data, json: json)
    }
}
