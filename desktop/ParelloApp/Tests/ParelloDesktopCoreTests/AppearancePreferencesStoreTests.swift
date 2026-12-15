import XCTest
@testable import ParelloDesktopCore

final class AppearancePreferencesStoreTests: XCTestCase {
    func test_appearance_defaults_to_system_and_persists_a_selected_mode() throws {
        let defaults = try makeIsolatedDefaults()

        let store = AppearancePreferencesStore(defaults: defaults)
        XCTAssertEqual(store.mode, .system)

        store.save(.dark)
        XCTAssertEqual(AppearancePreferencesStore(defaults: defaults).mode, .dark)
    }

    func test_unknown_saved_appearance_falls_back_to_system() throws {
        let defaults = try makeIsolatedDefaults()
        defaults.set("sepia", forKey: "appearance.mode")

        XCTAssertEqual(AppearancePreferencesStore(defaults: defaults).mode, .system)
    }
}
