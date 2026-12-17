import PhotosUI
import SwiftUI
import TaskbotKit
import UniformTypeIdentifiers

/// The composer's attachment row: the chips and the pickers. The `.photosPicker` and
/// `.fileImporter` hang on this view, OUTSIDE any menu, so the screen's paperclip menu only sets
/// a `@State` flag and one tap fires one action. Both the chat and the task detail composer use
/// this view, so they follow the same attachment rules.
struct AttachmentsComposer: View {
    /// Plain `let`, not `@Bindable`: the model is only read and mutated through method calls,
    /// never through a binding.
    let model: AttachmentsModel
    /// Supplies the client for imports; nil while signed out.
    let clientProvider: () -> TaskbotClient?
    /// True while a message with these chips is being sent: every chip's remove button stays
    /// disabled, because removing a chip would delete a file being sent.
    var isSending = false
    /// The screen's picker flags: the paperclip menu sets them, this view hosts the pickers.
    @Binding var showsPhotosPicker: Bool
    @Binding var showsFileImporter: Bool

    @State private var photoItems: [PhotosPickerItem] = []

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            if !model.chips.isEmpty {
                chips
            }
            if let message = model.message {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
        }
        .photosPicker(
            isPresented: $showsPhotosPicker,
            selection: $photoItems,
            maxSelectionCount: photoSelectionCount,
            matching: .images
        )
        .fileImporter(
            isPresented: $showsFileImporter,
            allowedContentTypes: Self.allowedContentTypes,
            allowsMultipleSelection: true
        ) { result in
            handleFileImport(result)
        }
        .onChange(of: photoItems) { _, items in
            handlePhotoItems(items)
        }
    }

    /// The picker's cap is the room left, so it never opens at zero.
    private var photoSelectionCount: Int {
        max(1, model.remainingRoom)
    }

    /// The picker types both composers allow; extensions the system does not know are skipped.
    private static let allowedContentTypes: [UTType] = {
        var types: [UTType] = [.pdf, .image, .plainText, .commaSeparatedText]
        for ext in ["docx", "xlsx", "md"] {
            if let type = UTType(filenameExtension: ext) {
                types.append(type)
            }
        }
        return types
    }()

    @ViewBuilder
    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Spacing.s) {
                ForEach(model.chips) { chip in
                    AttachmentChipView(chip: chip, isSending: isSending) {
                        model.remove(chip.id)
                    }
                }
            }
            .padding(.horizontal, Spacing.l)
        }
    }

    private func handlePhotoItems(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        defer {
            photoItems = []
            model.message = nil
        }
        guard let client = clientProvider() else { return }
        Task {
            await model.addPhotos(items, client: client)
        }
    }

    private func handleFileImport(_ result: Result<[URL], Error>) {
        model.message = nil
        switch result {
        case .success(let urls):
            guard !urls.isEmpty else { return }
            guard let client = clientProvider() else { return }
            Task {
                await model.addDroppedFiles(urls, client: client)
            }
        case .failure:
            model.message = "Could not open that file."
        }
    }
}

/// One chip: the file name, an upload or error glyph, and a remove button that stays disabled
/// only while a message is being sent. An uploading chip may be removed: its upload then deletes
/// the file when it completes.
struct AttachmentChipView: View {
    let chip: AttachmentChip
    var isSending = false
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: Spacing.xs) {
            Image(systemName: symbol)
                .font(.footnote)
                .foregroundStyle(symbolColor)
                .accessibilityHidden(true)
            Text(chip.name)
                .font(.footnote)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
            if chip.failed {
                Text("Failed")
                    .font(.caption2)
                    .foregroundStyle(Theme.danger)
            }
            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .accessibilityLabel("Remove \(chip.name)")
        }
        .padding(.horizontal, Spacing.s)
        .padding(.vertical, Spacing.xs)
        .background(Theme.surface, in: Capsule())
        .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
    }

    private var symbol: String {
        if chip.uploading { return "arrow.up.circle" }
        if chip.failed { return "exclamationmark.circle" }
        return "paperclip"
    }

    private var symbolColor: Color {
        if chip.failed { return Theme.danger }
        return Theme.textSecondary
    }
}
