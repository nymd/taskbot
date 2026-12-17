import Foundation
import Observation
import PhotosUI
import SwiftUI
import TaskbotKit
import UIKit
import UniformTypeIdentifiers

/// One chip in a composer: a file on its way to the server, then into the message.
@MainActor
@Observable
final class AttachmentChip: Identifiable {
    let id = UUID()
    var name: String
    var attachment: TaskbotKit.Attachment?
    /// True while the upload request is in flight.
    var uploading = false
    /// True when the upload failed; the chip shows an error and can be removed without a DELETE.
    var failed = false
    /// True once the chip may have been sent: the file exists on the server, so removal only
    /// clears the chip and never deletes it.
    var sent = false
    /// True while the server is still processing the uploaded file.
    var isProcessing: Bool {
        attachment?.status == .processing
    }

    init(name: String) {
        self.name = name
    }
}

/// The attachment chips of one composer. Every screen owns its own model, so a late reply on one
/// screen never touches another chat or task.
@MainActor
@Observable
final class AttachmentsModel {
    /// The server's cap on attached files per message.
    static let maxChips = 10
    /// The server's upload cap: over it the upload would answer 413, so it is refused here.
    static let maxUploadBytes = 25 * 1024 * 1024

    private(set) var chips: [AttachmentChip] = []
    /// A refusal sentence for the picker ("too large", "at most 10 files"), shown by the composer.
    var message: String?

    /// The model keeps its client strongly: a chip's upload Task captures it, and an actor-typed
    /// value is `Sendable`, so crossing into the Task is legal.
    private var client: TaskbotClient?
    private var polls: [UUID: Task<Void, Never>] = [:]
    private var pendingDeletions: Set<UUID> = []

    /// True while any chip blocks sending: uploading, processing or failed.
    var hasBlockingChip: Bool {
        chips.contains { $0.uploading || $0.isProcessing || $0.failed }
    }

    /// The server ids of the chips that are ready to send, in chip order.
    var fileIds: [String] {
        chips.compactMap { $0.attachment?.id }
    }

    /// Room for more chips, so the picker never opens at zero.
    var remainingRoom: Int {
        max(0, Self.maxChips - chips.count)
    }

    func configure(client: TaskbotClient) {
        self.client = client
        resumePollingIfNeeded()
    }

    // MARK: - adding

