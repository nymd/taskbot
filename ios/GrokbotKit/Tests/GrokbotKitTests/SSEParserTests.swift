import Foundation
import Testing

@testable import GrokbotKit

@Suite(.timeLimit(.minutes(1)))
struct SSEParserTests {
    @Test func singleDataFrame() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("data: {\"type\":\"ping\"}\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
        #expect(messages.first?.event == nil)
        #expect(messages.first?.json == .object(["type": .string("ping")]))
    }

    @Test func eventFieldAndMultiLineData() throws {
        var parser = SSEParser()
        let frame = "event: rows\ndata: {\"type\":\ndata: \"rows\"}\n\n"
        let messages = parser.feed(Data(frame.utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.event == "rows")
        #expect(messages.first?.data == "{\"type\":\n\"rows\"}")
    }

    @Test func eventFieldWithoutSpaceAfterColon() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("data:{\"type\":\"ping\"}\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
    }

    @Test func commentsAreIgnored() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data(": keepalive\ndata: {\"type\":\"ping\"}\n\n: another\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
    }

    @Test func crlfLineEndings() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("data: {\"type\":\"ping\"}\r\n\r\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
    }

    @Test func crOnlyLineEndings() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("data: {\"type\":\"ping\"}\r\r".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
    }

    @Test func idField() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("id: 42\ndata: {\"type\":\"ping\"}\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.id == "42")
    }

    @Test func multipleFramesInOneChunk() throws {
        var parser = SSEParser()
        let chunk = "data: {\"type\":\"hello\",\"serverTime\":1}\n\ndata: {\"type\":\"ping\"}\n\n"
        let messages = parser.feed(Data(chunk.utf8))
        #expect(messages.count == 2)
        #expect(messages[0].data == #"{"type":"hello","serverTime":1}"#)
        #expect(messages[1].data == #"{"type":"ping"}"#)
    }

    @Test func splitInsideLineAndFrame() throws {
        var parser = SSEParser()
        let chunks = ["data: {\"type\":\"", "ping\"}\n", "\n"]
        var all: [SSEMessage] = []
        for chunk in chunks {
            all += parser.feed(Data(chunk.utf8))
        }
        #expect(all.count == 1)
        #expect(all.first?.data == #"{"type":"ping"}"#)
    }

    @Test func splitInsideUTF8Character() throws {
        var parser = SSEParser()
        let text = #"{"type":"rows","botId":"bot_1","label":"café ☕"}"#
        let bytes = Array(("data: " + text).utf8)
        // Split the frame into single bytes, including inside the multi-byte characters.
        var all: [SSEMessage] = []
        for byte in bytes {
            all += parser.feed(Data([byte]))
        }
        all += parser.feed(Data([0x0A, 0x0A])) // the terminating blank line
        #expect(all.count == 1)
        #expect(all.first?.data == text)
    }

    @Test func crlfSplitAcrossChunks() throws {
        var parser = SSEParser()
        var all = parser.feed(Data("data: {\"type\":\"ping\"}\r".utf8))
        #expect(all.isEmpty)
        all += parser.feed(Data("\n".utf8))
        #expect(all.isEmpty) // the data line is complete, the frame is not
        all += parser.feed(Data("\r".utf8))
        #expect(all.count == 1) // the CR ends the blank line
        all += parser.feed(Data("\n".utf8))
        #expect(all.count == 1) // the LF of that CRLF is not a second blank line
        all += parser.feed(Data("data: x\r\n\r\n".utf8))
        #expect(all.count == 2)
        #expect(all.last?.data == "x")
    }

    @Test func emptyDataLineIsEmitted() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("data:\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == "")
    }

    @Test func frameWithoutDataOrEventEmitsNothing() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("id: 7\n\n".utf8))
        #expect(messages.isEmpty)
    }

    @Test func unknownFieldsAreIgnored() throws {
        var parser = SSEParser()
        let messages = parser.feed(Data("retry: 5000\ndata: {\"type\":\"ping\"}\n\n".utf8))
        #expect(messages.count == 1)
        #expect(messages.first?.data == #"{"type":"ping"}"#)
    }

    @Test func leadingBOMIsStripped() throws {
        var parser = SSEParser()
        var all = parser.feed(Data([0xEF, 0xBB]))
        #expect(all.isEmpty)
        all += parser.feed(Data([0xBF]))
        all += parser.feed(Data("data: {\"type\":\"ping\"}\n\n".utf8))
        #expect(all.count == 1)
        #expect(all.first?.data == #"{"type":"ping"}"#)
    }

    @Test func resetDropsPartialFrame() throws {
        var parser = SSEParser()
        var all = parser.feed(Data("data: {\"type\":\"".utf8))
        #expect(all.isEmpty)
        parser.reset()
        all += parser.feed(Data("data: {\"type\":\"ping\"}\n\n".utf8))
        #expect(all.count == 1)
    }
}
