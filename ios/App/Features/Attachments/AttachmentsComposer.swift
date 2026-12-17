import PhotosUI
import SwiftUI
import TaskbotKit
import UniformTypeIdentifiers

/// The composer's attachment row: the chips and the pickers. The pickers hang on this view,
/// OUTSIDE the paperclip menu, so a menu button only sets a `@State` flag and one tap fires one
/// action. Both the chat and the task detail composer use this view, so they follow the same
/// attachment rules.
struct AttachmentsComposer: View {
    @Bindable var model: AttachmentsModel
    /// Supplies the client for imports; nil while signed out.
    let clientProvider: () -> TaskbotClient?
    /// True while a message with these chips is being sent: the paperclip and every chip's
    /// remove button stay disabled, because removing a chip would delete a file being sent.
    var isSending = false
    /// The paperclip's enabled state; owned by the screen so it can disable it while sending.
    var canAttach = true

    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showsPhotosPicker = false
    @State private var showsFileImporter = false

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

    /// The paperclip menu's label: a sibling of the text field and the send button, styled
    /// borderless so one tap fires one action.
    @ViewBuilder
    var attachmentMenu: some View {
        Menu {
            Button("Photos") {
                showsPhotosPicker = true
            }
            Button("Files") {
                showsFileImporter = true
            }
        } label: {
            Image(systemName: "paperclip")
                .font(.system(size: 24))
                .foregroundStyle(canAttach ? Theme.link : Theme.textTertiary)
        }
        .buttonStyle(.borderless)
        .disabled(!canAttach)
        .accessibilityLabel("Attach a file")
    }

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
        guard let client = clientProvider() else { return }
        Task {
            await model.addPhotos(items, client: client)
        }
    }

    private func handleFileImport(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            guard !urls.isEmpty, let client = clientProvider() else { return }
            Task {
                await model.addFiles(urls, client: client)
            }
        case .failure:
            model.message = "Could not open that file."
        }
    }
}

/// One chip: the file name, an upload or error glyph, and a remove button that stays disabled
/// while a message is being sent or the chip is uploading.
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
            .disabled(isSending || chip.uploading)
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
