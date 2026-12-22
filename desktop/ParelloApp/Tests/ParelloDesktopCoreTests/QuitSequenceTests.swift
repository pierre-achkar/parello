import XCTest
@testable import ParelloDesktopCore

@MainActor
final class QuitSequenceTests: XCTestCase {
    func test_backend_stops_only_after_the_page_has_answered() async {
        var steps: [String] = []
        await QuitSequence.run(limit: .seconds(5), flush: {
            steps.append("flush")
            try? await Task.sleep(for: .milliseconds(50))
            steps.append("answered")
        }, stop: { steps.append("stop") })
        XCTAssertEqual(steps, ["flush", "answered", "stop"])
    }

    func test_a_page_that_never_answers_does_not_keep_the_app_open() async {
        var stopped = false
        let started = ContinuousClock.now
        await QuitSequence.run(limit: .milliseconds(50), flush: {
            try? await Task.sleep(for: .seconds(3))
        }, stop: { stopped = true })
        XCTAssertTrue(stopped)
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(2))
    }
}
