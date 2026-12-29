import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

public enum AudioCaptureError: Error, Equatable, LocalizedError, Sendable {
    case microphonePermissionRequired(PermissionStatus)
    case backendNotReady
    case alreadyCapturing
    case noInputAvailable
    case invalidDeviceIdentifier
    case deviceSelectionFailed(Int32)
    case inputDeviceChanged
    case unsupportedInputFormat
    case queueFailure(code: String, message: String)
    case conversionFailed(String)
    case audioFrameSendFailed(String)
    case audioEngineFailed(String)

    public var errorDescription: String? {
        switch self {
        case let .microphonePermissionRequired(status):
            switch status {
            case .notDetermined:
                "Microphone access is needed before dictation can start. Allow it in Privacy & Security settings, then try again."
            case .denied, .restricted:
                "Microphone access is off for this app. Allow it in Privacy & Security settings, then try again."
            case .granted, .notRequired:
                "Microphone access is not available. Check Privacy & Security settings and try again."
            }
        case .backendNotReady:
            "The local transcription service is not ready yet. Wait for it to finish loading, then try again."
        case .alreadyCapturing:
            "A dictation session is already using the microphone."
        case .noInputAvailable:
            "No microphone input is available. Connect or enable a microphone and try again."
        case .invalidDeviceIdentifier:
            "The selected microphone is no longer available. Choose another microphone and try again."
        case let .deviceSelectionFailed(status):
            "The selected microphone could not be opened (audio device error \(status)). Choose another microphone and try again."
        case .inputDeviceChanged:
            "The microphone changed during dictation. Reconnect or reselect it, then try again."
        case .unsupportedInputFormat:
            "This microphone uses an unsupported audio format. Choose another input device and try again."
        case let .queueFailure(_, message):
            message
        case let .conversionFailed(message):
            "Microphone audio could not be converted: \(message)"
        case let .audioFrameSendFailed(message):
            "Audio could not be sent to the local transcription service: \(message)"
        case let .audioEngineFailed(message):
            "Microphone capture could not start: \(message)"
        }
    }
}

struct AudioCaptureLifecycle {
    private(set) var sessionID: UUID? = nil
    private(set) var isStopping = false

    var canStart: Bool { sessionID == nil && !isStopping }

    mutating func begin(_ sessionID: UUID) -> Bool {
        guard canStart else { return false }
        self.sessionID = sessionID
        return true
    }

    mutating func beginStopping(_ sessionID: UUID) -> Bool {
        guard self.sessionID == sessionID else { return false }
        isStopping = true
        return true
    }

    mutating func finish(_ sessionID: UUID) -> Bool {
        guard self.sessionID == sessionID else { return false }
        self.sessionID = nil
        isStopping = false
        return true
    }
}

struct AudioCaptureConfigurationRecovery {
    private(set) var attempts = 0

    mutating func begin(selectedMicrophoneAvailable: Bool) -> Bool {
        guard selectedMicrophoneAvailable, attempts < 2 else { return false }
        attempts += 1
        return true
    }
}

public enum AudioCaptureDurationPolicy {
    /// Two minutes, less a second: the engine fails a dictation that sends anything after its own limit.
    case dictation
    /// Permit meeting-length capture; the audio queue's memory and backlog limits still apply.
    case meeting

    var maxSessionSamples: Int? {
        switch self {
        case .dictation: AudioFrameQueue.maxSessionSamples - AudioFrame.sampleRate
        case .meeting: nil
        }
    }
}

