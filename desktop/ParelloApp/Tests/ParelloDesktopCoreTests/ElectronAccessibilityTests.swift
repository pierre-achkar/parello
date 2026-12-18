import ApplicationServices
import XCTest
@testable import ParelloDesktopCore

@MainActor
final class ElectronAccessibilityTests: XCTestCase {
    private func makeBundle(electron: Bool) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString + ".app")
        let frameworks = url.appendingPathComponent("Contents/Frameworks")
        try FileManager.default.createDirectory(at: frameworks, withIntermediateDirectories: true)
        if electron {
            try FileManager.default.createDirectory(
                at: frameworks.appendingPathComponent("Electron Framework.framework"),
                withIntermediateDirectories: true
            )
        }
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    func testIsElectronDetectsFramework() throws {
        XCTAssertTrue(ElectronAccessibility.isElectron(bundleURL: try makeBundle(electron: true)))
        XCTAssertFalse(ElectronAccessibility.isElectron(bundleURL: try makeBundle(electron: false)))
        XCTAssertFalse(ElectronAccessibility.isElectron(bundleURL: nil))
    }

    func testEnablesElectronAppOnce() throws {
        var calls: [pid_t] = []
        let sut = ElectronAccessibility(isTrusted: { true }, setManualAccessibility: { calls.append($0); return .success })
        let bundle = try makeBundle(electron: true)
        sut.enable(pid: 42, bundleURL: bundle)
        sut.enable(pid: 42, bundleURL: bundle)
        XCTAssertEqual(calls, [42])
    }

    func testSkipsNonElectronApp() throws {
        var calls = 0
        let sut = ElectronAccessibility(isTrusted: { true }, setManualAccessibility: { _ in calls += 1; return .success })
        sut.enable(pid: 1, bundleURL: try makeBundle(electron: false))
        XCTAssertEqual(calls, 0)
    }

    func testSkipsWhenNotTrusted() throws {
        var calls = 0
        let sut = ElectronAccessibility(isTrusted: { false }, setManualAccessibility: { _ in calls += 1; return .success })
        sut.enable(pid: 1, bundleURL: try makeBundle(electron: true))
        XCTAssertEqual(calls, 0)
    }

    func testRetriesAfterFailure() throws {
        var results: [AXError] = [.cannotComplete, .success]
        var calls = 0
        let sut = ElectronAccessibility(isTrusted: { true }, setManualAccessibility: { _ in calls += 1; return results.removeFirst() })
        let bundle = try makeBundle(electron: true)
        sut.enable(pid: 7, bundleURL: bundle)
        sut.enable(pid: 7, bundleURL: bundle)
        sut.enable(pid: 7, bundleURL: bundle)
        XCTAssertEqual(calls, 2)
    }
}
