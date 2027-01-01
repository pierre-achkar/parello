import AppKit
import SwiftUI
import ParelloDesktopCore

@MainActor
final class FlowBarPanel {
    private let panel: FlowBarWindow
    private let controller: DictationController
    private let positions: FlowBarPositionStore
    private var state: FlowBarState = .hidden
    private var meetingState: MeetingBarState = .idle
    private var rewriteState: SelectedRewriteState = .idle
    private var audioLevel: Float = 0
    private var announcedCaption: String?
    private var announcedSuggestion = false
    private var announcedQuiet = false
    private var isHovered = false
    private var hoverTask: Task<Void, Never>?
    private var isAccessibilityExpanded = false
    private var isDragging = false
    private var isShownByTour = false
    private var dragScreen: NSScreen?
    private var placement = FlowBarPlacement()
    private var currentScreen: NSScreen?
    private var hasPositioned = false
    private var overlay: FlowBarSnapOverlay?
    private var screenObserver: NSObjectProtocol?
    private let hostingView: NSHostingView<FlowBarView>

    init(controller: DictationController) {
        self.controller = controller
        positions = controller.flowBarPositions
        hostingView = NSHostingView(rootView: FlowBarView(
            scene: .hidden,
            edge: .bottom,
            rewriteState: .idle,
            audioLevel: 0,
            actions: FlowBarPanel.noActions(controller)
        ))
        // The panel's frame is owned by FlowBarGeometry. Left on, SwiftUI resizes the window to its
        // content after each state change, keeping the top-left fixed, so a bottom bar grew off-screen.
        hostingView.sizingOptions = []
        panel = FlowBarWindow(contentRect: NSRect(x: 0, y: 0, width: 56, height: 20))
        panel.contentView = hostingView
        panel.title = "Parello Flow Bar" // VoiceOver names the window; borderless, so never drawn
        panel.isExcludedFromWindowsMenu = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.canHide = false // Cmd+H must not take the recording indicator with it
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.animationBehavior = .none
        panel.delegate = panel
        panel.onDragBegan = { [weak self] in self?.dragBegan() }
        panel.onDragMoved = { [weak self] in self?.dragMoved() }
        panel.onDragEnded = { [weak self] in self?.dragEnded() }
        state = controller.state
        meetingState = controller.meetingState
        rewriteState = controller.selectedRewriteState
        controller.onFlowBarEdgeRequest = { [weak self] edge in self?.setEdge(edge) }
        controller.onFlowBarTour = { [weak self] active in self?.showForTour(active) }
        observeScreens()
        updateView()
        renderFrame(initial: true)
    }

    deinit {
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
    }

    func render(_ state: FlowBarState) {
        self.state = state
        refresh()
    }

