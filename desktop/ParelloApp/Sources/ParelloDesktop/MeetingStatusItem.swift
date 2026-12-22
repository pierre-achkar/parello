import AppKit
import ParelloDesktopCore

/// The menu bar recording indicator: a red dot and the elapsed time while a meeting records,
/// an orange dot and "Paused" while nothing is saved.
/// It exists only while recording and is static, so reduced motion needs no special case.
@MainActor
final class MeetingStatusItem {
    private var item: NSStatusItem?
    private var timer: Timer?
    private var startedAt = Date()
    private var paused = false
    private let onOpen: () -> Void

    init(onOpen: @escaping () -> Void) { self.onOpen = onOpen }

    func update(meeting: MeetingBarState, enabled: Bool, paused: Bool) {
        guard RecordingIndicator.showsStatusItem(meeting: meeting, enabled: enabled),
              case .recording(let start) = meeting else { return remove() }
        startedAt = start
        self.paused = paused
        if item == nil {
            let created = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            created.button?.target = self
            created.button?.action = #selector(open)
            item = created
            timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refresh() }
            }
        }
        refresh()
    }

    private func refresh() {
        guard let button = item?.button else { return }
        let elapsed = FlowBarPresentation.recordingLabel(since: startedAt, now: Date(), paused: paused)
        let text = NSMutableAttributedString(string: "● ", attributes: [.foregroundColor: paused ? NSColor.systemOrange : .systemRed])
        text.append(NSAttributedString(string: elapsed, attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .medium),
        ]))
        button.attributedTitle = text
        button.setAccessibilityLabel(paused ? RecordingIndicator.openLabel(elapsed: elapsed, paused: true)
                                    : RecordingIndicator.accessibilityLabel(elapsed: elapsed))
        button.setAccessibilityHelp("Opens the live meeting.")
    }

    private func remove() {
        timer?.invalidate()
        timer = nil
        if let item { NSStatusBar.system.removeStatusItem(item) }
        item = nil
    }

    @objc private func open() { onOpen() }
}
