import Foundation

/// One Server-Sent Event message. `data` is the payload with the `data:` prefixes stripped and
/// joined by "\n"; grokbot's server sends a single JSON object there.
public struct SSEMessage: Sendable, Hashable, Equatable {
    /// The `event:` field, nil when the frame carried none (grokbot's server sends data-only frames).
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

    private var buffer = Data()
    private var pendingEvent: String?
    private var pendingID: String?
    private var dataLines: [String] = []
    private var lastLineWasCR = false
    private var prefixResolved = false

    /// Feeds one network chunk; returns every complete message the chunk finished.
    public mutating func feed(_ data: Data) -> [SSEMessage] {
        guard !data.isEmpty else { return [] }
        buffer.append(data)
        var messages: [SSEMessage] = []
        while let line = consumeLine() {
            if process(line: line) {
                if let message = emitMessage() {
                    messages.append(message)
                }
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
        lastLineWasCR = false
        prefixResolved = false
    }

    // MARK: - line reading

    /// Consumes and returns the next complete line (without its ending), or nil when the buffer
    /// still holds an unterminated tail that must wait for the next chunk. A trailing lone CR is
    /// left in the buffer: it may turn out to be the first half of a CRLF split across chunks.
    private mutating func consumeLine() -> String? {
        consumeBOMIfNeeded()
        if lastLineWasCR {
            // The previous line ended with CR. One more byte decides: CRLF consumes both, anything
            // else (including nothing yet) starts a new line and the CR stands alone.
            if buffer.isEmpty { return nil }
            if buffer.first == UInt8(0x0D) {
                buffer.removeFirst(2)
                lastLineWasCR = false
                return ""
            }
            lastLineWasCR = false
        }
        guard let index = buffer.firstIndex(where: { $0 == UInt8(0x0A) || $0 == UInt8(0x0D) }) else { return nil }
        let isLF = buffer[index] == UInt8(0x0A)
        let line = buffer.subdata(in: buffer.startIndex..<index)
        if isLF {
            buffer.removeSubrange(buffer.startIndex...index)
            lastLineWasCR = false
        } else {
            let hasFollowUp = buffer.index(after: index) < buffer.endIndex
            if hasFollowUp && buffer[buffer.index(after: index)] == UInt8(0x0A) {
                buffer.removeSubrange(buffer.startIndex...buffer.index(after: index))
            } else {
                buffer.removeSubrange(buffer.startIndex...index)
                if !hasFollowUp {
                    // The buffer ended right at the CR: it may be half of a CRLF split across chunks.
                    lastLineWasCR = true
                    return String(decoding: line, as: UTF8.self)
                }
            }
            lastLineWasCR = false
        }
        return String(decoding: line, as: UTF8.self)
    }

    /// Strips a leading UTF-8 BOM, once per stream. A BOM split across chunks is held until enough
    /// bytes have arrived to tell whether it is one.
    private mutating func consumeBOMIfNeeded() {
        if prefixResolved || buffer.isEmpty { return }
        if buffer.count < 3 {
            let bom: [UInt8] = [0xEF, 0xBB, 0xBF]
            let prefix = Array(bom.prefix(buffer.count))
            if buffer.starts(with: Data(prefix)) { return } // inconclusive: wait for more bytes
            prefixResolved = true
            return
        }
        if buffer.starts(with: Data([0xEF, 0xBB, 0xBF])) {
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
        let value: String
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
