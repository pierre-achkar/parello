import Foundation
import XCTest
@testable import ParelloDesktopCore

final class DesktopInstanceLockTests: XCTestCase {
    func test_applicationLockRootDoesNotFollowIsolatedDataRoots() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("parello-home-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let firstDataRoot = DesktopPaths.stateRoot(
            environment: ["PARELLO_STATE_ROOT": "/tmp/parello-qa-one"], homeDirectory: home
        )
        let secondDataRoot = DesktopPaths.stateRoot(
            environment: ["PARELLO_STATE_ROOT": "/tmp/parello-qa-two"], homeDirectory: home
        )

        XCTAssertNotEqual(firstDataRoot, secondDataRoot)
        let appLockRoot = DesktopPaths.instanceLockRoot(homeDirectory: home)
        var first: DesktopInstanceLock? = DesktopInstanceLock(stateRoot: appLockRoot)
        let second = DesktopInstanceLock(stateRoot: DesktopPaths.instanceLockRoot(homeDirectory: home))

        XCTAssertNotNil(first)
        XCTAssertNil(second)
        first = nil
    }

    func test_state_root_defaults_to_application_support_and_allows_qa_override() {
        let home = URL(fileURLWithPath: "/tmp/parello-user", isDirectory: true)
        XCTAssertEqual(
            DesktopPaths.stateRoot(environment: [:], homeDirectory: home).path,
            "/tmp/parello-user/Library/Application Support/Parello"
        )
        XCTAssertEqual(
            DesktopPaths.stateRoot(
                environment: ["PARELLO_STATE_ROOT": "/tmp/parello-qa"],
                homeDirectory: home
            ).path,
            "/tmp/parello-qa"
        )
    }

    func test_lock_allows_only_one_owner_and_releases_on_deallocation() throws {
        let stateRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)

        var first: DesktopInstanceLock? = DesktopInstanceLock(stateRoot: stateRoot)
        XCTAssertNotNil(first)
        XCTAssertNil(DesktopInstanceLock(stateRoot: stateRoot))

        first = nil
        XCTAssertNotNil(DesktopInstanceLock(stateRoot: stateRoot))
    }
}
