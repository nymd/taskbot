import SwiftUI
import TaskbotKit

/// Edits a channel's name, colour and purpose (the server ignores icon changes). Parity with
/// the web's channel settings.
struct ChannelEditSheet: View {
    @Environment(\.dismiss) private var dismiss
    let channel: Channel
    let client: TaskbotClient
    var onSaved: (@MainActor () -> Void)? = nil
    var onUnauthorized: (@MainActor () -> Void)? = nil

    @State private var name: String
    @State private var selectedColor: String
    @State private var purpose: String
    @State private var error: String?
    @State private var isSaving = false

    private let nameLimit = 60

    init(channel: Channel, client: TaskbotClient, onSaved: (@MainActor () -> Void)? = nil, onUnauthorized: (@MainActor () -> Void)? = nil) {
        self.channel = channel
        self.client = client
        self.onSaved = onSaved
        self.onUnauthorized = onUnauthorized
        _name = State(initialValue: channel.name)
        _selectedColor = State(initialValue: channel.color)
        _purpose = State(initialValue: channel.purpose)
    }

    private var trimmedName: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canSave: Bool {
        !trimmedName.isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $name)
                        .onChange(of: name) { _, newValue in
                            if newValue.count > nameLimit {
                                name = String(newValue.prefix(nameLimit))
                            }
                        }
                    TextField("Purpose", text: $purpose, axis: .vertical)
                        .lineLimit(2...4)
                } header: {
                    Text("Details")
                }

                Section("Colour") {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 44))], spacing: Spacing.m) {
                        ForEach(ChatColor.names, id: \.self) { colorName in
                            Circle()
                                .fill(ChatColor.color(named: colorName))
                                .frame(width: 36, height: 36)
                                .overlay(
                                    Circle()
                                        .stroke(Theme.textPrimary, lineWidth: selectedColor == colorName ? 2 : 0)
                                )
                                .onTapGesture {
                                    selectedColor = colorName
                                }
                                .accessibilityLabel(colorName)
                        }
                    }
                    .padding(.vertical, Spacing.s)
                }

                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle("Channel settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            await save()
                        }
                    }
                    .disabled(!canSave || isSaving)
                }
            }
        }
    }

    private func save() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        error = nil
        do {
            _ = try await client.updateChannel(
                id: channel.id,
                name: trimmedName,
                color: selectedColor,
                purpose: purpose.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            onSaved?()
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            if case TaskbotError.unauthorized = error {
                onUnauthorized?()
            }
        }
    }
}

#Preview("ChannelEditSheet") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    let fixture = #"{"id":"ch_1","name":"Team","slug":"team","icon":"star","color":"blue","purpose":"Team space","unread":false,"greetingPending":false,"createdAt":1,"thread":{"id":"bot_1","name":"Taskbot","label":"","description":"","instructions":"","avatarShape":"blob","avatarColor":"black","mode":"personal","isPrimary":true,"kind":"agent","pinned":false,"effort":"high","voice":"eve","voiceSpeed":1.0,"voiceLanguage":"en","generation":1,"unread":0,"lastPreview":null,"lastActivityAt":1,"createdAt":1}}"#
    let channel = try! JSONDecoder().decode(Channel.self, from: Data(fixture.utf8))
    return ChannelEditSheet(channel: channel, client: stubClient)
}