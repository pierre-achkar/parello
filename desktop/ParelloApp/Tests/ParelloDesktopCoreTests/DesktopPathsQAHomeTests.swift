import Foundation
import XCTest
@testable import ParelloDesktopCore

final class DesktopPathsQAHomeTests: XCTestCase {
    func testQAHomeRedirectsApplicationSupportOnlyWhenSet() {
        XCTAssertEqual(DesktopPaths.home(environment: ["PARELLO_QA_HOME": "/tmp/qa-home"]).path, "/tmp/qa-home")
        XCTAssertEqual(DesktopPaths.home(environment: [:]), FileManager.default.homeDirectoryForCurrentUser)
    }
}
