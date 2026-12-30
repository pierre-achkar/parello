import SwiftUI
import ParelloDesktopCore

struct FlowBarActions {
    var hover: (Bool) -> Void
    var moveToEdge: (FlowBarEdge) -> Void
    var dictate: () -> Void
    var finish: () -> Void
    var cancel: () -> Void
    var copy: () -> Void
    var paste: () -> Void
    var openWorkspace: () -> Void
    var hide: () -> Void
    var recordMeeting: () -> Void
    var recordSuggestion: () -> Void
    var dismissSuggestion: () -> Void
    var stopMeeting: () -> Void
    var keepMeeting: () -> Void
    var openLiveMeeting: () -> Void
    var recover: (FlowBarRecovery) -> Void
    var accessibilitySettings: () -> Void
    var rewriteSelection: () -> Void
    var cancelRewrite: () -> Void
    var copyRewrite: () -> Void
    var replaceRewrite: () -> Void
    var toggleExpanded: () -> Void
    var hasLastText: Bool
}

struct FlowBarView: View {
    let scene: FlowBarScene
    let edge: FlowBarEdge
    let rewriteState: SelectedRewriteState
    let audioLevel: Float
    var recordingCaption: String?
    var recordingQuiet: MeetingQuietWarning?
    var recordingPaused = false
    let actions: FlowBarActions

    /// The tip of the button under the pointer.
    @State var hoveredTip: String?

    private var isRewriteActive: Bool { rewriteState != .idle }
    private var vertical: Bool { edge.isVertical }

    private var alignment: Alignment {
        switch edge {
        case .bottom: .bottom
        case .top: .top
        case .left: .leading
        case .right: .trailing
        }
    }

