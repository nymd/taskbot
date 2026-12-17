// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "TaskbotKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "TaskbotKit", targets: ["TaskbotKit"]),
    ],
    targets: [
        .target(name: "TaskbotKit"),
        .testTarget(name: "TaskbotKitTests", dependencies: ["TaskbotKit"]),
    ]
)