/// Captures float PCM from AVAudioEngine and streams bounded binary frames to the ready backend.
/// `start` checks permission state but never requests it; prompting is reserved for an explicit UI action.
@MainActor
public final class AudioCapture {
    static let voiceProcessingDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
        enableAdvancedDucking: false,
        duckingLevel: .min
    )

    public typealias AudioFrameSink = @Sendable (Data) async throws -> Void
    public typealias FrameTimestampHandler = @Sendable (UInt64, Double) -> Void
    public typealias MeterHandler = @MainActor (Float) -> Void
    public typealias ErrorHandler = @MainActor (AudioCaptureError) async -> Void

    private let permissionService: PermissionService
    private let backendIsReady: () -> Bool
    private let audioFrameSink: AudioFrameSink
    let voiceProcessingEnabled: Bool
    private let durationPolicy: AudioCaptureDurationPolicy
    private let timestampOriginHostTime: UInt64?
    private let frameTimestampHandler: FrameTimestampHandler?
    private let meterHandler: MeterHandler?
    private let errorHandler: ErrorHandler?
    private let limitHandler: (@MainActor () -> Void)?
    private var engine: AVAudioEngine?
    private var queue: AudioFrameQueue?
    private var worker: Task<Void, Never>?
    private var configurationObserver: NSObjectProtocol?
    private var callbackGate: AudioTapGate?
    private var tapInstalled = false
    private var lifecycle = AudioCaptureLifecycle()
    private var configurationRecovery = AudioCaptureConfigurationRecovery()
    private var selectedInputDeviceID: String?
    private var captureInputFormat: AudioCaptureInputFormat?
    private var reportedFailureSessionID: UUID?
    private var failureBox: AudioCaptureFailureBox?
    var failureTask: Task<Void, Never>?

    public init(
        permissionService: PermissionService = PermissionService(),
        backendIsReady: @escaping () -> Bool,
        audioFrameSink: @escaping AudioFrameSink,
        voiceProcessingEnabled: Bool = false,
        timestampOriginHostTime: UInt64? = nil,
        onFrameTimestamp: FrameTimestampHandler? = nil,
        onMeter: MeterHandler? = nil,
        onError: ErrorHandler? = nil,
        onLimit: (@MainActor () -> Void)? = nil,
        durationPolicy: AudioCaptureDurationPolicy = .dictation
    ) {
        self.permissionService = permissionService
        self.backendIsReady = backendIsReady
        self.audioFrameSink = audioFrameSink
        self.voiceProcessingEnabled = voiceProcessingEnabled
        self.durationPolicy = durationPolicy
        self.timestampOriginHostTime = timestampOriginHostTime
        frameTimestampHandler = onFrameTimestamp
        meterHandler = onMeter
        errorHandler = onError
        limitHandler = onLimit
    }

    public var isCapturing: Bool { engine != nil && !lifecycle.isStopping }

    public func start(sessionID: UUID, deviceID: String?) async throws {
        await failureTask?.value
        failureTask = nil
        guard engine == nil, lifecycle.canStart else { throw AudioCaptureError.alreadyCapturing }
        let microphone = permissionService.snapshot().microphone
        guard microphone == .granted else {
            throw AudioCaptureError.microphonePermissionRequired(microphone)
        }
        guard backendIsReady() else { throw AudioCaptureError.backendNotReady }

        let newEngine = AVAudioEngine()
        let input = newEngine.inputNode
        guard input.numberOfInputs > 0 else { throw AudioCaptureError.noInputAvailable }
        if let deviceID {
            let systemDeviceID = try Self.systemDeviceID(for: deviceID, among: permissionService.audioInputDevices())
            try Self.selectInputDevice(systemDeviceID, on: input)
        }
        if voiceProcessingEnabled {
            do {
                try input.setVoiceProcessingEnabled(true)
                input.voiceProcessingOtherAudioDuckingConfiguration = Self.voiceProcessingDuckingConfiguration
            } catch {
                throw AudioCaptureError.audioEngineFailed(
                    "Microphone echo reduction could not start: \(error.localizedDescription)"
                )
            }
        }

        let format = input.outputFormat(forBus: 0)
        guard format.commonFormat == .pcmFormatFloat32,
              format.channelCount > 0,
              format.channelCount <= 32,
              format.sampleRate.isFinite,
              (8_000...384_000).contains(format.sampleRate) else {
            throw AudioCaptureError.unsupportedInputFormat
        }

        let audioQueue = makeAudioFrameQueue(sessionID: sessionID)
        let frameSink = audioFrameSink
        let meterHandler = self.meterHandler
        let tapGate = AudioTapGate()
        let sessionFailure = AudioCaptureFailureBox()
        let errorCallback: @Sendable (AudioCaptureError) -> Void = { [weak self] error in
            guard sessionFailure.recordFirst(error) else { return }
            Task { @MainActor [weak self] in
                guard let self else { return }
                let failureTask = Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.fail(error, sessionID: sessionID, failureBox: sessionFailure)
                }
                self.failureTask = failureTask
                await failureTask.value
                self.failureTask = nil
            }
        }

        let limitCallback: @Sendable () -> Void = { [weak self] in
            Task { @MainActor [weak self] in self?.limitHandler?() }
        }

        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [audioQueue, tapGate, errorCallback] buffer, time in
            switch tapGate.enter() {
            case .inactive:
                return
            case .busy:
                errorCallback(.queueFailure(
                    code: "audio_callback_busy",
                    message: "Microphone audio callbacks overlapped; stop and start dictation again."
                ))
                return
            case .entered:
                break
            }
            defer { tapGate.leave() }
            do {
                try audioQueue.capture(buffer: buffer, hostTime: time.isHostTimeValid ? time.hostTime : nil)
            } catch {
                Self.report(error, limit: limitCallback, failure: errorCallback)
            }
        }
        tapInstalled = true
        callbackGate = tapGate
        queue = audioQueue
        engine = newEngine
        guard lifecycle.begin(sessionID) else {
            tearDownEngine()
            audioQueue.cancel()
            queue = nil
            engine = nil
            throw AudioCaptureError.alreadyCapturing
        }
        failureBox = sessionFailure
        reportedFailureSessionID = nil
        selectedInputDeviceID = deviceID
        captureInputFormat = AudioCaptureInputFormat(format)
        configurationRecovery = AudioCaptureConfigurationRecovery()

        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: newEngine,
            queue: .main
        ) { [weak self, sessionFailure] _ in
            Task { @MainActor [weak self] in
                await self?.recoverAfterConfigurationChange(
                    sessionID: sessionID,
                    failureBox: sessionFailure
                )
            }
        }

        do {
            newEngine.prepare()
            try newEngine.start()
        } catch {
            tearDownEngine()
            audioQueue.cancel()
            queue = nil
            engine = nil
            failureBox = nil
            resetConfigurationState()
            _ = lifecycle.finish(sessionID)
            throw AudioCaptureError.audioEngineFailed(error.localizedDescription)
        }

        worker = Self.makeWorker(
            queue: audioQueue,
            sessionID: sessionID,
            sink: frameSink,
            onFailure: errorCallback,
            onMeter: meterHandler,
            timestampOriginHostTime: timestampOriginHostTime,
            onFrameTimestamp: frameTimestampHandler
        )
    }

    /// The longest dictation ends like a normal stop; everything else that refuses audio is a failure.
    nonisolated static func report(_ error: Error, limit: () -> Void, failure: (AudioCaptureError) -> Void) {
        switch error {
        case let error as DictationProtocolError where error.code == "session_audio_limit":
            limit()
        case let error as DictationProtocolError:
            failure(.queueFailure(code: error.code, message: error.message))
        case let error as AudioCaptureError:
            failure(error)
        default:
            failure(.unsupportedInputFormat)
        }
    }

    /// Stops the input first, then sends all accepted audio including one final short frame.
    public func stop() async {
        guard let queue, let sessionID = lifecycle.sessionID, let sessionFailure = failureBox,
              lifecycle.beginStopping(sessionID) else {
            await failureTask?.value
            return
        }
        tearDownEngine()
        queue.finish()
        let workerToWaitFor = worker
        await workerToWaitFor?.value
        guard clearSessionState(sessionID: sessionID, queue: queue) else {
            await failureTask?.value
            return
        }
        let pendingError = sessionFailure.take()
        if let pendingError {
            await reportFailure(pendingError, sessionID: sessionID)
        }
        await failureTask?.value
    }

    /// Cancels capture and discards audio that has not already been accepted by the sink.
    public func cancel() async {
        guard let queue, let sessionID = lifecycle.sessionID, let sessionFailure = failureBox,
              lifecycle.beginStopping(sessionID) else { return }
        sessionFailure.suppressFutureErrors()
        tearDownEngine()
        queue.cancel()
        let workerToWaitFor = worker
        workerToWaitFor?.cancel()
        await workerToWaitFor?.value
        guard clearSessionState(sessionID: sessionID, queue: queue) else { return }
        let pendingError = sessionFailure.take()
        if let pendingError {
            await reportFailure(pendingError, sessionID: sessionID)
        }
    }

    private func fail(_ error: AudioCaptureError, sessionID: UUID, failureBox: AudioCaptureFailureBox) async {
        guard lifecycle.sessionID == sessionID, let queue else { return }
        // Stop owns finalization once it has started. The error is already
        // latched in failureBox, so Stop will deliver it after draining audio.
        guard !lifecycle.isStopping else { return }
        _ = lifecycle.beginStopping(sessionID)
        tearDownEngine()
        queue.cancel()
        let workerToWaitFor = worker
        workerToWaitFor?.cancel()
        await workerToWaitFor?.value
        guard clearSessionState(sessionID: sessionID, queue: queue) else { return }
        let actualError = failureBox.take() ?? error
        await reportFailure(actualError, sessionID: sessionID)
    }

    private func clearSessionState(sessionID: UUID, queue: AudioFrameQueue) -> Bool {
        guard lifecycle.sessionID == sessionID, self.queue === queue,
              lifecycle.finish(sessionID) else { return false }
        self.queue = nil
        engine = nil
        worker = nil
        callbackGate = nil
        tapInstalled = false
        configurationObserver = nil
        failureBox = nil
        resetConfigurationState()
        return true
    }

    private func recoverAfterConfigurationChange(
        sessionID: UUID,
        failureBox: AudioCaptureFailureBox
    ) async {
        guard let engine, lifecycle.sessionID == sessionID,
              !lifecycle.isStopping, !engine.isRunning else { return }

        let selectedMicrophoneAvailable = selectedInputDeviceID.map { selectedID in
            permissionService.audioInputDevices().contains(where: { $0.id == selectedID })
        } ?? true
        guard configurationRecovery.begin(selectedMicrophoneAvailable: selectedMicrophoneAvailable) else {
            let error: AudioCaptureError = selectedMicrophoneAvailable
                ? .audioEngineFailed("The microphone connection kept changing. Check the selected input and try again.")
                : .inputDeviceChanged
            await fail(error, sessionID: sessionID, failureBox: failureBox)
            return
        }

        let currentFormat = AudioCaptureInputFormat(engine.inputNode.outputFormat(forBus: 0))
        guard currentFormat.isSupported,
              currentFormat == captureInputFormat else {
            await fail(
                .audioEngineFailed("The microphone audio format changed while recording. Stop and start the recording again."),
                sessionID: sessionID,
                failureBox: failureBox
            )
            return
        }

        do {
            // Core Audio stops and uninitializes AVAudioEngine for I/O format changes.
            engine.prepare()
            try engine.start()
        } catch {
            await fail(
                .audioEngineFailed("Audio capture could not resume after the input changed: \(error.localizedDescription)"),
                sessionID: sessionID,
                failureBox: failureBox
            )
        }
    }

    private func resetConfigurationState() {
        configurationRecovery = AudioCaptureConfigurationRecovery()
        selectedInputDeviceID = nil
        captureInputFormat = nil
    }

    func reportFailure(_ error: AudioCaptureError, sessionID: UUID) async {
        guard reportedFailureSessionID != sessionID else { return }
        reportedFailureSessionID = sessionID
        await errorHandler?(error)
    }

    private func tearDownEngine() {
        callbackGate?.deactivate()
        callbackGate = nil
        if tapInstalled, let engine {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        engine?.stop()
        engine = nil
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
    }

    static func systemDeviceID(for identifier: String, among devices: [AudioInputDevice]) throws -> UInt32 {
        guard let device = devices.first(where: { $0.id == identifier }), device.systemID != 0 else {
            throw AudioCaptureError.invalidDeviceIdentifier
        }
        return device.systemID
    }

    private static func selectInputDevice(_ systemDeviceID: UInt32, on input: AVAudioInputNode) throws {
        guard let audioUnit = input.audioUnit else { throw AudioCaptureError.noInputAvailable }
        var deviceID = AudioDeviceID(systemDeviceID)
        let status = AudioUnitSetProperty(
            audioUnit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &deviceID,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        )
        guard status == noErr else { throw AudioCaptureError.deviceSelectionFailed(status) }
    }

    func makeAudioFrameQueue(sessionID: UUID) -> AudioFrameQueue {
        AudioFrameQueue(sessionID: sessionID, maxSessionSamples: durationPolicy.maxSessionSamples)
    }

    static func makeWorker(
        queue: AudioFrameQueue,
        sessionID: UUID,
        sink: @escaping AudioFrameSink,
        onFailure: @escaping @Sendable (AudioCaptureError) -> Void,
        onMeter: MeterHandler? = nil,
        timestampOriginHostTime: UInt64? = nil,
        onFrameTimestamp: FrameTimestampHandler? = nil
    ) -> Task<Void, Never> {
        Task.detached(priority: .userInitiated) {
            var frameSequence: UInt64 = 0
            var pendingSamples: [Float] = []
            var pendingStartSeconds: Double?
            var streamConverter: PCMStreamConverter?
            var inputChannels: Int?
            var inputRate: Double?
            let originSeconds = timestampOriginHostTime.map(AVAudioTime.seconds(forHostTime:))
            let meterGate = AudioMeterGate()
            do {
                while let block = queue.next() {
                    guard !queue.shouldStopProcessing else { return }
                    let converted: [Float]
                    let converterBufferedDuration: Double
                    do {
                        if streamConverter == nil {
                            streamConverter = try PCMStreamConverter(
                                channels: block.channels,
                                sourceRate: block.sourceRate
                            )
                            inputChannels = block.channels
                            inputRate = block.sourceRate
                        }
                        guard let streamConverter else {
                            throw AudioCaptureError.conversionFailed("The microphone audio converter did not initialize.")
                        }
                        guard inputChannels == block.channels, inputRate == block.sourceRate else {
                            throw AudioCaptureError.conversionFailed(
                                "The microphone format changed from \(inputChannels ?? 0) channels at " +
                                    "\(inputRate ?? 0) Hz to \(block.channels) channels at \(block.sourceRate) Hz."
                            )
                        }
                        converterBufferedDuration = streamConverter.bufferedDurationSeconds
                        converted = try streamConverter.convert(samples: block.samples)
                    } catch {
                        if let captureError = error as? AudioCaptureError {
                            throw captureError
                        }
                        throw AudioCaptureError.conversionFailed(
                            "\(error.localizedDescription) (input format: \(block.channels) channels at " +
                                "\(block.sourceRate) Hz)."
                        )
                    }
                    if let onMeter {
                        let peak = min(1, block.samples.reduce(Float.zero) { max($0, abs($1)) })
                        if meterGate.shouldReport(now: ProcessInfo.processInfo.systemUptime) {
                            Task { @MainActor in onMeter(peak) }
                        }
                    }
                    let priorSamples = pendingSamples.count
                    let blockStart = block.hostTime.map(AVAudioTime.seconds(forHostTime:))
                        .flatMap { hostTime in originSeconds.map { hostTime - $0 } }
                    if let blockStart {
                        pendingStartSeconds = blockStart
                            - converterBufferedDuration
                            - Double(priorSamples) / Double(AudioFrame.sampleRate)
                    }
                    pendingSamples.append(contentsOf: converted)
                    while pendingSamples.count >= AudioFrame.maxSamples {
                        try await sendFrame(
                            Array(pendingSamples.prefix(AudioFrame.maxSamples)),
                            sessionID: sessionID,
                            sequence: &frameSequence,
                            through: sink,
                            queue: queue,
                            timestampSeconds: pendingStartSeconds,
                            onFrameTimestamp: onFrameTimestamp
                        )
                        if let frameStart = pendingStartSeconds {
                            pendingStartSeconds = frameStart + Double(AudioFrame.maxSamples) / Double(AudioFrame.sampleRate)
                        }
                        pendingSamples.removeFirst(AudioFrame.maxSamples)
                    }
                    try queue.complete(block)
                }

                guard !queue.shouldStopProcessing else { return }
                if let tail = try streamConverter?.finish() {
                    pendingSamples.append(contentsOf: tail)
                }
                guard !pendingSamples.isEmpty else { return }
                try await sendFrame(
                    pendingSamples,
                    sessionID: sessionID,
                    sequence: &frameSequence,
                    through: sink,
                    queue: queue,
                    timestampSeconds: pendingStartSeconds,
                    onFrameTimestamp: onFrameTimestamp
                )
            } catch let error as AudioCaptureError {
                queue.cancel()
                onFailure(error)
            } catch {
                queue.cancel()
                onFailure(.audioFrameSendFailed(error.localizedDescription))
            }
        }
    }

    private static func sendFrame(
        _ samples: [Float],
        sessionID: UUID,
        sequence: inout UInt64,
        through sink: AudioFrameSink,
        queue: AudioFrameQueue,
        timestampSeconds: Double?,
        onFrameTimestamp: FrameTimestampHandler?
    ) async throws {
        guard !queue.shouldStopProcessing else { return }
        let data: Data
        do {
            data = try AudioFrame(sessionID: sessionID, sequence: sequence, samples: samples).encodeData()
        } catch {
            throw AudioCaptureError.conversionFailed(error.localizedDescription)
        }
        if let timestampSeconds, let onFrameTimestamp {
            onFrameTimestamp(sequence, timestampSeconds)
        }
        do {
            try await sink(data)
        } catch {
            throw AudioCaptureError.audioFrameSendFailed(error.localizedDescription)
        }
        sequence += 1
    }
}

