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
    var recordingReminder = false
    var recordingQuiet: MeetingQuietWarning?
    var recordingPaused = false
    let actions: FlowBarActions

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
                    .background(FlowBarPalette.ink, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .strokeBorder(FlowBarPalette.border, lineWidth: 1)
                    }
                    .shadow(color: .black.opacity(0.26), radius: 12, x: 0, y: 5)
            } else {
                bar
                    .padding(edgePadding)
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.96)))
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
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: scene)
    }

    /// Keeps the bar the same gap from the screen edge as the panel frame calculator expects.
    private var edgePadding: EdgeInsets {
        switch edge {
        case .bottom: EdgeInsets(top: 0, leading: 0, bottom: 6, trailing: 0)
        case .top: EdgeInsets(top: 6, leading: 0, bottom: 0, trailing: 0)
        case .left: EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 0)
        case .right: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 6)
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
                .fill(FlowBarPalette.ink)
                .frame(width: vertical ? 8 : 40, height: vertical ? 40 : 8)
                .overlay(Capsule().strokeBorder(FlowBarPalette.border, lineWidth: 1))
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
        case .controls(let tip): return tip
        case .recording: return recordingReminder ? RecordingIndicator.reminderText : nil
        case .suggestion: return vertical ? RecordingIndicator.suggestionText : nil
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
            Text(tipText)
                .font(.system(size: 13))
                .foregroundStyle(FlowBarPalette.text)
                .lineLimit(4)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13)
                .padding(.vertical, 6)
                .frame(maxWidth: 230)
                .background(FlowBarPalette.ink, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(FlowBarPalette.border, lineWidth: 1))
                .shadow(color: .black.opacity(0.28), radius: 9, x: 0, y: 5)
        }
    }

    /// The no-speech warning: icon, title over the countdown, and "Keep recording", on one row so nothing wraps.
    /// The countdown ticks from a deadline; VoiceOver hears the caption once (announced by the panel), not every second.
    private func quietTip(_ quiet: MeetingQuietWarning) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "waveform.slash")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(FlowBarPalette.warning)
                .frame(width: 22)
                .accessibilityHidden(true)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                VStack(alignment: .leading, spacing: 1) {
                    Text(MeetingQuietWarning.title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(FlowBarPalette.text)
                        .accessibilityLabel(quiet.stopsAt == nil ? "No speech for 2 minutes. Is the meeting over?" : "No speech for 2 minutes. Recording is about to stop.")
                    Text(quiet.detail(now: context.date))
                        .font(.system(size: 12, weight: .medium).monospacedDigit())
                        .foregroundStyle(quiet.stopsAt == nil ? FlowBarPalette.secondaryText : FlowBarPalette.warning)
                        .accessibilityHidden(true)
                }
                .lineLimit(1)
                .fixedSize()
            }
            Spacer(minLength: 4)
            Button(action: actions.keepMeeting) {
                Text(MeetingQuietWarning.keepLabel)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(FlowBarPalette.ink)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 12)
                    .frame(height: 28)
                    .background(FlowBarPalette.parrot, in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(MeetingQuietWarning.keepLabel)
            .accessibilityHint("Continues the recording and clears the warning.")
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .frame(width: 320)
        .background(FlowBarPalette.ink, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(FlowBarPalette.border, lineWidth: 1))
        .shadow(color: .black.opacity(0.28), radius: 9, x: 0, y: 5)
    }

    private var pill: some View {
        let layout = vertical ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
        return layout { pillContent }
            .foregroundStyle(FlowBarPalette.text)
            .padding(5)
            .frame(minHeight: vertical ? nil : 40, alignment: .center)
            .frame(minWidth: vertical ? 40 : nil)
            .background(FlowBarPalette.ink, in: Capsule())
            .overlay(Capsule().strokeBorder(FlowBarPalette.border, lineWidth: 1))
            .shadow(color: .black.opacity(0.28), radius: 9, x: 0, y: 5)
            .contentShape(Capsule())
    }

    @ViewBuilder
    private var pillContent: some View {
        switch scene {
        case .hidden, .resting:
            EmptyView()
        case .controls:
            roundButton(label: "Start dictation", action: actions.dictate) {
                Image(systemName: "mic.fill").font(.system(size: 13, weight: .semibold))
            }
            roundButton(label: "Record a meeting", action: actions.recordMeeting) {
                Circle().fill(FlowBarPalette.record).frame(width: 12, height: 12)
            }
            roundButton(label: "Open Parello", action: actions.openWorkspace) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 18, height: 18)
            }
        case .listening(let label, let canFinish):
            smallButton(symbol: "xmark", label: "Cancel dictation", action: actions.cancel)
            WaveformBars(level: audioLevel, mode: canFinish ? .live : .slow)
            if !vertical { statusText(label) }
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
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(warning == nil ? FlowBarPalette.success : FlowBarPalette.warning)
                .frame(width: 24, height: 24)
                .accessibilityHidden(true)
            if !vertical {
                if let warning {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(label).font(.system(size: 13, weight: .medium)).lineLimit(1)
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
                .frame(width: 10, height: 10).accessibilityHidden(true)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let elapsed = FlowBarPresentation.recordingLabel(since: startedAt, now: context.date, paused: recordingPaused)
                Button(action: actions.openLiveMeeting) {
                    Text(elapsed)
                        .font(.system(size: 13, weight: .medium).monospacedDigit())
                        // One fixed width, so "Paused" and the clock swap without wrapping or moving the bar.
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(width: vertical ? 44 : 50)
                        .padding(.horizontal, vertical ? 0 : 4)
                        .frame(minHeight: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(RecordingIndicator.openLabel(elapsed: elapsed, paused: recordingPaused))
                .help("Open the live transcript")
            }
            smallButton(label: "Stop recording", action: actions.stopMeeting) {
                RoundedRectangle(cornerRadius: 2).fill(FlowBarPalette.record).frame(width: 10, height: 10)
            }
        case .suggestion:
            Circle().fill(FlowBarPalette.record).frame(width: 10, height: 10).accessibilityHidden(true)
            if !vertical { statusText(RecordingIndicator.suggestionText) }
            if vertical {
                smallButton(label: "Record this meeting", prominent: true, action: actions.recordSuggestion) {
                    Circle().fill(FlowBarPalette.record).frame(width: 10, height: 10)
                }
                smallButton(symbol: "xmark", label: "Dismiss meeting suggestion", action: actions.dismissSuggestion)
            } else {
                suggestionButton("Record", label: "Record this meeting", action: actions.recordSuggestion)
                suggestionButton("Dismiss", label: "Dismiss meeting suggestion", action: actions.dismissSuggestion)
            }
        case .error(let message, let recovery):
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(FlowBarPalette.error)
                .accessibilityHidden(true)
            if !vertical {
                Text(message)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 270, alignment: .leading)
            }
            recoveryButton(recovery)
        }
    }

    private func statusText(_ text: String) -> some View {
        Text(text).font(.system(size: 13, weight: .medium)).lineLimit(1).padding(.horizontal, 2)
    }

    @ViewBuilder
    private func recoveryButton(_ recovery: FlowBarRecovery) -> some View {
        let action = { actions.recover(recovery) }
        if vertical {
            smallButton(symbol: Self.symbol(for: recovery), label: recovery.title, action: action)
        } else {
            Button(action: action) {
                Text(recovery.title)
                    .font(.system(size: 12, weight: .semibold))
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 28)
                    .background(FlowBarPalette.surface, in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(recovery.title)
            .help(recovery.title)
        }
    }

    private func suggestionButton(_ title: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(minHeight: 28)
                .background(FlowBarPalette.surface, in: Capsule())
                .contentShape(Capsule())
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

    private func roundButton<Label: View>(
        label: String, action: @escaping () -> Void, @ViewBuilder content: () -> Label
    ) -> some View {
        Button(action: action) {
            content()
                .frame(width: 38, height: 30)
                .background(FlowBarPalette.surface, in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }

    private func smallButton<Label: View>(
        label: String, prominent: Bool = false, action: @escaping () -> Void, @ViewBuilder content: () -> Label
    ) -> some View {
        Button(action: action) {
            content()
                .frame(width: 28, height: 28)
                .background(prominent ? Color.white : FlowBarPalette.surface, in: Circle())
                .foregroundStyle(prominent ? FlowBarPalette.ink : FlowBarPalette.text)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(label)
    }

    private func smallButton(symbol: String, label: String, prominent: Bool = false, action: @escaping () -> Void) -> some View {
        smallButton(label: label, prominent: prominent, action: action) {
            Image(systemName: symbol).font(.system(size: 12, weight: .bold))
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
                    primary ? FlowBarPalette.text : FlowBarPalette.surface,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .foregroundStyle(primary ? FlowBarPalette.ink : FlowBarPalette.text)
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
                        .fill(FlowBarPalette.text.opacity(index.isMultiple(of: 3) ? 1 : 0.78))
                        .frame(width: 2.5, height: height(for: index, time: time))
                        .animation(mode == .live && !reduceMotion ? .easeOut(duration: 0.12) : nil, value: level)
                }
            }
        }
        .frame(width: 28, height: 22)
        .accessibilityHidden(true)
    }

    private func height(for index: Int, time: TimeInterval) -> CGFloat {
        let stagger = 0.38 + abs(sin(Double(index) * 0.72)) * 0.62
        let scale: Double
        switch mode {
        case .live: scale = reduceMotion ? 0.58 : min(1, max(0.18, Double(level) * 1.8))
        case .slow: scale = reduceMotion ? 0.58 : 0.5 + 0.25 * sin(time * 1.6 + Double(index) * 0.7)
        }
        return max(3, 20 * scale * stagger)
    }
}

/// The Flow Bar is graphite with light text in both appearances.
enum FlowBarPalette {
    static let ink = Color(red: 0x11 / 255, green: 0x11 / 255, blue: 0x11 / 255)
    static let text = Color(red: 0xF5 / 255, green: 0xF5 / 255, blue: 0xF7 / 255)
    static let secondaryText = Color(red: 0xBD / 255, green: 0xBD / 255, blue: 0xC4 / 255)
    static let surface = Color.white.opacity(0.12)
    static let border = Color.white.opacity(0.18)
    static let record = Color(red: 1, green: 0x45 / 255, blue: 0x3A / 255)
    static let error = Color(red: 1, green: 0x8D / 255, blue: 0x97 / 255)
    static let warning = Color(red: 1, green: 0xB3 / 255, blue: 0x40 / 255)
    static let parrot = Color(red: 0x2B / 255, green: 0xBF / 255, blue: 0xB8 / 255)
    static let success = Color(red: 0x62 / 255, green: 0xD9 / 255, blue: 0x8D / 255)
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
