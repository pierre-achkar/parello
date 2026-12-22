import Foundation

/// Quitting: the page first sends what is still waiting (a delete inside its undo time), then the
/// backend stops. A page that does not answer within `limit` does not keep the app open.
public enum QuitSequence {
    @MainActor
    public static func run(
        limit: Duration = .seconds(2),
        flush: @escaping @MainActor () async -> Void,
        stop: @MainActor () async -> Void
    ) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var waiting: CheckedContinuation<Void, Never>? = continuation
            let goOn = { @MainActor in
                waiting?.resume()
                waiting = nil
            }
            Task { @MainActor in await flush(); goOn() }
            Task { @MainActor in try? await Task.sleep(for: limit); goOn() }
        }
        await stop()
    }
}
