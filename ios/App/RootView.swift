import SwiftUI

/// The app's root. The tab shell, pairing and the feature screens are added under `Features/`.
struct RootView: View {
    var body: some View {
        Text("grokbot")
            .font(.title2)
            .foregroundStyle(.secondary)
    }
}

#Preview {
    RootView()
}
