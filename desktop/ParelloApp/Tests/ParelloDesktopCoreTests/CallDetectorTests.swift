import XCTest
@testable import ParelloDesktopCore

final class CallDetectorTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000)
    private let zoom = "us.zoom.xos"

    private func step(_ s: inout MeetingSuggestion, _ ids: Set<String>, recording: Bool = false, dictating: Bool = false,
                      enabled: Bool = true, at seconds: TimeInterval = 0) -> MeetingSuggestion.Action? {
        s.update(inputBundleIDs: ids, isRecording: recording, isDictating: dictating, enabled: enabled,
                 now: t0.addingTimeInterval(seconds))
    }

    func testMapsAllowListedAppsAndHelpers() {
        XCTAssertEqual(CallApps.app(forBundleID: "us.zoom.xos"), "us.zoom.xos")
        XCTAssertEqual(CallApps.app(forBundleID: "com.microsoft.teams2"), "com.microsoft.teams2")
        XCTAssertEqual(CallApps.app(forBundleID: "com.microsoft.teams"), "com.microsoft.teams")
        XCTAssertEqual(CallApps.app(forBundleID: "com.google.Chrome.helper.Renderer"), "com.google.Chrome")
        XCTAssertEqual(CallApps.app(forBundleID: "com.apple.WebKit.GPU"), "com.apple.Safari")
        XCTAssertEqual(CallApps.app(forBundleID: "com.apple.WebKit.WebContent"), "com.apple.Safari")
        XCTAssertEqual(CallApps.app(forBundleID: "org.mozilla.firefox"), "org.mozilla.firefox")
        XCTAssertEqual(CallApps.app(forBundleID: "com.hnc.Discord.helper"), "com.hnc.Discord")
    }

    func testIgnoresOtherApps() {
        for id in ["com.apple.voicememos", "app.parello.desktop", "com.google.ChromeX", "com.apple.WebKitty", "us.zoom.xosx"] {
            XCTAssertNil(CallApps.app(forBundleID: id), id)
        }
        var s = MeetingSuggestion()
        XCTAssertNil(step(&s, ["com.apple.voicememos"]))
    }

    func testSaysWhetherAnyoneOnACallUsesTheMicrophone() {
        XCTAssertTrue(CallApps.isCall(["com.apple.voicememos", "com.google.Chrome.helper"]))
        XCTAssertFalse(CallApps.isCall(["com.apple.voicememos"]))
        XCTAssertFalse(CallApps.isCall([]))
    }

    func testSuggestsOnceThenHidesAfterFifteenSeconds() {
        var s = MeetingSuggestion()
        XCTAssertEqual(step(&s, [zoom]), .suggest(app: zoom))
        XCTAssertNil(step(&s, [zoom], at: 2))
        XCTAssertNil(step(&s, [zoom], at: 14.9))
        XCTAssertEqual(step(&s, [zoom], at: 15), .hide)
        XCTAssertNil(step(&s, [zoom], at: 30), "one prompt per mic session")
    }

    func testPromptsAgainOnlyAfterTheAppStopsUsingTheMic() {
        var s = MeetingSuggestion()
        _ = step(&s, [zoom])
        XCTAssertEqual(step(&s, [zoom], at: 20), .hide)
        XCTAssertNil(step(&s, [], at: 22))
        XCTAssertEqual(step(&s, [zoom], at: 24), .suggest(app: zoom))
    }

    func testDismissKeepsTheAppQuietUntilItStops() {
        var s = MeetingSuggestion()
        _ = step(&s, [zoom])
        XCTAssertEqual(s.dismiss(), .hide)
        XCTAssertNil(s.dismiss())
        XCTAssertNil(step(&s, [zoom], at: 2))
        XCTAssertNil(step(&s, [], at: 4))
        XCTAssertEqual(step(&s, [zoom], at: 6), .suggest(app: zoom))
    }

    func testHidesWhenTheAppStopsUsingTheMic() {
        var s = MeetingSuggestion()
        _ = step(&s, [zoom])
        XCTAssertEqual(step(&s, [], at: 3), .hide)
        XCTAssertNil(s.shownApp)
    }

    func testNeverWhileRecordingOrDictating() {
        var s = MeetingSuggestion()
        XCTAssertNil(step(&s, [zoom], recording: true))
        XCTAssertNil(step(&s, [zoom], at: 2), "a call that began during a recording is not offered afterwards")
        var d = MeetingSuggestion()
        XCTAssertNil(step(&d, [zoom], dictating: true))
        XCTAssertEqual(step(&d, [zoom], at: 2), .suggest(app: zoom), "dictation only postpones the prompt")
    }

    func testHidesWhenRecordingOrDictationStartsOrSwitchIsTurnedOff() {
        for change in 0..<3 {
            var s = MeetingSuggestion()
            _ = step(&s, [zoom])
            let action = step(&s, [zoom], recording: change == 0, dictating: change == 1, enabled: change != 2, at: 3)
            XCTAssertEqual(action, .hide)
        }
    }

    func testDisabledNeverSuggests() {
        var s = MeetingSuggestion()
        XCTAssertNil(step(&s, [zoom], enabled: false))
        XCTAssertEqual(step(&s, [zoom], enabled: true, at: 2), .suggest(app: zoom))
    }

    func testBrowserHelpersCountAsTheBrowser() {
        var s = MeetingSuggestion()
        XCTAssertEqual(step(&s, ["com.apple.WebKit.GPU"]), .suggest(app: "com.apple.Safari"))
        var c = MeetingSuggestion()
        XCTAssertEqual(step(&c, ["com.google.Chrome.helper"]), .suggest(app: "com.google.Chrome"))
        XCTAssertNil(step(&c, ["com.google.Chrome.helper.Renderer", "com.google.Chrome"], at: 2))
    }
}
