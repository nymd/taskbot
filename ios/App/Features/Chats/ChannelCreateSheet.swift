import SwiftUI
import TaskbotKit

/// Creates a channel: name, purpose, colour and a fixed icon.
struct ChannelCreateSheet: View {
    @Environment(\.dismiss) private var dismiss
    let client: TaskbotClient
    let onCreated: () -> Void
    var onUnauthorized: (@MainActor () -> Void)? = nil

    @State private var name = ""
    @State private var purpose = ""
    @State private var selectedColor = "blue"
    @State private var error: String?
    @State private var isSaving = false

    private let nameLimit = 60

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
            .navigationTitle("New channel")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        Task {
                            await create()
                        }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSaving)
                }
            }
        }
    }

    private func create() async {
        guard !isSaving else { return }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            _ = try await client.createChannel(
                name: trimmedName,
                icon: "checkbox",
                color: selectedColor,
                purpose: purpose.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            onCreated()
            dismiss()
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            if case .unauthorized = error {
                onUnauthorized?()
            }
        } catch {
            if Task.isCancelled { return }
            self.error = "Could not create the channel."
        }
    }
}

#Preview("ChannelCreateSheet") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    return ChannelCreateSheet(client: stubClient, onCreated: {})
}