    /// Adds chips from Photos; every image (HEIC included) is redrawn to JPEG first.
    func addPhotos(_ items: [PhotosPickerItem], client: TaskbotClient) async {
        configure(client: client)
        for item in items {
            guard roomForMore() else { continue }
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    message = "Could not read that photo."
                    continue
                }
                let payload = Self.jpegPayload(from: data) ?? (data, "photo.heic", "image/heic")
                await upload(data: payload.0, fileName: payload.1, mime: payload.2)
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                message = "Could not read that photo."
            }
        }
    }

    /// Adds chips from the Files importer; images are converted to JPEG first.
    func addFiles(_ urls: [URL], client: TaskbotClient) async {
        configure(client: client)
        for url in urls {
            guard roomForMore() else { continue }
            let scoped = url.startAccessingSecurityScopedResource()
            defer {
                if scoped { url.stopAccessingSecurityScopedResource() }
            }
            do {
                let data = try Data(contentsOf: url)
                if data.count > Self.maxUploadBytes {
                    message = "That file is larger than 25 MB."
                    continue
                }
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                if mime.hasPrefix("image/") {
                    let payload = Self.jpegPayload(from: data) ?? (data, url.lastPathComponent, mime)
                    await upload(data: payload.0, fileName: payload.1, mime: payload.2)
                } else {
                    await upload(data: data, fileName: url.lastPathComponent, mime: mime)
                }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                message = "Could not read that file."
            }
        }
    }

    /// Called when a view drops files on the composer; the cap message goes first.
    func addDroppedFiles(_ urls: [URL], client: TaskbotClient) async {
        guard !urls.isEmpty else { return }
        if urls.count > remainingRoom {
            message = "You can attach at most \(Self.maxChips) files."
        }
        await addFiles(urls, client: client)
    }

    private func roomForMore() -> Bool {
        guard chips.count < Self.maxChips else {
            message = "You can attach at most \(Self.maxChips) files."
            return false
        }
        return true
    }

    /// Redraws an image (HEIC included) as opaque white-backed JPEG at most 2048 px on its long
    /// edge. Returns nil when the data is not a decodable image.
    static func jpegPayload(from data: Data, maxSide: Double = 2048) -> (Data, String, String)? {
        guard let image = UIImage(data: data) else { return nil }
        let pixels = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        let target = scaledSize(width: pixels.width, height: pixels.height, maxSide: maxSide)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        format.opaque = true
        let size = CGSize(width: target.width, height: target.height)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let redrawn = renderer.image { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let jpeg = redrawn.jpegData(compressionQuality: 0.85) else { return nil }
        return (jpeg, "photo.jpg", "image/jpeg")
    }

    // MARK: - uploading

    private func upload(data: Data, fileName: String, mime: String) async {
        guard let client else { return }
        guard roomForMore() else { return }
        let chip = AttachmentChip(name: fileName)
        chip.uploading = true
        chips.append(chip)
        let chipID = chip.id
        do {
            let attachment = try await client.uploadFile(data: data, fileName: fileName, mime: mime)
            if pendingDeletions.remove(chipID) != nil {
                try? await client.deleteFile(id: attachment.id)
                chips.removeAll { $0.id == chipID }
                return
            }
            guard let current = chipWithID(chipID) else {
                // The chip was removed while its upload was in flight: the server file has no
                // message to carry it, so delete it now.
                try? await client.deleteFile(id: attachment.id)
                return
            }
            current.attachment = attachment
            current.uploading = false
            if attachment.status == .processing {
                startPolling(chipID)
            }
        } catch is CancellationError {
            remove(chipID)
        } catch {
            if Task.isCancelled { return }
            guard let current = chipWithID(chipID) else { return }
            current.uploading = false
            current.failed = true
        }
    }

    private func chipWithID(_ chipID: UUID) -> AttachmentChip? {
        chips.first { $0.id == chipID }
    }

    // MARK: - polling

    /// Polls `file(id:)` every 1.5 s while the server processes the file; ends when the chip is
    /// removed or the model stops polling.
    private func startPolling(_ chipID: UUID) {
        guard polls[chipID] == nil else { return }
        polls[chipID] = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1.5))
                if Task.isCancelled { return }
                guard let self else { return }
                guard let client = self.client, let chip = self.chipWithID(chipID), let fileID = chip.attachment?.id else {
                    self.polls[chipID] = nil
                    return
                }
                do {
                    let attachment = try await client.file(id: fileID)
                    guard let current = self.chipWithID(chipID) else {
                        self.polls[chipID] = nil
                        return
                    }
                    current.attachment = attachment
                    if attachment.status != .processing {
                        self.polls[chipID] = nil
                        return
                    }
                } catch is CancellationError {
                    return
                } catch {
                    if Task.isCancelled { return }
                }
            }
        }
    }

    /// Restarts polling for chips still processing, e.g. when the composer reappears.
    func resumePollingIfNeeded() {
        for chip in chips where chip.isProcessing {
            startPolling(chip.id)
        }
    }

    /// Called when the composer goes away: every poll ends.
    func stopPolling() {
        for task in polls.values {
            task.cancel()
        }
        polls.removeAll()
    }

    // MARK: - removing and sending

    /// Removes one chip. An unsent chip whose upload finished after removal deletes its server
    /// file; a sent chip is only cleared, never deleted; a failed chip needs no server call.
    func remove(_ chipID: UUID) {
        guard let chip = chipWithID(chipID) else { return }
        polls[chipID]?.cancel()
        polls[chipID] = nil
        if chip.uploading {
            pendingDeletions.insert(chipID)
            chips.removeAll { $0.id == chipID }
            return
        }
        if !chip.sent, !chip.failed, let fileID = chip.attachment?.id {
            let client = self.client
            Task {
                try? await client?.deleteFile(id: fileID)
            }
        }
        chips.removeAll { $0.id == chipID }
    }

    /// Clears every chip after a successful send; sent files belong to the message now, so none
    /// of them is deleted.
    func clearAfterSend() {
        chips.removeAll()
    }

    /// Marks every chip possibly sent after a `.transport`, `.decoding` or cancellation failure:
    /// the message may or may not have been written, so no chip is ever deleted afterwards.
    func markPossiblySent() {
        for chip in chips {
            chip.sent = true
            chip.failed = false
        }
    }
}