    var body: some View {
        Group {
            if scene == .hidden && !isRewriteActive {
                EmptyView()
            } else if isRewriteActive {
                selectedRewriteContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .modifier(FlowBarCard(radius: 14))
            } else {
                bar
                    .padding(edgePadding)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
        .contentShape(Rectangle())
        .onHover(perform: actions.hover)
        .contextMenu {
            Button("Open Parello", systemImage: "arrow.up.right", action: actions.openWorkspace)
            Button("Rewrite selection", systemImage: "wand.and.stars", action: actions.rewriteSelection)
            if actions.hasLastText {
                Button("Copy last dictation", systemImage: "doc.on.doc", action: actions.copy)
                Button("Paste last dictation here", systemImage: "arrow.uturn.down", action: actions.paste)
            }
            Button("Hide Flow Bar", systemImage: "eye.slash", action: actions.hide)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Parello Flow Bar")
        .accessibilityAction(named: Text("Show controls"), actions.toggleExpanded)
        .accessibilityAction(named: Text("Move to bottom edge")) { actions.moveToEdge(.bottom) }
        .accessibilityAction(named: Text("Move to top edge")) { actions.moveToEdge(.top) }
        .accessibilityAction(named: Text("Move to left edge")) { actions.moveToEdge(.left) }
        .accessibilityAction(named: Text("Move to right edge")) { actions.moveToEdge(.right) }
        // No animation between scenes: the panel changes size at once, so animated content would slide across it.
    }

    /// Keeps the bar the same gap from the screen edge as the panel frame calculator expects.
    private var edgePadding: EdgeInsets {
        // The resting line has its own padding, so there is more to point at.
        let gap: CGFloat = scene == .resting ? 2 : 8
        // Room for the shadow beside a message that fills the panel.
        let side: CGFloat = scene == .resting ? 0 : 10
        return switch edge {
        case .bottom: EdgeInsets(top: 0, leading: side, bottom: gap, trailing: side)
        case .top: EdgeInsets(top: gap, leading: side, bottom: 0, trailing: side)
        case .left: EdgeInsets(top: 0, leading: gap, bottom: 0, trailing: side)
        case .right: EdgeInsets(top: 0, leading: side, bottom: 0, trailing: gap)
        }
    }

    // MARK: Bar

    @ViewBuilder
    private var bar: some View {
        switch scene {
        case .hidden:
            EmptyView()
        case .resting:
            Capsule()
                .fill(FlowBarPalette.accent.opacity(0.75))
                .frame(width: vertical ? 8 : 40, height: vertical ? 40 : 8)
                .padding(6)
                .contentShape(Rectangle())
                .accessibilityElement()
                .accessibilityLabel("Flow Bar")
                .accessibilityHint("Show dictation and meeting controls.")
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { actions.toggleExpanded() }
        default:
            tipAndPill
        }
    }

    private var tipText: String? {
        switch scene {
        case .controls: return hoveredTip
        case .recording: return recordingCaption
        case .suggestion: return vertical ? RecordingIndicator.suggestionLabel : nil
        case .error(let message, _): return vertical ? message : nil
        case .inserted(let label, let warning?, _): return vertical ? "\(label). \(warning)" : nil
        default: return nil
        }
    }

    private var tipAndPill: some View {
        let layout = vertical ? AnyLayout(HStackLayout(spacing: 6)) : AnyLayout(VStackLayout(spacing: 6))
        let tipFirst = edge == .bottom || edge == .right
        return layout {
            if tipFirst { tip }
            pill
            if !tipFirst { tip }
        }
    }

    @ViewBuilder
    private var tip: some View {
        if case .recording = scene, let recordingQuiet {
            quietTip(recordingQuiet)
        } else if let tipText {
            HStack(spacing: 6) {
                if case .recording = scene {
                    Image(systemName: tipText == RecordingIndicator.microphoneOnlyLabel ? "mic" : "person.2")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(FlowBarPalette.accent)
                        .accessibilityHidden(true)
                }
                // As wide as its text; a long problem message wraps at the panel's width.
                Text(tipText)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(FlowBarPalette.text)
                    .lineLimit(FlowBarLayout.messageLines)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(tipText == RecordingIndicator.reminderLabel ? RecordingIndicator.reminderText : tipText)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(FlowBarCard(radius: 8))
        }
    }

    /// The no-speech warning: the countdown and "Keep" on one line.
    /// The countdown ticks from a deadline; VoiceOver hears the caption once (announced by the panel), not every second.
    private func quietTip(_ quiet: MeetingQuietWarning) -> some View {
        HStack(spacing: 10) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text("No speech. \(quiet.detail(now: context.date))")
                    .font(.system(size: 12, weight: .medium).monospacedDigit())
                    .foregroundStyle(FlowBarPalette.text)
                    .lineLimit(1)
                    .fixedSize()
                    .accessibilityLabel(quiet.stopsAt == nil ? "No speech for 2 minutes. Is the meeting over?" : "No speech for 2 minutes. Recording is about to stop.")
            }
            textButton("Keep", label: MeetingQuietWarning.keepLabel, prominent: true, action: actions.keepMeeting)
                .accessibilityHint("Continues the recording and clears the warning.")
        }
        .padding(.leading, 11)
        .padding(.trailing, 5)
        .frame(height: 34)
        .modifier(FlowBarCard(radius: 10))
    }

    private var pill: some View {
        let layout = vertical ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 8))
        return layout { pillContent }
            .foregroundStyle(FlowBarPalette.text)
            .padding(5)
            // A dot, an icon or a waveform at the start needs more room than a button does.
            .padding(vertical ? .top : .leading, startsWithButton ? 0 : 6)
            .padding(vertical ? .bottom : .trailing, endsWithButton ? 0 : 6)
            .frame(minWidth: vertical ? 48 : nil, minHeight: vertical ? nil : 34)
            .modifier(FlowBarCard(radius: 10))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var startsWithButton: Bool {
        switch scene {
        case .controls, .listening: true
        case .suggestion: vertical
        default: false
        }
    }

    private var endsWithButton: Bool {
        switch scene {
        case .listening(_, let canFinish): canFinish
        case .working(_, let canCancel): canCancel
        case .inserted(_, _, let offersCopyPaste): offersCopyPaste
        default: true
        }
    }

    @ViewBuilder
    private var pillContent: some View {
        switch scene {
        case .hidden, .resting:
            EmptyView()
        case .controls(let tip):
            optionButton(label: "Start dictation", tip: tip, action: actions.dictate) {
                Image(systemName: "mic").font(.system(size: 12, weight: .semibold))
            }
            optionButton(label: "Record a meeting", tip: "Record a meeting", action: actions.recordMeeting) {
                Circle().fill(FlowBarPalette.record).frame(width: 9, height: 9)
            }
            optionButton(label: "Open Parello", tip: "Open Parello", action: actions.openWorkspace) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 17, height: 17)
            }
        case .listening(let label, let canFinish):
            smallButton(symbol: "xmark", label: "Cancel dictation", action: actions.cancel)
            WaveformBars(level: audioLevel, mode: canFinish ? .live : .slow)
            // The waveform says it is listening; only the wait before it needs words.
            if !vertical, !canFinish { statusText(label) }
            if canFinish {
                smallButton(symbol: "checkmark", label: "Finish dictation", prominent: true, action: actions.finish)
            }
        case .working(let label, let canCancel):
            WaveformBars(level: audioLevel, mode: .slow)
            if !vertical { statusText(label) }
            if canCancel {
                smallButton(symbol: "xmark", label: "Cancel dictation", action: actions.cancel)
            }
        case .inserted(let label, let warning, let offersCopyPaste):
            Image(systemName: warning == nil ? "checkmark" : "exclamationmark.triangle.fill")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(warning == nil ? FlowBarPalette.success : FlowBarPalette.warning)
                .frame(minWidth: 14, minHeight: 14)
                .accessibilityHidden(true)
            if !vertical {
                if let warning {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(label).font(.system(size: 12, weight: .medium)).lineLimit(1)
                        Text(warning).font(.caption).foregroundStyle(FlowBarPalette.secondaryText).lineLimit(2)
                    }
                } else {
                    statusText(label)
                }
            }
            if offersCopyPaste {
                smallButton(symbol: "doc.on.doc", label: "Copy last dictation", action: actions.copy)
                smallButton(symbol: "arrow.uturn.down", label: "Paste last dictation here", action: actions.paste)
            }
        case .recording(let startedAt):
            Circle().fill(recordingQuiet == nil && !recordingPaused ? FlowBarPalette.record : FlowBarPalette.warning)
                .frame(width: 8, height: 8).accessibilityHidden(true)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let elapsed = FlowBarPresentation.recordingLabel(since: startedAt, now: context.date, paused: recordingPaused)
                Button(action: actions.openLiveMeeting) {
                    Text(elapsed)
                        .font(.system(size: 12, weight: .medium).monospacedDigit())
                        // One fixed width, so "Paused" and the clock swap without wrapping or moving the bar.
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(width: vertical ? 40 : 44, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(RecordingIndicator.openLabel(elapsed: elapsed, paused: recordingPaused))
                .help("Open the live transcript")
            }
            smallButton(label: "Stop recording", action: actions.stopMeeting) {
                RoundedRectangle(cornerRadius: 2).fill(FlowBarPalette.record).frame(width: 9, height: 9)
            }
        case .suggestion:
            if vertical {
                smallButton(label: "Record this meeting", action: actions.recordSuggestion) {
                    Circle().fill(FlowBarPalette.record).frame(width: 9, height: 9)
                }
            } else {
                Circle().fill(FlowBarPalette.record).frame(width: 8, height: 8).accessibilityHidden(true)
                statusText(RecordingIndicator.suggestionLabel)
                textButton("Record", label: "Record this meeting", prominent: true, action: actions.recordSuggestion)
            }
            smallButton(symbol: "xmark", label: "Dismiss meeting suggestion", action: actions.dismissSuggestion)
        case .error(let message, let recovery):
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(FlowBarPalette.error)
                .accessibilityHidden(true)
            if !vertical {
                Text(message)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(FlowBarLayout.messageLines)
                    .fixedSize(horizontal: false, vertical: true)
            }
            recoveryButton(recovery)
        }
    }

    private func statusText(_ text: String) -> some View {
        Text(text).font(.system(size: 12, weight: .medium)).lineLimit(1)
    }

    @ViewBuilder
    private func recoveryButton(_ recovery: FlowBarRecovery) -> some View {
        let action = { actions.recover(recovery) }
        if vertical {
            smallButton(symbol: Self.symbol(for: recovery), label: recovery.title, action: action)
        } else {
            textButton(recovery.label, label: recovery.title, action: action)
        }
    }

    private func textButton(_ title: String, label: String, prominent: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(prominent ? FlowBarPalette.onAccent : FlowBarPalette.text)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(prominent ? FlowBarPalette.accent : FlowBarPalette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }

    private static func symbol(for recovery: FlowBarRecovery) -> String {
        switch recovery {
        case .openMicrophoneSettings, .openAccessibilitySettings: "gearshape"
        case .copyText: "doc.on.doc"
        case .retryDictation, .retryMeeting: "arrow.clockwise"
        case .openParello: "arrow.up.right"
        }
    }

    // MARK: Buttons

    /// One of the three buttons of the open bar. Its tip shows only while the pointer is on it.
    private func optionButton<Label: View>(
        label: String, tip: String, action: @escaping () -> Void, @ViewBuilder content: () -> Label
    ) -> some View {
        smallButton(label: label, action: action, content: content)
            .help("") // the tip replaces the system one
            // Reaches halfway to the next button, so the tip does not blink between them.
            .padding(4)
            .contentShape(Rectangle())
            .onHover { inside in
                if inside { hoveredTip = tip } else if hoveredTip == tip { hoveredTip = nil }
            }
            .onDisappear { hoveredTip = nil }
            .padding(-4)
    }

    private func smallButton<Label: View>(
        label: String, prominent: Bool = false, action: @escaping () -> Void, @ViewBuilder content: () -> Label
    ) -> some View {
        Button(action: action) {
            content()
                .frame(width: 24, height: 24)
                .background(prominent ? FlowBarPalette.accent : FlowBarPalette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .foregroundStyle(prominent ? FlowBarPalette.onAccent : FlowBarPalette.text)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }

    private func smallButton(symbol: String, label: String, prominent: Bool = false, action: @escaping () -> Void) -> some View {
        smallButton(label: label, prominent: prominent, action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .bold))
        }
    }


    @ViewBuilder
    private var selectedRewriteContent: some View {
        switch rewriteState {
        case .idle:
            EmptyView()
        case .reading, .generating:
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    ProgressView()
                        .controlSize(.small)
                        .tint(FlowBarPalette.text)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Rewriting locally…")
                            .font(.headline)
                            .foregroundStyle(FlowBarPalette.text)
                        Text("Your selection stays on this Mac.")
                            .font(.callout)
                            .foregroundStyle(FlowBarPalette.secondaryText)
                    }
                    Spacer(minLength: 8)
                    rewriteActionButton("Cancel", symbol: "xmark", action: actions.cancelRewrite)
                }
            }
            .padding(18)
        case .review(let review):
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Review rewrite")
                            .font(.headline)
                            .foregroundStyle(FlowBarPalette.text)
                            .accessibilityAddTraits(.isHeader)
                        Text("\(review.transformName) · \(review.model)")
                            .font(.caption)
                            .foregroundStyle(FlowBarPalette.secondaryText)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 4)
                }

                HStack(alignment: .top, spacing: 12) {
                    rewriteTextCard("Original", text: review.original)
                    rewriteTextCard("Rewrite", text: review.candidate)
                }

                HStack(spacing: 9) {
                    Text("Previewed in \(Double(review.elapsedMS) / 1000, format: .number.precision(.fractionLength(1))) s")
                        .font(.caption)
                        .foregroundStyle(FlowBarPalette.secondaryText)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    rewriteActionButton("Cancel", symbol: "xmark", action: actions.cancelRewrite)
                    rewriteActionButton("Copy rewrite", symbol: "doc.on.doc", action: actions.copyRewrite)
                    rewriteActionButton(
                        "Replace",
                        symbol: "arrow.uturn.backward",
                        primary: true,
                        disabled: !review.canReplace,
                        hint: review.canReplace
                            ? "Replace the selected text in the original app."
                            : "The original selection changed. Copy the rewrite instead.",
                        action: actions.replaceRewrite
                    )
                }
            }
            .padding(18)
        case .replacing:
            HStack(spacing: 12) {
                ProgressView()
                    .controlSize(.small)
                    .tint(FlowBarPalette.text)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Replacing selected text…")
                        .font(.headline)
                        .foregroundStyle(FlowBarPalette.text)
                    Text("Parello is returning the rewrite to the original app.")
                        .font(.callout)
                        .foregroundStyle(FlowBarPalette.secondaryText)
                }
            }
            .padding(18)
        case .error(let message, let accessibilityPermissionNeeded):
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(FlowBarPalette.error)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Rewrite unavailable")
                            .font(.headline)
                            .foregroundStyle(FlowBarPalette.text)
                            .accessibilityAddTraits(.isHeader)
                        Text(message)
                            .font(.callout)
                            .foregroundStyle(FlowBarPalette.secondaryText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 4)
                }
                HStack(spacing: 9) {
                    Spacer(minLength: 4)
                    if accessibilityPermissionNeeded {
                        rewriteActionButton(
                            "Open Accessibility Settings",
                            symbol: "hand.raised",
                            action: actions.accessibilitySettings
                        )
                    }
                    rewriteActionButton("Close", symbol: "xmark", action: actions.cancelRewrite)
                }
            }
            .padding(18)
        }
    }

    private func rewriteTextCard(_ title: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(FlowBarPalette.secondaryText)
            ScrollView(.vertical) {
                Text(text)
                    .font(.body)
                    .foregroundStyle(FlowBarPalette.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(12)
            }
            .frame(height: 176)
            .background(FlowBarPalette.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(FlowBarPalette.border, lineWidth: 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    private func rewriteActionButton(
        _ title: String,
        symbol: String,
        primary: Bool = false,
        disabled: Bool = false,
        hint: String? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .font(.callout.weight(.semibold))
                .lineLimit(1)
                .frame(minHeight: 34)
                .padding(.horizontal, 11)
                .background(
                    primary ? FlowBarPalette.accent : FlowBarPalette.surface,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .foregroundStyle(primary ? FlowBarPalette.onAccent : FlowBarPalette.text)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.48 : 1)
        .accessibilityHint(hint ?? title)
        .help(hint ?? title)
    }

}

private struct WaveformBars: View {
    enum Mode { case live, slow }
    let level: Float
    let mode: Mode
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.1, paused: reduceMotion || mode == .live)) { context in
            let time = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 2) {
                ForEach(0..<7, id: \.self) { index in
                    Capsule()
                        .fill(FlowBarPalette.accent)
                        .frame(width: 2.5, height: height(for: index, time: time))
                        .animation(mode == .live && !reduceMotion ? .easeOut(duration: 0.12) : nil, value: level)
                }
            }
        }
        .frame(width: 30, height: 18)
        .accessibilityHidden(true)
    }

    private func height(for index: Int, time: TimeInterval) -> CGFloat {
        let stagger = 0.38 + abs(sin(Double(index) * 0.72)) * 0.62
        let scale: Double
        switch mode {
        case .live: scale = reduceMotion ? 0.58 : min(1, max(0.18, Double(level) * 1.8))
        case .slow: scale = reduceMotion ? 0.58 : 0.5 + 0.25 * sin(time * 1.6 + Double(index) * 0.7)
        }
        return max(3, 18 * scale * stagger)
    }
}

