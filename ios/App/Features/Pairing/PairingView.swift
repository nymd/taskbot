import SwiftUI
import AVFoundation
import TaskbotKit

/// What the QR code holds: the server URL and the pairing code.
struct PairPayload: Decodable {
    let url: String
    let code: String
}

/// Maps a pairing failure to a sentence a human can act on.
func pairingErrorMessage(_ error: Error) -> String {
    if error is KeychainSaveFailure {
        return "Could not save the login on this device."
    }
    if let error = error as? TaskbotError {
        switch error {
        case .unauthorized:
            return "That code is invalid or expired."
        case .notFound:
            return "Pairing is not set up on the server."
        case .conflict:
            return "Pairing is turned off on the server."
        case .server(let status, _) where status == 429:
            return "Too many attempts, try again later."
        case .transport:
            return "Could not reach the server."
        default:
            return "Pairing failed."
        }
    }
    return "Could not reach the server."
}

/// The pairing screen: scan a QR code or enter the URL and code by hand.
struct PairingView: View {
    @Environment(AppSession.self) private var session

    @State private var urlString = ""
    @State private var code = ""
    @State private var isPairing = false
    @State private var errorMessage: String?
    @State private var showScanner = false
    @State private var cameraAvailable = true

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                VStack(alignment: .leading, spacing: Spacing.s) {
                    Text("Connect to taskbot")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Theme.textPrimary)
                    Text("Scan the QR code from your taskbot settings, or enter the address and code below.")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                }
                .padding(.top, Spacing.xl)

                Button {
                    startScan()
                } label: {
                    Label("Scan QR code", systemImage: "qrcode.viewfinder")
                        .font(.body.weight(.medium))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radii.small)
                                .stroke(Theme.border, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)

                if !cameraAvailable {
                    Text("Camera access is not available, so you cannot scan here. Enter the address and code below.")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }

                VStack(alignment: .leading, spacing: Spacing.s) {
                    Text("Server address")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                    TextField("https://your-taskbot.example", text: $urlString)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(Spacing.m)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.small))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radii.small)
                                .stroke(Theme.border, lineWidth: 1)
                        )
                }

                VStack(alignment: .leading, spacing: Spacing.s) {
                    Text("Pairing code")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                    TextField("Code from the web app", text: $code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(Spacing.m)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.small))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radii.small)
                                .stroke(Theme.border, lineWidth: 1)
                        )
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }

                PrimaryButton(title: "Pair this device", enabled: !isPairing) {
                    pair()
                }

                Spacer(minLength: Spacing.xl)
            }
            .padding(.horizontal, Spacing.l)
        }
        .background(Theme.background)
        .scrollIndicators(.hidden)
        .fullScreenCover(isPresented: $showScanner) {
            QRScannerView { payload in
                showScanner = false
                urlString = payload.url
                code = payload.code
            }
        }
        .task {
            cameraAvailable = Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil
        }
    }

    private func startScan() {
        guard Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil else {
            cameraAvailable = false
            return
        }
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch status {
        case .authorized:
            showScanner = true
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                Task { @MainActor in
                    if granted { showScanner = true } else { cameraAvailable = false }
                }
            }
        default:
            cameraAvailable = false
        }
    }

    private func pair() {
        let trimmedURL = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmedURL), url.scheme?.lowercased() == "https", url.host != nil, url.user == nil else {
            errorMessage = "Enter the full https address from the QR code."
            return
        }
        isPairing = true
        errorMessage = nil
        Task {
            defer { isPairing = false }
            do {
                try await session.pair(urlString: trimmedURL, code: trimmedCode)
            } catch {
                errorMessage = pairingErrorMessage(error)
            }
        }
    }
}

/// A camera view that reads one QR code and calls back with its payload.
struct QRScannerView: View {
    let onScan: (PairPayload) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScannerRepresentable(onScan: onScan)
            .overlay(alignment: .topTrailing) {
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title2)
                        .foregroundStyle(.white.opacity(0.8))
                }
                .padding(Spacing.l)
            }
            .ignoresSafeArea()
    }
}

/// The `AVCaptureMetadataOutput` session behind the scanner.
struct ScannerRepresentable: UIViewControllerRepresentable {
    let onScan: (PairPayload) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onScan: onScan)
    }

    func makeUIViewController(context: Context) -> ScannerViewController {
        let controller = ScannerViewController()
        controller.coordinator = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: ScannerViewController, context: Context) {}

    final class Coordinator: NSObject {
        let onScan: (PairPayload) -> Void
        private var hasScanned = false

        init(onScan: @escaping (PairPayload) -> Void) {
            self.onScan = onScan
        }

        func handle(_ string: String) {
            guard !hasScanned, let data = string.data(using: .utf8) else { return }
            guard let payload = try? JSONDecoder().decode(PairPayload.self, from: data) else { return }
            hasScanned = true
            onScan(payload)
        }
    }
}

final class ScannerViewController: UIViewController {
    var coordinator: ScannerRepresentable.Coordinator?
    private let session = AVCaptureSession()
    private var isConfigured = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        startIfNeeded()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        startIfNeeded()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if session.isRunning {
            session.stopRunning()
        }
    }

    private func startIfNeeded() {
        guard !isConfigured else { return }
        isConfigured = true
        nonisolated(unsafe) let capture = session
        DispatchQueue.global(qos: .userInitiated).async {
            capture.startRunning()
        }
    }
}

extension ScannerViewController: @preconcurrency AVCaptureMetadataOutputObjectsDelegate {
    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              object.type == .qr,
              let string = object.stringValue else { return }
        coordinator?.handle(string)
    }
}

#Preview {
    PairingView()
        .environment(AppSession())
}
