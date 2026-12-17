import SwiftUI
import TaskbotKit

/// The "new bot" sheet: name, look picker and mode, following the web's CreateBotModal.
/// The picker shapes and colors are listed by hand (the kit enums are not `CaseIterable`).
struct CreateBotSheet: View {
    @Environment(\.dismiss) private var dismiss

    let model: BotsModel
    let onCreate: (Bot) -> Void

    @State private var name = ""
    @State private var shape: AvatarShape = .heart
    @State private var color: AvatarColor = .blue
    @State private var mode: BotMode = .personal
    @State private var isCreating = false
    @State private var error: String?

    static let pickerShapes: [AvatarShape] = [.blob, .cloud, .square, .sparkle, .clover, .heart, .flower, .teardrop, .tablet, .wedge, .house, .star, .hex]
    static let pickerColors: [AvatarColor] = [.black, .brown, .red, .yellow, .green, .cyan, .blue, .violet, .magenta, .gray]

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack {
                        Spacer()
                        BotIcon(shape: shape, color: color, size: 96)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                    TextField("Give your Bot a name", text: $name)
                        .textInputAutocapitalization(.words)
                }
                Section("Icon") {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 5), spacing: Spacing.s) {
                        ForEach(Self.pickerShapes, id: \.self) { option in
                            Button {
                                shape = option
                            } label: {
                                BotIcon(shape: option, color: color, size: 36)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .background(
                                        RoundedRectangle(cornerRadius: Radii.small)
                                            .stroke(shape == option ? Theme.link : Color.clear, lineWidth: 2)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(String(describing: option))
                        }
                    }
                }
                Section("Character color") {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 5), spacing: Spacing.s) {
                        ForEach(Self.pickerColors, id: \.self) { option in
                            Button {
                                color = option
                            } label: {
                                BotIcon(shape: shape, color: option, size: 36)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .background(
                                        RoundedRectangle(cornerRadius: Radii.small)
                                            .stroke(color == option ? Theme.link : Color.clear, lineWidth: 2)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(String(describing: option))
                        }
                    }
                }
                Section("Used as") {
                    Picker("Bot type", selection: $mode) {
                        Text("Private").tag(BotMode.personal)
                        Text("Shared").tag(BotMode.teammate)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                }
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle("Create New Bot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        create()
                    }
                    .disabled(!canCreate)
                }
            }
        }
    }

    private var canCreate: Bool {
        !isCreating && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func create() {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isCreating = true
        Task {
            do {
                let bot = try await model.create(name: trimmed, avatarShape: shape, avatarColor: color, mode: mode)
                error = nil
                onCreate(bot)
            } catch {
                self.error = BotsModel.errorMessage(from: error, fallback: "Could not create the Bot.")
                model.handleUnauthorizedIfNeeded(error)
            }
            isCreating = false
        }
    }
}

#Preview {
    CreateBotSheet(model: BotsModel()) { _ in }
        .environment(AppSession())
}
