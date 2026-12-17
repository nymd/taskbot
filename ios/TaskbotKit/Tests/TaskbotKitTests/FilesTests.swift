import Foundation
import Testing

@testable import TaskbotKit

/// Files, attachments and file-id sending. Members of `StubbedTests` share the stub's static
/// state, so every stub-using test is a member of the one `.serialized` suite.
extension StubbedTests {
    private static let fileInfoJSON = #"{"id":"fil_1","name":"photo.jpg","mime":"image/jpeg","size":1234,"status":"processing","summary":null}"#

    private static func messageRowJSON(attachments: String? = nil) -> String {
        let attachmentsPart = attachments.map { ",\"attachments\":\($0)" } ?? ""
        return #"""
        {"botId":"bot_1","generation":1,"seq":1,"updatedSeq":1,"kind":"message","body":{"type":"message","role":"user","text":"hi"\#(attachmentsPart)},"createdAt":1}
        """#
    }

    private static let taskJSON = #"{"id":"tsk_1","botId":"bot_1","title":"T","state":"ready","note":"","area":null,"updatedAt":1}"#

    // MARK: - MessageBody attachments

    @Test func messageBodyDecodesAttachments() async throws {
        let body = try decodeFixture(
            #"{"type":"message","role":"user","text":"hi","attachments":[{"id":"fil_1","name":"photo.jpg","mime":"image/jpeg","size":1234,"status":"ready","summary":"A beach photo"}]}"#,
            as: TaskbotKit.MessageBody.self
        )
        #expect(body.text == "hi")
        let attachments = try #require(body.attachments)
        #expect(attachments.count == 1)
        #expect(attachments[0].id == "fil_1")
        #expect(attachments[0].name == "photo.jpg")
        #expect(attachments[0].mime == "image/jpeg")
        #expect(attachments[0].size == 1234)
        #expect(attachments[0].status == .ready)
        #expect(attachments[0].summary == "A beach photo")
    }

    @Test func messageBodyDecodesWithoutAttachments() async throws {
        let body = try decodeFixture(
            #"{"type":"message","role":"user","text":"hi"}"#,
            as: TaskbotKit.MessageBody.self
        )
        #expect(body.attachments == nil)
    }

    @Test func messageBodyEncodesAttachmentsOnlyWhenSet() async throws {
        let attachment = TaskbotKit.Attachment(id: "fil_1", name: "f.txt", mime: "text/plain", size: 3, status: .ready, summary: nil)
        let withAttachments = TaskbotKit.MessageBody(role: .user, text: "x", attachments: [attachment])
        let data = try JSONEncoder().encode(withAttachments)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(object["attachments"] is [Any])
        let without = TaskbotKit.MessageBody(role: .user, text: "x")
        let plainData = try JSONEncoder().encode(without)
        let plainObject = try #require(JSONSerialization.jsonObject(with: plainData) as? [String: Any])
        #expect(plainObject["attachments"] == nil)
    }

    @Test func messageBodyKeepsEmptyAttachmentList() async throws {
        let body = try decodeFixture(
            #"{"type":"message","role":"user","text":"hi","attachments":[]}"#,
            as: TaskbotKit.MessageBody.self
        )
        #expect(body.attachments?.isEmpty == true)
    }

    @Test func attachmentRowDecodesInsideMessageRow() async throws {
        let attachments = #"[{"id":"fil_1","name":"photo.jpg","mime":"image/jpeg","size":1234,"status":"processing","summary":null}]"#
        let row = try decodeFixture(Self.messageRowJSON(attachments: attachments), as: Row.self)
        guard case .message(let body) = row.body else {
            Issue.record("Expected a message row")
            return
        }
        #expect(body.attachments?.first?.id == "fil_1")
        #expect(body.attachments?.first?.status == TaskbotKit.FileStatus.processing)
    }

    @Test func fileStatusFallsBackToUnknown() async throws {
        let status = try decodeFixture(#""mystery""#, as: FileStatus.self)
        #expect(status == .unknown)
        let ready = try decodeFixture(#""ready""#, as: FileStatus.self)
        #expect(ready == .ready)
        let partial = try decodeFixture(#""partial""#, as: FileStatus.self)
        #expect(partial == .partial)
        let unreadable = try decodeFixture(#""unreadable""#, as: FileStatus.self)
        #expect(unreadable == .unreadable)
    }

    @Test func attachmentDecodesUnknownStatus() async throws {
        let attachment = try decodeFixture(
            #"{"id":"fil_1","name":"f","mime":"application/pdf","size":10,"status":"weird","summary":"s"}"#,
            as: TaskbotKit.Attachment.self
        )
        #expect(attachment.status == .unknown)
        #expect(attachment.summary == "s")
    }

    // MARK: - upload, file, delete

    @Test func uploadFilePostsMultipartWithBearer() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"file":\#(Self.fileInfoJSON)}"#)
            let client = makeStubClient()
            let attachment = try await client.uploadFile(data: Data("hello".utf8), fileName: "hello.txt", mime: "text/plain")
            #expect(attachment.id == "fil_1")
            #expect(attachment.status == .processing)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/files")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let contentType = try #require(request.value(forHTTPHeaderField: "Content-Type"))
            #expect(contentType.hasPrefix("multipart/form-data; boundary="))
            let body = StubURLProtocol.bodies.first ?? Data()
            let text = String(decoding: body, as: UTF8.self)
            #expect(text.contains("name=\"file\""))
            #expect(text.contains("filename=\"hello.txt\""))
            #expect(text.contains("Content-Type: text/plain"))
            #expect(text.contains("hello"))
            let boundary = contentType.replacingOccurrences(of: "multipart/form-data; boundary=", with: "")
            #expect(text.contains("--\(boundary)--"))
        }
    }

    @Test func uploadFileStripsQuotesAndLineBreaksFromName() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"file":\#(Self.fileInfoJSON)}"#)
            let client = makeStubClient()
            _ = try await client.uploadFile(data: Data("x".utf8), fileName: "evil\"\r\nname.txt", mime: "text/plain")
            let body = StubURLProtocol.bodies.first ?? Data()
            let text = String(decoding: body, as: UTF8.self)
            #expect(text.contains("filename=\"evilname.txt\""))
            #expect(!text.contains("evil\"\r\n"))
            #expect(!text.contains("evil\r\n"))
            #expect(!text.contains("evil\"\n"))
        }
    }

    @Test func uploadFileOverSizeLimitIsServerError413() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 413, json: #"{"error":"file too large"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.server(413, "file too large")) {
                _ = try await client.uploadFile(data: Data(), fileName: "big.bin", mime: "application/octet-stream")
            }
        }
    }

    @Test func uploadFileEmptyFileIsServerError400() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 400, json: #"{"error":"empty file"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.server(400, "empty file")) {
                _ = try await client.uploadFile(data: Data(), fileName: "empty.bin", mime: "application/octet-stream")
            }
        }
    }

    @Test func fileGetsFileInfo() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"file":\#(Self.fileInfoJSON)}"#)
            let client = makeStubClient()
            let attachment = try await client.file(id: "fil_1")
            #expect(attachment.id == "fil_1")
            #expect(attachment.name == "photo.jpg")
            #expect(attachment.mime == "image/jpeg")
            #expect(attachment.size == 1234)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/files/fil_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func deleteFileDeletesFileRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteFile(id: "fil_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/files/fil_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    // MARK: - fileIds on send and reply

    @Test func sendMessageCarriesFileIds() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"row":\#(Self.messageRowJSON())}"#)
            let client = makeStubClient()
            _ = try await client.sendMessage(botId: "bot_1", text: "hi", fileIds: ["fil_1", "fil_2"])
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/messages")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(object["text"] as? String == "hi")
            #expect(object["fileIds"] as? [String] == ["fil_1", "fil_2"])
        }
    }

    @Test func sendMessageOmitsFileIdsWhenEmpty() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"row":\#(Self.messageRowJSON())}"#)
            let client = makeStubClient()
            _ = try await client.sendMessage(botId: "bot_1", text: "hi")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(object["text"] as? String == "hi")
            #expect(object["fileIds"] == nil)
        }
    }

    @Test func replyTaskCarriesFileIds() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"task":\#(Self.taskJSON)}"#)
            let client = makeStubClient()
            _ = try await client.replyTask(id: "tsk_1", text: "", fileIds: ["fil_1"])
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/tasks/tsk_1/reply")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(object["text"] as? String == "")
            #expect(object["fileIds"] as? [String] == ["fil_1"])
        }
    }

    @Test func replyTaskOmitsFileIdsWhenEmpty() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"task":\#(Self.taskJSON)}"#)
            let client = makeStubClient()
            _ = try await client.replyTask(id: "tsk_1", text: "hi")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(object["text"] as? String == "hi")
            #expect(object["fileIds"] == nil)
        }
    }

    @Test func sendWithProcessingFileIsConflict() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"file is still processing"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("file is still processing")) {
                _ = try await client.sendMessage(botId: "bot_1", text: "hi", fileIds: ["fil_1"])
            }
        }
    }

    // MARK: - scaledSize

    @Test func scaledSizeShrinksLargeLandscape() async throws {
        let result = scaledSize(width: 4000, height: 2000, maxSide: 2048)
        #expect(abs(result.width - 2048) < 0.0001)
        #expect(abs(result.height - 1024) < 0.0001)
    }

    @Test func scaledSizeNeverEnlarges() async throws {
        let result = scaledSize(width: 100, height: 50, maxSide: 2048)
        #expect(result.width == 100)
        #expect(result.height == 50)
    }

    @Test func scaledSizePortrait() async throws {
        let result = scaledSize(width: 1000, height: 3000, maxSide: 1500)
        #expect(abs(result.width - 500) < 0.0001)
        #expect(result.height == 1500)
    }

    @Test func scaledSizeExactSideStays() async throws {
        let result = scaledSize(width: 2048, height: 1024, maxSide: 2048)
        #expect(result.width == 2048)
        #expect(result.height == 1024)
    }
}
