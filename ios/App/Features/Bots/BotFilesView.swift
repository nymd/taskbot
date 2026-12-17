import SwiftUI
import TaskbotKit

/// The bot's file library: browse folders, wake the computer when it sleeps, download and share.
struct BotFilesView: View {
    @Environment(AppSession.self) private var session

    let bot: Bot
    let model: BotsModel

    @State private var path = ""
    @State private var loadedPath: String?
    @State private var listing: BotFileListing?
    @State private var isLoading = false
    @State private var isWaking = false
    @State private var didLoadOnce = false
    @State private var loadError: String?
    @State private var downloadError: String?
    @State private var busyFileName: String?
    @State private var isOnScreen = false

    var body: some View {
        VStack(spacing: 0) {
            content
        }
        .navigationTitle("Files")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await load(wake: false) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(isLoading)
                .accessibilityLabel("Refresh files")
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let downloadError {
                Text(downloadError)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .padding(.horizontal, Spacing.l)
                    .padding(.vertical, Spacing.s)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.surface)
            }
        }
        .task(id: path) {
            await load(wake: false)
        }
        // On a stable container, not on a branched Group: appear/disappear on a Group can leave
        // `isOnScreen` false when the branch changes.
        .onAppear {
            isOnScreen = true
        }
        .onDisappear {
            isOnScreen = false
        }
        .refreshable {
            await load(wake: false)
        }
    }

    @ViewBuilder
    private var content: some View {
        if isLoading && !didLoadOnce {
            ProgressView("Looking for files…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let loadError {
            errorState(loadError, withCrumbs: true)
        } else if let listing, listing.status == .asleep {
            asleepView
        } else if let listing, listing.status == .error {
            errorState(listing.error ?? "Couldn't reach the computer.", withCrumbs: true)
        } else if let listing, listing.files.isEmpty {
            VStack(spacing: Spacing.l) {
                if !crumbs.isEmpty {
                    BreadcrumbsBar(crumbs: crumbs, onNavigate: { newPath in path = newPath })
                        .padding(.horizontal, Spacing.l)
                }
                EmptyStateView(
                    symbol: "folder",
                    title: path.isEmpty ? "No files yet." : "This folder is empty.",
                    message: path.isEmpty ? "Files that \(bot.name) creates, like reports and notes, are kept here." : nil
                )
                Button("Refresh") {
                    Task { await load(wake: false) }
                }
                .font(.subheadline)
                .foregroundStyle(Theme.link)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            fileList
        }
    }

    /// Rows only while they belong to the current path: a reply for an older folder is dropped.
    private var currentFiles: [BotFile] {
        guard let listing, loadedPath == path, listing.status == .ok else { return [] }
        return listing.files
    }

    private var crumbs: [String] {
        path.split(separator: "/").map(String.init)
    }

    @ViewBuilder
    private var fileList: some View {
        List {
            if !crumbs.isEmpty {
                Section {
                    BreadcrumbsBar(crumbs: crumbs, onNavigate: { newPath in path = newPath })
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
            }
            Section {
                ForEach(currentFiles, id: \.name) { file in
                    BotFileRow(file: file, isDownloading: busyFileName == file.name) {
                        if file.isDir {
                            path = path.isEmpty ? file.name : "\(path)/\(file.name)"
                        } else {
                            download(file)
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    private func errorState(_ message: String, withCrumbs: Bool) -> some View {
        VStack(spacing: Spacing.l) {
            if withCrumbs, !crumbs.isEmpty {
                BreadcrumbsBar(crumbs: crumbs, onNavigate: { newPath in path = newPath })
                    .padding(.horizontal, Spacing.l)
            }
            EmptyStateView(
                symbol: "exclamationmark.triangle",
                title: "Couldn't reach the computer.",
                message: message
            )
            Button("Try again") {
                Task { await load(wake: false) }
            }
            .font(.subheadline)
            .foregroundStyle(Theme.link)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var asleepView: some View {
        VStack(spacing: Spacing.l) {
            if !crumbs.isEmpty {
                BreadcrumbsBar(crumbs: crumbs, onNavigate: { newPath in path = newPath })
                    .padding(.horizontal, Spacing.l)
            }
            EmptyStateView(
                symbol: "moon.zzz",
                title: "\(bot.name)'s computer is asleep.",
                message: "Wake it to see saved files."
            )
            // One spinner for both the wake and the reload that follows it.
            if isWaking {
                ProgressView("Waking…")
            } else {
                Button("Wake and show files") {
                    Task { await load(wake: true) }
                }
                .buttonStyle(.borderedProminent)
                Button("Refresh") {
                    Task { await load(wake: false) }
                }
                .font(.subheadline)
                .foregroundStyle(Theme.link)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func load(wake: Bool) async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        let requestPath = path
        isLoading = true
        if wake { isWaking = true }
        defer {
            if !Task.isCancelled {
                isLoading = false
                isWaking = false
                didLoadOnce = true
            }
        }
        do {
            let result = try await client.botFiles(id: bot.id, path: requestPath, wake: wake)
            guard requestPath == path else { return }
            listing = result
            loadedPath = requestPath
            loadError = nil
        } catch is CancellationError {
            // Cancelled with the screen: keep any earlier state; no error flash.
        } catch {
            guard requestPath == path else { return }
            loadError = BotsModel.errorMessage(from: error, fallback: "Could not load the files.")
            model.handleUnauthorizedIfNeeded(error)
        }
    }

    private func download(_ file: BotFile) {
        guard busyFileName == nil else { return }
        busyFileName = file.name
        Task {
            defer { busyFileName = nil }
            let relative = path.isEmpty ? file.name : "\(path)/\(file.name)"
            do {
                let downloadResult = try await model.downloadBotFile(botId: bot.id, path: relative)
                // The user may have left the screen while the file downloaded; then the share
                // sheet never shows up and the temp directory is dropped instead.
                if !isOnScreen {
                    try? FileManager.default.removeItem(at: downloadResult.url.deletingLastPathComponent())
                    return
                }
                try await model.share(downloadResult)
                downloadError = nil
            } catch is CancellationError {
                // Cancelled with the screen: not an error.
            } catch {
                if let message = BotsModel.errorMessage(from: error, fallback: "Couldn't download \(file.name).") {
                    downloadError = message
                }
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

/// One file row: folder or document, name and size/date meta.
struct BotFileRow: View {
    let file: BotFile
    let isDownloading: Bool
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: Spacing.m) {
                Image(systemName: file.isDir ? "folder.fill" : "doc.text")
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name)
                        .font(.body)
                        .foregroundStyle(Theme.textPrimary)
                    Text(meta)
                        .font(.caption)
                        .foregroundStyle(Theme.textTertiary)
                }
                Spacer()
                if !file.isDir {
                    if isDownloading {
                        ProgressView()
                    } else {
                        Image(systemName: "square.and.arrow.up")
                            .foregroundStyle(Theme.textSecondary)
                    }
                } else {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.textTertiary)
                }
            }
            .padding(.vertical, Spacing.xs)
        }
        .buttonStyle(.plain)
        .disabled(isDownloading)
    }

    private var meta: String {
        if file.isDir { return "Folder" }
        return "\(Self.formatBytes(file.size)) · \(Formatting.relativeShort(file.modifiedAt))"
    }

    /// The web's byte formatting: "512 B", "9.5 KB", "1.2 MB".
    static func formatBytes(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 {
            let kb = Double(bytes) / 1024
            return String(format: kb < 10 ? "%.1f KB" : "%.0f KB", kb)
        }
        return String(format: "%.1f MB", Double(bytes) / 1024 / 1024)
    }
}

/// The folder breadcrumbs: "Files › reports › 2025".
struct BreadcrumbsBar: View {
    let crumbs: [String]
    let onNavigate: (String) -> Void

    var body: some View {
        HStack(spacing: Spacing.xs) {
            Button("Files") {
                onNavigate("")
            }
            .font(.subheadline)
            .foregroundStyle(Theme.link)
            ForEach(Array(crumbs.enumerated()), id: \.offset) { index, crumb in
                Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(Theme.textTertiary)
                Button(crumbs[index]) {
                    onNavigate(crumbs[0...index].joined(separator: "/"))
                }
                .font(.subheadline)
                .foregroundStyle(Theme.link)
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.s)
    }
}

#Preview {
    NavigationStack {
        BotFilesView(bot: BotPreviewStub.bot, model: BotsModel())
    }
    .environment(AppSession())
}

/// A stub bot for the preview; no network.
enum BotPreviewStub {
    static let bot = Bot(
        id: "b1", name: "Taskbot", label: "", description: "", instructions: "",
        avatarShape: .blob, avatarColor: .blue, mode: .personal, isPrimary: true,
        kind: .agent, pinned: false, effort: .high, voice: "", voiceSpeed: 1, voiceLanguage: "",
        generation: 1, unread: 0, lastPreview: nil, lastActivityAt: 0, createdAt: 0
    )
}
