import AppKit
import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

public struct MeetingAudioFrame: Sendable {
    public let sourceID: String
    public let sequence: Int
    public let timestampSeconds: Double
    public let sampleRate: Int
    public let pcmFloat32: Data
    public let level: Float

    public init(sourceID: String, sequence: Int, timestampSeconds: Double,
                sampleRate: Int = AudioFrame.sampleRate, pcmFloat32: Data, level: Float) {
        self.sourceID = sourceID
        self.sequence = sequence
        self.timestampSeconds = timestampSeconds
        self.sampleRate = sampleRate
        self.pcmFloat32 = pcmFloat32
        self.level = level
    }
}

public struct TimedMeetingPCMChunk: Sendable {
    public let samples: [Float]
    public let timestampSeconds: Double
}

public enum MeetingAudioTimeline {
    /// Native sources begin at different times. Keep their chunk timestamps on
    /// the same session-relative uptime timeline instead of resetting both to 0.
    public static func timestamp(startOffsetSeconds: Double, sequence: Int,
                                 chunkSize: Int = AudioFrame.sampleRate,
                                 sampleRate: Int = AudioFrame.sampleRate) -> Double {
        startOffsetSeconds + Double(sequence * chunkSize) / Double(sampleRate)
    }
}

public struct MeetingPCMChunker {
    private var pending: [Float] = []
    private var head = 0
    private let chunkSize: Int
    private let sampleRate: Int

    public init(chunkSize: Int = AudioFrame.sampleRate, sampleRate: Int = AudioFrame.sampleRate) {
        self.chunkSize = max(1, chunkSize)
        self.sampleRate = max(1, sampleRate)
    }

    public mutating func append(_ samples: [Float]) -> [[Float]] {
        pending.append(contentsOf: samples)
        var chunks: [[Float]] = []
        while pending.count - head >= chunkSize {
            chunks.append(Array(pending[head..<(head + chunkSize)]))
            head += chunkSize
        }
        compactIfNeeded()
        return chunks
    }

    /// Uses the source clock's observed input-buffer end so sample-clock drift
    /// is carried into chunk timestamps instead of assuming sequence == seconds.
    public mutating func appendTimed(_ samples: [Float], inputEndTimestampSeconds: Double) -> [TimedMeetingPCMChunk] {
        let chunks = append(samples)
        let tailCount = pending.count - head
        return chunks.enumerated().map { index, chunk in
            let samplesAfter = tailCount + (chunks.count - index - 1) * chunkSize
            let start = inputEndTimestampSeconds - Double(samplesAfter + chunkSize) / Double(sampleRate)
            return TimedMeetingPCMChunk(samples: chunk, timestampSeconds: start)
        }
    }

    public mutating func finish() -> [Float]? {
        guard head < pending.count else {
            pending.removeAll(keepingCapacity: true)
            head = 0
            return nil
        }
        let tail = Array(pending[head...])
        pending.removeAll(keepingCapacity: true)
        head = 0
        return tail
    }

    public mutating func finishTimed(inputEndTimestampSeconds: Double) -> TimedMeetingPCMChunk? {
        guard let tail = finish() else { return nil }
        return TimedMeetingPCMChunk(
            samples: tail,
            timestampSeconds: inputEndTimestampSeconds - Double(tail.count) / Double(sampleRate)
        )
    }

    private mutating func compactIfNeeded() {
        guard head >= chunkSize * 4 else { return }
        pending.removeFirst(head)
        head = 0
    }
}

public enum MeetingAudioCaptureError: Error, LocalizedError, Sendable {
    case invalidSources
    case microphonePermission
    case systemAudioUnavailable
    case conversion(String)

    public var errorDescription: String? {
        switch self {
        case .invalidSources:
            "Select a microphone, system audio, or both before recording."
        case .microphonePermission:
            "Microphone access is needed for this recording. Allow it in Privacy & Security, then try again."
        case .systemAudioUnavailable:
            "Parello isn’t allowed to record system audio. Allow it in System Settings › Privacy & Security › Screen & System Audio Recording, then try again."
        case let .conversion(message):
            "The audio could not be read. (\(message))"
        }
    }
}