/// The card behind the bar and its messages.
private struct FlowBarCard: ViewModifier {
    let radius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            // The shadow belongs to the card alone; on the whole view every button would cast one too.
            .background(shape.fill(FlowBarPalette.card).shadow(color: FlowBarPalette.shadow, radius: 7, x: 0, y: 4))
            .overlay(shape.strokeBorder(FlowBarPalette.border, lineWidth: 1))
    }
}

/// The workspace's colours (frontend/src/styles), light and dark with the app's appearance.
enum FlowBarPalette {
    static let card = dynamic(0xFFFFFF, 0x1D2B30)
    static let text = dynamic(0x0F2429, 0xE8F0F1)
    static let secondaryText = dynamic(0x4B5E63, 0xA3B3B7)
    static let surface = dynamic(0xE8EFF1, 0x2C3D43)
    static let border = dynamic(0xCFDBDE, 0x34474C)
    static let accent = dynamic(0x0F7C80, 0x5CC4C4)
    static let onAccent = dynamic(0xFFFFFF, 0x082322)
    static let record = dynamic(0xE5243B, 0xFF5A4F)
    static let error = dynamic(0xD0102A, 0xFF9AA2)
    static let warning = dynamic(0xB26A00, 0xFFB84D)
    static let success = dynamic(0x28724D, 0x6FDC9A)
    static let shadow = Color(red: 10 / 255, green: 40 / 255, blue: 45 / 255).opacity(0.18)
    /// The snap targets are drawn over the whole screen, not on a card.
    static let parrot = Color(red: 0x2B / 255, green: 0xBF / 255, blue: 0xB8 / 255)

    private static func dynamic(_ light: Int, _ dark: Int) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        })
    }
}

/// Dashed drop targets shown on the screen being dragged over; the nearest one is highlighted.
struct FlowBarSnapTargetsView: View {
    let targets: [FlowBarEdge: CGRect]
    let screenHeight: CGFloat
    let highlighted: FlowBarEdge

    var body: some View {
        ZStack(alignment: .topLeading) {
            ForEach(FlowBarEdge.allCases, id: \.self) { edge in
                if let rect = targets[edge] {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(
                            edge == highlighted ? FlowBarPalette.parrot : Color.white.opacity(0.55),
                            style: StrokeStyle(lineWidth: 2, dash: [5, 4])
                        )
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(edge == highlighted ? FlowBarPalette.parrot.opacity(0.22) : Color.black.opacity(0.12))
                        )
                        .frame(width: rect.width, height: rect.height)
                        .offset(x: rect.minX, y: screenHeight - rect.maxY)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityHidden(true)
    }
}