private struct AudioCaptureInputFormat: Equatable {
    let sampleRate: Double
    let channelCount: AVAudioChannelCount
    let commonFormat: AVAudioCommonFormat

    init(_ format: AVAudioFormat) {
        sampleRate = format.sampleRate
        channelCount = format.channelCount
        commonFormat = format.commonFormat
    }

    var isSupported: Bool {
        commonFormat == .pcmFormatFloat32 && channelCount > 0 && channelCount <= 32
            && sampleRate.isFinite && (8_000...384_000).contains(sampleRate)
    }
}

private final class AudioMeterGate: @unchecked Sendable {
    private let lock = NSLock()
    private var lastReportTime: TimeInterval = 0

    func shouldReport(now: TimeInterval) -> Bool {
        guard lock.try() else { return false }
        defer { lock.unlock() }
        guard now - lastReportTime >= 0.05 else { return false }
        lastReportTime = now
        return true
    }
}

final class AudioCaptureFailureBox: @unchecked Sendable {
    private let lock = NSLock()
    private var error: AudioCaptureError?
    private var suppressNewErrors = false
    private var hasRecordedError = false

    func recordFirst(_ error: AudioCaptureError) -> Bool {
        guard lock.try() else { return false }
        defer { lock.unlock() }
        guard !suppressNewErrors, !hasRecordedError else { return false }
        hasRecordedError = true
        self.error = error
        return true
    }

    func suppressFutureErrors() {
        lock.lock(); defer { lock.unlock() }
        suppressNewErrors = true
    }

    func take() -> AudioCaptureError? {
        lock.lock(); defer { lock.unlock() }
        defer { error = nil }
        return error
    }
}

/// Stop waits for a callback already copying its buffer, then prevents new callbacks
/// from racing queue.finish() or queue.cancel(). A callback never waits for this lock.
private final class AudioTapGate: @unchecked Sendable {
    enum Entry { case entered, inactive, busy }

    private let lock = NSLock()
    private var active = true

    func enter() -> Entry {
        guard lock.try() else { return .busy }
        guard active else {
            lock.unlock()
            return .inactive
        }
        return .entered
    }

    func leave() { lock.unlock() }

    func deactivate() {
        lock.lock()
        active = false
        lock.unlock()
    }
}