/// Native source capture for the macOS meeting recorder. The browser remains
/// responsible for the authenticated live socket; this component only emits
/// bounded 16 kHz PCM frames and independent source levels.
@MainActor
public final class MeetingAudioCapture {
    static let microphoneDurationPolicy = AudioCaptureDurationPolicy.meeting

    public typealias FrameHandler = @MainActor (MeetingAudioFrame) async throws -> Void
    public typealias FailureHandler = @MainActor (String, String, Double) async -> Void

    private let permissionService: PermissionService
    private var microphoneCapture: AudioCapture?
    private var systemCapture: SystemAudioCapture?
    private var microphoneID = UUID()
    private var isStopping = false
    private var suppressCaptureFailures = false
    private var selectedSources: [String] = []
    private var wakeObserver: NSObjectProtocol?
    private var sleepObserver: NSObjectProtocol?
    private var captureStartedUptime: TimeInterval = 0
    private var sleepStartedUptime: TimeInterval?
    private var deviceID: String?
    private var echoReduction = false
    private var nextSequence: [String: Int] = [:]
    private var restartedAt: [String: [TimeInterval]] = [:]
    private let onFrame: FrameHandler
    private let onMeter: @MainActor (String, Float) -> Void
    private let onFailure: FailureHandler
    // Seams for tests, which must not open a microphone or make macOS ask.
    var systemAudioAllowed: () -> Bool = { CGPreflightScreenCaptureAccess() }
    var startMicrophone: (AudioCapture, UUID, String?) async throws -> Void = { try await $0.start(sessionID: $1, deviceID: $2) }
    var startSystemAudio: (SystemAudioCapture) async throws -> Void = { try await $0.start() }
    var restartPause: UInt64 = 1_000_000_000

    public init(
        permissionService: PermissionService = PermissionService(),
        onFrame: @escaping FrameHandler,
        onMeter: @escaping @MainActor (String, Float) -> Void,
        onFailure: @escaping FailureHandler
    ) {
        self.permissionService = permissionService
        self.onFrame = onFrame
        self.onMeter = onMeter
        self.onFailure = onFailure
    }

