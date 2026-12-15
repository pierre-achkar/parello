import XCTest

extension XCTestCase {
    /// A throwaway defaults suite. A named suite always leaves a plist in
    /// `~/Library/Preferences` (cfprefsd rewrites it after removal), so the suite
    /// name is a path inside a temp directory that teardown deletes.
    func makeIsolatedDefaults() throws -> UserDefaults {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("parello-defaults-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let suite = directory.appendingPathComponent("test").path
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: directory)
        }
        return defaults
    }
}