    func renderMeeting(_ meetingState: MeetingBarState) {
        self.meetingState = meetingState
        if let caption = shownCaption, caption != announcedCaption {
            announcedCaption = caption
            let spoken = caption == RecordingIndicator.reminderLabel ? RecordingIndicator.reminderText : caption
            NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                                 userInfo: [.announcement: spoken,
                                            .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        } else if controller.meetingCaption == nil {
            announcedCaption = nil
        }
        if let quiet = controller.meetingQuiet, !announcedQuiet {
            announcedQuiet = true
            NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                                 userInfo: [.announcement: quiet.caption(),
                                            .priority: NSAccessibilityPriorityLevel.high.rawValue])
        } else if controller.meetingQuiet == nil {
            announcedQuiet = false
        }
        if controller.meetingSuggestionApp != nil, !announcedSuggestion {
            announcedSuggestion = true
            NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                                 userInfo: [.announcement: RecordingIndicator.suggestionText,
                                            .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        } else if controller.meetingSuggestionApp == nil {
            announcedSuggestion = false
        }
        refresh()
    }

    func renderSelectedRewrite(_ rewriteState: SelectedRewriteState) {
        self.rewriteState = rewriteState
        refresh()
    }

    func updateAudioLevel(_ level: Float) {
        audioLevel = level
        updateView()
    }

    private func refresh() {
        updateView()
        renderFrame(initial: false)
    }

    private var expanded: Bool { (isHovered || isAccessibilityExpanded) && !isDragging }

    private var scene: FlowBarScene {
        if isDragging { return .resting }
        // A running meeting keeps its bar even if the user hid the Flow Bar: it is the recording indicator.
        return FlowBarPresentation.scene(
            dictation: state,
            meeting: meetingState,
            expanded: expanded,
            dictationHint: controller.dictationHint,
            suggestion: controller.meetingSuggestionApp != nil,
            tour: isShownByTour,
            available: controller.dictationAvailable
        )
    }

    /// Where the buttons are, only while they are what the bar shows.
    private func showForTour(_ active: Bool) -> CGRect? {
        if isShownByTour != active {
            isShownByTour = active
            refresh()
        }
        guard active, rewriteState == .idle, !isDragging, case .controls = scene,
              let screen = currentScreen else { return nil }
        return FlowBarGeometry.controlsFrame(for: placement, in: screen.visibleFrame)
    }

    private var displayedEdge: FlowBarEdge { isDragging ? .bottom : placement.edge }

    private func updateView() {
        hostingView.rootView = FlowBarView(
            scene: scene,
            edge: displayedEdge,
            rewriteState: rewriteState,
            audioLevel: audioLevel,
            recordingCaption: shownCaption,
            recordingQuiet: showsQuiet ? controller.meetingQuiet : nil,
            recordingPaused: controller.meetingPaused,
            actions: actions()
        )
    }

    private var showsQuiet: Bool { controller.meetingQuiet != nil && !isDragging }

    private var shownCaption: String? { isDragging ? nil : controller.meetingCaption }

    private func renderFrame(initial: Bool, animate: Bool = false) {
        let scene = scene
        guard scene != .hidden || rewriteState != .idle else {
            panel.orderOut(nil)
            return
        }
        if isDragging { return }
        if initial || !hasPositioned || currentScreen == nil {
            let screen = screenForSavedPosition() ?? NSScreen.main ?? NSScreen.screens.first
            guard let screen else { return }
            currentScreen = screen
            placement = positions.placement(forScreen: Self.screenIdentifier(screen), visible: screen.visibleFrame)
                ?? FlowBarPlacement()
        }
        guard let screen = currentScreen else { return }
        let visible = screen.visibleFrame
        let size = panelSize(scene: scene, visible: visible.size)
        let frame = FlowBarGeometry.frame(for: placement, size: size, in: visible)
        panel.setFrame(frame, display: true, animate: animate && !Self.reduceMotion)
        hasPositioned = true
        panel.orderFrontRegardless()
    }

    private func panelSize(scene: FlowBarScene, visible: NSSize) -> NSSize {
        let proposed: NSSize
        switch rewriteState {
        case .idle: proposed = FlowBarLayout.windowSize(for: scene, edge: placement.edge, caption: shownCaption, quiet: showsQuiet)
        case .reading, .generating, .replacing: proposed = NSSize(width: 430, height: 94)
        case .review: proposed = NSSize(width: 600, height: 430)
        case .error: proposed = NSSize(width: 500, height: 170)
        }
        return NSSize(width: min(proposed.width, max(20, visible.width - 24)),
                      height: min(proposed.height, max(20, visible.height - 24)))
    }

    // MARK: Position

    private func setEdge(_ edge: FlowBarEdge) {
        guard let screen = currentScreen ?? screenForSavedPosition() ?? NSScreen.main else { return }
        currentScreen = screen
        placement = FlowBarPlacement(edge: edge)
        positions.save(placement, forScreen: Self.screenIdentifier(screen))
        hasPositioned = true
        refresh()
    }

    private func screenForSavedPosition() -> NSScreen? {
        let selected = positions.selectedScreenID
        return NSScreen.screens.first(where: { Self.screenIdentifier($0) == selected })
    }

    private func screenContaining(_ point: NSPoint) -> NSScreen? {
        NSScreen.screens.first(where: { $0.frame.contains(point) })
            ?? NSScreen.screens.min(by: { distance(from: point, to: $0.frame) < distance(from: point, to: $1.frame) })
    }

    private func distance(from point: NSPoint, to rect: NSRect) -> CGFloat {
        let x = max(max(rect.minX - point.x, 0), point.x - rect.maxX)
        let y = max(max(rect.minY - point.y, 0), point.y - rect.maxY)
        return hypot(x, y)
    }

    private func dragBegan() {
        guard !isDragging else { return }
        isDragging = true
        dragScreen = currentScreen
        overlay = FlowBarSnapOverlay()
        updateView()
        dragMoved()
    }

    private func dragMoved() {
        guard isDragging else { return }
        let mouse = NSEvent.mouseLocation
        guard let screen = screenContaining(mouse) else { return }
        dragScreen = screen
        let size = FlowBarLayout.windowSize(for: .resting, edge: .bottom)
        let frame = NSRect(x: mouse.x - size.width / 2, y: mouse.y - size.height / 2,
                           width: size.width, height: size.height)
        panel.setFrame(frame, display: true)
        overlay?.show(on: screen, highlighted: FlowBarGeometry.nearestEdge(to: mouse, in: screen.visibleFrame))
        panel.orderFrontRegardless() // keep the bar above the overlay
    }

    private func dragEnded() {
        guard isDragging else { return }
        let mouse = NSEvent.mouseLocation
        let screen = dragScreen ?? screenContaining(mouse) ?? currentScreen
        isDragging = false
        overlay?.close()
        overlay = nil
        if let screen {
            currentScreen = screen
            placement = FlowBarGeometry.placement(snapping: mouse, in: screen.visibleFrame)
            positions.save(placement, forScreen: Self.screenIdentifier(screen))
        }
        updateView()
        renderFrame(initial: false, animate: true)
    }

    private func observeScreens() {
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.renderFrame(initial: true) }
        }
    }

    static func screenIdentifier(_ screen: NSScreen) -> String {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.stringValue ?? "main"
    }

    private static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    // MARK: Actions

    /// Follows the pointer itself from the first contact on. The panel changes size as the bar opens, and the
    /// enter and leave events of a view that resizes under the pointer come late, twice or not at all.
    private func pointerEntered() {
        guard hoverTask == nil else { return }
        hoverTask = Task { [weak self] in
            var ticksOutside = 0
            while true {
                try? await Task.sleep(nanoseconds: 80_000_000)
                guard let self else { return }
                if isDragging { continue }
                if pointerIsOnBar {
                    ticksOutside = 0
                    setHovered(true) // after a moment, so a pointer that only passes by does not open it
                } else {
                    ticksOutside += 1
                    if !isHovered || ticksOutside >= 4 { break } // about 0.3 s to come back
                }
            }
            self?.hoverTask = nil
            self?.setHovered(false)
        }
    }

    private var pointerIsOnBar: Bool {
        let mouse = NSEvent.mouseLocation
        guard isHovered, let screen = currentScreen else { return panel.frame.contains(mouse) }
        return FlowBarGeometry.frame(for: placement, size: FlowBarLayout.hoverSize(edge: placement.edge), in: screen.visibleFrame)
            .insetBy(dx: -FlowBarGeometry.inset - 1, dy: -FlowBarGeometry.inset - 1) // up to the very edge of the screen
            .contains(mouse)
    }

    private func setHovered(_ hovering: Bool) {
        guard isHovered != hovering else { return }
        isHovered = hovering
        refresh()
    }

    private func toggleAccessibilityExpanded() {
        isAccessibilityExpanded.toggle()
        refresh()
    }

    private func recover(_ recovery: FlowBarRecovery) {
        switch recovery {
        case .openMicrophoneSettings: controller.requestMicrophoneOrOpenSettings()
        case .openAccessibilitySettings: controller.openAccessibilitySettings()
        case .copyText: controller.copyLast()
        case .retryDictation: controller.retryFromFlowBar()
        case .retryMeeting: controller.retryMeetingFromFlowBar()
        case .openParello:
            controller.dismissMeetingError()
            controller.openWorkspace()
        }
    }

    private func actions() -> FlowBarActions {
        FlowBarActions(
            hover: { [weak self] in if $0 { self?.pointerEntered() } },
            moveToEdge: { [weak self] in self?.setEdge($0) },
            dictate: { [controller] in controller.startFromFlowBar() },
            finish: { [controller] in controller.stopFromFlowBar() },
            cancel: { [controller] in controller.cancelFromFlowBar() },
            copy: { [controller] in controller.copyLast() },
            paste: { [controller] in controller.pasteLast() },
            openWorkspace: { [controller] in controller.openWorkspace() },
            hide: { [controller] in controller.hideFlowBar() },
            recordMeeting: { [controller] in controller.startMeetingFromFlowBar() },
            recordSuggestion: { [controller] in controller.acceptMeetingSuggestion() },
            dismissSuggestion: { [controller] in controller.dismissMeetingSuggestion() },
            stopMeeting: { [controller] in controller.stopMeetingFromFlowBar() },
            keepMeeting: { [controller] in controller.keepMeetingRecording() },
            openLiveMeeting: { [controller] in controller.openLiveMeeting() },
            recover: { [weak self] in self?.recover($0) },
            accessibilitySettings: { [controller] in controller.openAccessibilitySettings() },
            rewriteSelection: { [controller] in controller.beginSelectedRewrite() },
            cancelRewrite: { [controller] in controller.cancelSelectedRewrite() },
            copyRewrite: { [controller] in controller.copySelectedRewrite() },
            replaceRewrite: { [controller] in controller.replaceSelectedRewrite() },
            toggleExpanded: { [weak self] in self?.toggleAccessibilityExpanded() },
            hasLastText: controller.hasLastText
        )
    }

    private static func noActions(_ controller: DictationController) -> FlowBarActions {
        FlowBarActions(
            hover: { _ in }, moveToEdge: { _ in },
            dictate: {}, finish: {}, cancel: {}, copy: {}, paste: {}, openWorkspace: {}, hide: {},
            recordMeeting: {}, recordSuggestion: {}, dismissSuggestion: {}, stopMeeting: {}, keepMeeting: {}, openLiveMeeting: {}, recover: { _ in },
            accessibilitySettings: {}, rewriteSelection: {}, cancelRewrite: {}, copyRewrite: {}, replaceRewrite: {},
            toggleExpanded: {}, hasLastText: false
        )
    }
}