    /// Returns the sources that run: without system audio the microphone records alone.
    @discardableResult
    public func start(sources: [String], deviceID: String?) async throws -> [String] {
        guard !sources.isEmpty, Set(sources).isSubset(of: ["microphone", "system"]) else {
            throw MeetingAudioCaptureError.invalidSources
        }
        isStopping = false
        suppressCaptureFailures = false
        captureStartedUptime = ProcessInfo.processInfo.systemUptime
        sleepStartedUptime = nil
        self.deviceID = deviceID
        nextSequence = [:]
        restartedAt = [:]
        var running: [String] = []
        if sources.contains("microphone") {
            if permissionService.snapshot().microphone == .notDetermined {
                _ = await permissionService.requestMicrophone()
            }
            guard permissionService.snapshot().microphone == .granted else {
                throw MeetingAudioCaptureError.microphonePermission
            }
            // Echo reduction takes the other side out of the microphone. Without system audio the
            // microphone holds the only copy of it, so it stays off unless macOS allows system audio.
            echoReduction = sources.contains("system") && systemAudioAllowed()
            try await openMicrophone(deviceID)
            running.append("microphone")
        }
        // After the microphone: macOS may show its question here, and the microphone must already be recording.
        if sources.contains("system") {
            do {
                try await openSystemAudio()
                running.append("system")
            } catch {
                // With a microphone the recording goes on without system audio.
                if !running.contains("microphone") {
                    suppressCaptureFailures = true
                    throw MeetingAudioCaptureError.systemAudioUnavailable
                }
            }
        }
        selectedSources = running
        sleepObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willSleepNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.sleepStartedUptime = ProcessInfo.processInfo.systemUptime }
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.stopAfterSystemWake() }
        }
        return running
    }

    public func stop() async {
        isStopping = true
        removeWakeObserver()
        await microphoneCapture?.stop()
        microphoneCapture = nil
        await systemCapture?.stop()
        systemCapture = nil
    }

    public func cancel() async {
        suppressCaptureFailures = true
        isStopping = true
        removeWakeObserver()
        await microphoneCapture?.cancel()
        microphoneCapture = nil
        await systemCapture?.stop()
        systemCapture = nil
    }

    private func openMicrophone(_ deviceID: String?) async throws {
        let microphoneStartOffset = ProcessInfo.processInfo.systemUptime - captureStartedUptime
        let timestampStore = MeetingAudioTimestampStore()
        let firstSequence = nextSequence["microphone", default: 0]
        let capture = AudioCapture(
            permissionService: permissionService,
            backendIsReady: { true },
            audioFrameSink: { [weak self] encodedFrame in
                guard let self else { return }
                let decoded = try Self.decodeMicrophoneFrame(
                    encodedFrame, startOffsetSeconds: microphoneStartOffset
                )
                let frame = MeetingAudioFrame(
                    sourceID: decoded.sourceID,
                    sequence: firstSequence + decoded.sequence,
                    timestampSeconds: timestampStore.take(decoded.sequence) ?? decoded.timestampSeconds,
                    sampleRate: decoded.sampleRate,
                    pcmFloat32: decoded.pcmFloat32,
                    level: decoded.level
                )
                try await self.deliver(frame)
            },
            voiceProcessingEnabled: echoReduction,
            timestampOriginHostTime: AVAudioTime.hostTime(forSeconds: captureStartedUptime),
            onFrameTimestamp: { sequence, timestamp in timestampStore.store(sequence, timestamp) },
            onMeter: { [weak self] level in self?.onMeter("microphone", level) },
            onError: { [weak self] error in
                await self?.sourceStopped("microphone", error.localizedDescription)
            },
            durationPolicy: Self.microphoneDurationPolicy
        )
        microphoneID = UUID()
        try await startMicrophone(capture, microphoneID, deviceID)
        guard !isStopping else {
            await capture.cancel()
            throw CancellationError()
        }
        microphoneCapture = capture
    }

    private func openSystemAudio() async throws {
        let capture = SystemAudioCapture(
            sessionStartUptime: captureStartedUptime,
            firstSequence: nextSequence["system", default: 0],
            onFrame: { [weak self] frame in
                await self?.deliverSystemFrame(frame)
            },
            onMeter: { [weak self] level in
                Task { @MainActor [weak self] in self?.onMeter("system", level) }
            },
            onFailure: { [weak self] message in
                await self?.sourceStopped("system", message)
            }
        )
        try await startSystemAudio(capture)
        guard !isStopping else {
            await capture.stop()
            throw CancellationError()
        }
        systemCapture = capture
    }

    private func deliver(_ frame: MeetingAudioFrame) async throws {
        try await onFrame(frame)
        nextSequence[frame.sourceID] = frame.sequence + 1
    }

    /// Headphones that run empty or are put on, and a monitor that is taken away, stop a source. It is started again with what
    /// the Mac uses now; the time in between shows up as missing audio.
    private func sourceStopped(_ source: String, _ message: String) async {
        let stoppedAt = ProcessInfo.processInfo.systemUptime
        // stop() waits for this report, so it keeps hold of the capture.
        guard !isStopping else { return await reportFailure(source, message, at: stoppedAt) }
        // Only let go: the failed capture has torn itself down, and stop() on it would wait for this very callback.
        let stoppedByUser = source == "system" && systemCapture?.stoppedByUser == true
        if source == "microphone" { microphoneCapture = nil } else { systemCapture = nil }
        // macOS must not ask in the middle of a meeting.
        while !isStopping, source == "microphone" || (!stoppedByUser && systemAudioAllowed()) {
            let now = ProcessInfo.processInfo.systemUptime
            let recent = restartedAt[source, default: []].filter { now - $0 < 60 }
            guard recent.count < 5 else { break }
            restartedAt[source] = recent + [now]
            try? await Task.sleep(nanoseconds: restartPause)
            guard !isStopping else { break }
            do {
                if source == "microphone" {
                    let connected = permissionService.audioInputDevices().contains { $0.id == deviceID }
                    try await openMicrophone(connected ? deviceID : nil)
                } else {
                    try await openSystemAudio()
                }
                NSLog("Parello: %@ stopped (%@) and was started again.", source, message)
                return
            } catch {}
        }
        // Stopped by the person meanwhile: a late report could reach the next recording.
        guard !isStopping else { return }
        await reportFailure(source, message, at: stoppedAt)
    }

    private func deliverSystemFrame(_ frame: MeetingAudioFrame) async {
        do { try await deliver(frame) }
        catch {
            if let systemCapture {
                systemCapture.stopAfterDeliveryFailure(error.localizedDescription)
            } else {
                await reportFailure("system", error.localizedDescription)
            }
        }
    }

    func reportFailure(_ source: String, _ message: String, at timestamp: TimeInterval? = nil) async {
        guard !suppressCaptureFailures else { return }
        let failureTime = max(0, (timestamp ?? ProcessInfo.processInfo.systemUptime) - captureStartedUptime)
        await onFailure(source, message, failureTime)
    }

    private func stopAfterSystemWake() async {
        guard !isStopping else { return }
        suppressCaptureFailures = true
        isStopping = true
        await microphoneCapture?.stop()
        microphoneCapture = nil
        await systemCapture?.stop()
        systemCapture = nil
        removeWakeObserver()
        let failureTime = max(0, (sleepStartedUptime ?? ProcessInfo.processInfo.systemUptime) - captureStartedUptime)
        for source in selectedSources {
            await onFailure(source,
                            "Your Mac went to sleep.",
                            failureTime)
        }
    }

    private func removeWakeObserver() {
        guard let wakeObserver else { return }
        NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
        self.wakeObserver = nil
        if let sleepObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(sleepObserver)
            self.sleepObserver = nil
        }
    }

    nonisolated private static func decodeMicrophoneFrame(
        _ data: Data, startOffsetSeconds: Double
    ) throws -> MeetingAudioFrame {
        // AudioCapture's established dictation envelope is UUID (16 bytes),
        // sequence (8 bytes), then little-endian float32 mono samples.
        guard data.count > 24, (data.count - 24).isMultiple(of: 4) else {
            throw MeetingAudioCaptureError.conversion("The microphone returned a malformed PCM frame.")
        }
        let sequence = data[16..<24].enumerated().reduce(UInt64.zero) { partial, item in
            partial | (UInt64(item.element) << (item.offset * 8))
        }
        guard sequence <= UInt64(Int.max) else {
            throw MeetingAudioCaptureError.conversion("The microphone sequence number is outside supported bounds.")
        }
        let pcm = Data(data.dropFirst(24))
        let samples = pcm.count / MemoryLayout<Float>.size
        let level = pcm.withUnsafeBytes { raw -> Float in
            guard let values = raw.bindMemory(to: Float.self).baseAddress else { return 0 }
            var squareSum: Float = 0
            for index in 0..<samples { squareSum += values[index] * values[index] }
            return samples == 0 ? 0 : (squareSum / Float(samples)).squareRoot()
        }
        return MeetingAudioFrame(
            sourceID: "microphone", sequence: Int(sequence),
            timestampSeconds: MeetingAudioTimeline.timestamp(startOffsetSeconds: startOffsetSeconds,
                                                              sequence: Int(sequence)),
            pcmFloat32: pcm, level: level
        )
    }
}

