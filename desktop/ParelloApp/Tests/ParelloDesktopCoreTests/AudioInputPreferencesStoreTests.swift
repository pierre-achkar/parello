import XCTest
@testable import ParelloDesktopCore

final class AudioInputPreferencesStoreTests: XCTestCase {
    func test_selected_device_persists_only_while_it_is_available() throws {
        let defaults = try makeIsolatedDefaults()
        let store = AudioInputPreferencesStore(defaults: defaults)
        let builtIn = AudioInputDevice(id: "built-in-id", name: "Built-in Microphone")
        let external = AudioInputDevice(id: "external-id", name: "USB Microphone")

        XCTAssertNil(store.selectedDeviceID(availableDevices: [builtIn, external]))
        store.save("external-id")
        XCTAssertEqual(store.selectedDeviceID(availableDevices: [builtIn, external]), "external-id")
        XCTAssertNil(store.selectedDeviceID(availableDevices: [builtIn]))
        XCTAssertEqual(store.selectedDeviceID(availableDevices: [builtIn, external]), "external-id")

        store.save(nil)
        XCTAssertNil(store.selectedDeviceID(availableDevices: [builtIn, external]))
    }
}
