// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ParelloApp",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "ParelloDesktopCore", targets: ["ParelloDesktopCore"]),
        .executable(name: "ParelloDesktop", targets: ["ParelloDesktop"]),
    ],
    dependencies: [
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.11.0"),
    ],
    targets: [
        .target(name: "ParelloDesktopCore", path: "Sources/ParelloDesktopCore"),
        .executableTarget(
            name: "ParelloDesktop",
            dependencies: ["ParelloDesktopCore", .product(name: "Sparkle", package: "Sparkle")],
            path: "Sources/ParelloDesktop"
        ),
        .testTarget(
            name: "ParelloDesktopCoreTests",
            dependencies: ["ParelloDesktopCore"],
            path: "Tests/ParelloDesktopCoreTests"
        ),
    ]
)