private final class MeetingAudioTimestampStore: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Int: Double] = [:]

    func store(_ sequence: UInt64, _ timestamp: Double) {
        guard sequence <= UInt64(Int.max), timestamp.isFinite else { return }
        lock.lock(); defer { lock.unlock() }
        values[Int(sequence)] = timestamp
    }

    func take(_ sequence: Int) -> Double? {
        lock.lock(); defer { lock.unlock() }
        return values.removeValue(forKey: sequence)
    }
}

final class SystemAudioCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    typealias FrameHandler = @Sendable (MeetingAudioFrame) async -> Void
    typealias FailureHandler = @Sendable (String) async -> Void

    let onFrame: FrameHandler
    private let onMeter: @Sendable (Float) -> Void
    let onFailure: FailureHandler
    private let sessionStartUptime: TimeInterval
    private var streamClock: CMClock?
    private let queue = DispatchQueue(label: "app.parello.system-audio", qos: .userInitiated)
    private var stream: SCStream?
    private var deliveryTask: Task<Void, Never>?
    private var failureReported = false
    private var outstandingDeliveries = 0
    private var converter: AVAudioConverter?
    private var sourceFormat: AVAudioFormat?
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: Double(AudioFrame.sampleRate), channels: 1, interleaved: false
    )!
    private var chunker = MeetingPCMChunker()
    private let firstSequence: Int
    private(set) var sequence: Int
    private(set) var stoppedByUser = false
    private let startOffsetSeconds: Double
    private var lastInputEndTimestamp: Double?

    init(
        sessionStartUptime: TimeInterval,
        firstSequence: Int,
        onFrame: @escaping FrameHandler,
        onMeter: @escaping @Sendable (Float) -> Void,
        onFailure: @escaping FailureHandler
    ) {
        self.sessionStartUptime = sessionStartUptime
        self.firstSequence = firstSequence
        sequence = firstSequence
        // Set before the start: sound can arrive before macOS hands over the clock of the stream.
        startOffsetSeconds = max(0, ProcessInfo.processInfo.systemUptime - sessionStartUptime)
        self.onFrame = onFrame
        self.onMeter = onMeter
        self.onFailure = onFailure
    }

    func start() async throws {
        failureReported = false
        deliveryTask = nil
        outstandingDeliveries = 0
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else { throw MeetingAudioCaptureError.systemAudioUnavailable }
        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let configuration = SCStreamConfiguration()
        configuration.capturesAudio = true
        configuration.excludesCurrentProcessAudio = true
        configuration.sampleRate = AudioFrame.sampleRate
        configuration.channelCount = 1
        // No screen output is requested; these small dimensions only satisfy
        // the stream's video configuration while Parello receives audio frames.
        configuration.width = 2
        configuration.height = 2
        let newStream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try newStream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        stream = newStream
        try await newStream.startCapture()
        streamClock = newStream.synchronizationClock
    }

    func stop() async {
        guard let stream else { return }
        self.stream = nil
        try? await stream.stopCapture()
        await withCheckedContinuation { continuation in
            queue.async {
                self.emitTail()
                continuation.resume()
            }
        }
        await deliveryTask?.value
        deliveryTask = nil
    }

    func stopAfterDeliveryFailure(_ message: String) {
        queue.async {
            guard !self.failureReported else { return }
            self.failureReported = true
            let activeStream = self.stream
            self.stream = nil
            Task {
                try? await activeStream?.stopCapture()
                await self.onFailure(AudioCaptureError.audioFrameSendFailed(message).localizedDescription)
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard !failureReported, outputType == .audio, CMSampleBufferDataIsReady(sampleBuffer) else { return }
        do {
            let samples = try convert(sampleBuffer)
            if let inputEnd = sessionRelativeEndTimestamp(sampleBuffer, outputSamples: samples.count) {
                lastInputEndTimestamp = inputEnd
                for chunk in chunker.appendTimed(samples, inputEndTimestampSeconds: inputEnd) {
                    emit(chunk.samples, timestampSeconds: chunk.timestampSeconds)
                }
            } else {
                for chunk in chunker.append(samples) { emit(chunk) }
            }
        } catch {
            enqueueFailure(error.localizedDescription)
            let activeStream = self.stream
            Task { try? await activeStream?.stopCapture() }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let message = error.localizedDescription
        NSLog("Parello: system audio capture stopped: %@", message)
        stoppedByUser = (error as? SCStreamError)?.code == .userStopped
        queue.async { self.enqueueFailure(message) }
    }

    private func convert(_ sampleBuffer: CMSampleBuffer) throws -> [Float] {
        guard let description = CMSampleBufferGetFormatDescription(sampleBuffer) else {
            throw MeetingAudioCaptureError.conversion("The system audio format is unavailable.")
        }
        let inputFormat = AVAudioFormat(cmAudioFormatDescription: description)
        let frameCount = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frameCount > 0,
              let input = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: frameCount) else {
            throw MeetingAudioCaptureError.conversion("The system audio buffer is empty.")
        }
        input.frameLength = frameCount
        let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frameCount), into: input.mutableAudioBufferList
        )
        guard copyStatus == noErr else {
            throw MeetingAudioCaptureError.conversion("The system audio buffer could not be read (\(copyStatus)).")
        }
        if sourceFormat != inputFormat {
            guard let newConverter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
                throw MeetingAudioCaptureError.conversion("A system audio converter could not be created.")
            }
            sourceFormat = inputFormat
            converter = newConverter
        }
        guard let converter else {
            throw MeetingAudioCaptureError.conversion("The system audio converter is unavailable.")
        }
        let capacity = AVAudioFrameCount(ceil(Double(frameCount) * targetFormat.sampleRate / inputFormat.sampleRate) + 32)
        guard let output = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
            throw MeetingAudioCaptureError.conversion("The converted system audio buffer could not be allocated.")
        }
        var supplied = false
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
            guard !supplied else { inputStatus.pointee = .noDataNow; return nil }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        guard status != .error, conversionError == nil,
              let channel = output.floatChannelData?.pointee else {
            throw MeetingAudioCaptureError.conversion(conversionError?.localizedDescription ?? "System audio resampling failed.")
        }
        return Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
    }

    private func sessionRelativeEndTimestamp(_ sampleBuffer: CMSampleBuffer, outputSamples: Int) -> Double? {
        guard let streamClock else { return nil }
        let presentation = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let presentationSeconds = CMTimeGetSeconds(presentation)
        guard presentationSeconds.isFinite else { return nil }
        let duration = CMTimeGetSeconds(CMSampleBufferGetDuration(sampleBuffer))
        let durationTime = duration.isFinite && duration > 0
            ? CMSampleBufferGetDuration(sampleBuffer)
            : CMTime(seconds: Double(outputSamples) / Double(AudioFrame.sampleRate), preferredTimescale: 1_000_000)
        let streamEnd = CMTimeAdd(presentation, durationTime)
        let hostEnd = CMSyncConvertTime(streamEnd, from: streamClock, to: CMClockGetHostTimeClock())
        let sessionEnd = CMTimeGetSeconds(hostEnd) - sessionStartUptime
        return sessionEnd.isFinite && sessionEnd >= 0 ? sessionEnd : nil
    }

    private func emitTail() {
        if let lastInputEndTimestamp,
           let tail = chunker.finishTimed(inputEndTimestampSeconds: lastInputEndTimestamp) {
            emit(tail.samples, timestampSeconds: tail.timestampSeconds)
        } else if let tail = chunker.finish(), !tail.isEmpty {
            emit(tail)
        }
    }

    private func emit(_ samples: [Float], timestampSeconds: Double? = nil) {
        guard !failureReported, !samples.isEmpty else { return }
        guard outstandingDeliveries < 4 else {
            enqueueFailure("This Mac could not save it fast enough.")
            let activeStream = stream
            Task { try? await activeStream?.stopCapture() }
            return
        }
        let level = (samples.reduce(Float.zero) { $0 + $1 * $1 } / Float(samples.count)).squareRoot()
        let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
        let current = sequence
        sequence += 1
        outstandingDeliveries += 1
        onMeter(level)
        let frame = MeetingAudioFrame(
            sourceID: "system", sequence: current,
            timestampSeconds: timestampSeconds ?? MeetingAudioTimeline.timestamp(
                startOffsetSeconds: startOffsetSeconds, sequence: current - firstSequence
            ),
            pcmFloat32: data, level: level
        )
        let previous = deliveryTask
        deliveryTask = Task {
            if let previous { await previous.value }
            await onFrame(frame)
            self.queue.async {
                self.outstandingDeliveries = max(0, self.outstandingDeliveries - 1)
                if self.outstandingDeliveries == 0 { self.deliveryTask = nil }
            }
        }
    }

    private func enqueueFailure(_ message: String) {
        guard !failureReported else { return }
        failureReported = true
        let previous = deliveryTask
        deliveryTask = Task {
            if let previous { await previous.value }
            await onFailure(message)
            self.queue.async { self.deliveryTask = nil }
        }
    }
}