/// Full-screen, click-through panel that draws the four snap targets while the bar is dragged.
@MainActor
private final class FlowBarSnapOverlay {
    private let panel: NSPanel
    private let host = NSHostingView(rootView: FlowBarSnapTargetsView(targets: [:], screenHeight: 0, highlighted: .bottom))

    init() {
        panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = host
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.animationBehavior = .none
    }

    func show(on screen: NSScreen, highlighted: FlowBarEdge) {
        let screenFrame = screen.frame
        if panel.frame != screenFrame { panel.setFrame(screenFrame, display: true) }
        let visible = screen.visibleFrame
        let targets = FlowBarGeometry.snapTargets(in: visible).mapValues {
            $0.offsetBy(dx: -screenFrame.minX, dy: -screenFrame.minY)
        }
        host.rootView = FlowBarSnapTargetsView(targets: targets, screenHeight: screenFrame.height, highlighted: highlighted)
        panel.orderFrontRegardless()
    }

    func close() { panel.orderOut(nil) }
}

@MainActor
private final class FlowBarWindow: NSPanel, NSWindowDelegate {
    var onDragBegan: (() -> Void)?
    var onDragMoved: (() -> Void)?
    var onDragEnded: (() -> Void)?
    private var pressLocation: NSPoint?
    private var dragging = false

    init(contentRect: NSRect) {
        super.init(contentRect: contentRect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    }

    /// Dragging is decided here, before SwiftUI sees the events: a press that moves more than a few
    /// points is a drag wherever it started (buttons included) and never also clicks; a press that
    /// doesn't move reaches the button. SwiftUI gestures were cancelled when the bar collapsed mid-drag.
    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            pressLocation = NSEvent.mouseLocation
            dragging = false
        case .leftMouseDragged:
            if dragging { onDragMoved?(); return }
            if let start = pressLocation {
                let now = NSEvent.mouseLocation
                if hypot(now.x - start.x, now.y - start.y) > 4 {
                    dragging = true
                    onDragBegan?()
                    return
                }
            }
        case .leftMouseUp:
            pressLocation = nil
            if dragging {
                dragging = false
                onDragEnded?()
                return
            }
        default:
            break
        }
        super.sendEvent(event)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
