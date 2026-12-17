// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "GrokbotKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "GrokbotKit", targets: ["GrokbotKit"]),
    ],
    targets: [
        .target(name: "GrokbotKit"),
        .testTarget(name: "GrokbotKitTests", dependencies: ["GrokbotKit"]),
    ]
)
