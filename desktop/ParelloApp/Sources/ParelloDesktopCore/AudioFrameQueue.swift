import AVFoundation
import Foundation

/// A bounded single-producer/single-consumer PCM ring.
/// The AVAudioEngine callback only copies into storage allocated at initialization;
/// block materialization and validation happen on the worker thread.
public final class AudioFrameQueue: @unchecked Sendable {
    public static let maxQueuedSamples = AudioBudget.maxQueuedSamples
    public static let maxSessionSamples = AudioBudget.maxSessionSamples
    public static let maxQueuedBytes = 8 * 1_024 * 1_024

    private static let maxDescriptors = 2_048

    private enum State { case accepting, finished, cancelled, failed }

    private struct Entry {
        let sequence: UInt64
        let sampleCount: Int
        let channels: Int
        let sourceRate: Double
        let budgetSampleCount: Int
        let hostTime: UInt64?
    }

    public let sessionID: UUID
    private let maxPendingSamples: Int
    private let maxAcceptedSamples: Int?
    private let maxRawSamples: Int
    private let lock = NSLock()
    private let available = DispatchSemaphore(value: 0)
    private let rawStorage: UnsafeMutablePointer<Float>
    private var descriptors: [Entry?] = [Entry?](repeating: nil, count: maxDescriptors)
    private var rawRead = 0
    private var rawWrite = 0
    private var rawUsed = 0
    private var descriptorRead = 0
    private var descriptorWrite = 0
    private var descriptorCount = 0
    private var inFlight: (sequence: UInt64, sampleCount: Int, budgetSampleCount: Int)?
    private var pendingSamples = 0
    private var acceptedSamples = 0
    private var expectedSequence: UInt64 = 0
    private var state: State = .accepting

    public var queuedSamples: Int {
        lock.lock(); defer { lock.unlock() }
        return pendingSamples
    }

    public var queuedBytes: Int {
        lock.lock(); defer { lock.unlock() }
        return rawUsed * MemoryLayout<Float>.size
    }

    public var acceptedSampleCount: Int {
        lock.lock(); defer { lock.unlock() }
        return acceptedSamples
    }

    public init(
        sessionID: UUID,
        maxQueuedSamples: Int = AudioFrameQueue.maxQueuedSamples,
        maxSessionSamples: Int? = AudioFrameQueue.maxSessionSamples,
        maxQueuedBytes: Int = AudioFrameQueue.maxQueuedBytes
    ) {
        self.sessionID = sessionID
        maxPendingSamples = maxQueuedSamples
        maxAcceptedSamples = maxSessionSamples
        maxRawSamples = max(1, maxQueuedBytes / MemoryLayout<Float>.size)
        let storage = UnsafeMutablePointer<Float>.allocate(capacity: maxRawSamples)
        storage.initialize(repeating: 0, count: maxRawSamples)
        rawStorage = storage
    }

    deinit {
        rawStorage.deinitialize(count: maxRawSamples)
        rawStorage.deallocate()
    }

    /// Copies an AVAudioEngine tap buffer without allocating or scanning sample data.
    /// This method is safe for the real-time producer path; it never waits for the consumer.
    public func capture(buffer: AVAudioPCMBuffer, hostTime: UInt64? = nil) throws {
        guard lock.try() else {
            throw DictationProtocolError("audio_queue_busy", "Audio capture queue could not accept a buffer without blocking")
        }
        defer { lock.unlock() }
        try ensureAcceptingLocked()

        let frameCount = Int(buffer.frameLength)
        if frameCount == 0 { return }
        let channels = Int(buffer.format.channelCount)
        let sourceRate = buffer.format.sampleRate
        guard (1...32).contains(channels),
              sourceRate.isFinite, (8_000...384_000).contains(sourceRate),
              buffer.stride > 0 else {
            throw unsupportedFormatError(for: buffer)
        }
        guard frameCount <= Int.max / channels else {
            throw PCMConverterError.unsupportedFormat
        }
        let sampleCount = frameCount * channels
        let budgetCount = Self.canonicalBudgetCount(frameCount: frameCount, sourceRate: sourceRate)
        try checkCapacityLocked(sampleCount: sampleCount, budgetCount: budgetCount)

        let stride = Int(buffer.stride)
        switch buffer.format.commonFormat {
        case .pcmFormatFloat32:
            guard let planes = buffer.floatChannelData else {
                throw unsupportedFormatError(for: buffer)
            }
            for frame in 0..<frameCount {
                let frameOffset = frame * channels
                for channel in 0..<channels {
                    let sourceIndex = frame * stride
                    rawStorage[(rawWrite + frameOffset + channel) % maxRawSamples] = planes[channel][sourceIndex]
                }
            }
        case .pcmFormatInt16:
            guard let planes = buffer.int16ChannelData else {
                throw unsupportedFormatError(for: buffer)
            }
            let scale: Float = 1.0 / 32_768.0
            for frame in 0..<frameCount {
                let frameOffset = frame * channels
                for channel in 0..<channels {
                    let sourceIndex = frame * stride
                    rawStorage[(rawWrite + frameOffset + channel) % maxRawSamples] = Float(planes[channel][sourceIndex]) * scale
                }
            }
        default:
            throw unsupportedFormatError(for: buffer)
        }
        acceptLocked(sampleCount: sampleCount, channels: channels, sourceRate: sourceRate,
                     budgetCount: budgetCount, hostTime: hostTime)
    }

    private func unsupportedFormatError(for buffer: AVAudioPCMBuffer) -> DictationProtocolError {
        let format = buffer.format
        return DictationProtocolError(
            "audio_format_unsupported",
            "Microphone buffer format is unsupported (format=\(format.commonFormat.rawValue), " +
                "channels=\(format.channelCount), rate=\(format.sampleRate), " +
                "interleaved=\(format.isInterleaved), stride=\(buffer.stride))."
        )
    }

    /// Fixture/test entry point. Production capture uses `capture(buffer:)` to avoid
    /// allocating an intermediate array on AVAudioEngine's callback.
    public func capture(samples: [Float], channels: Int, sourceRate: Double) throws {
        guard (1...32).contains(channels) else { throw PCMConverterError.invalidChannelCount }
        guard sourceRate.isFinite, (8_000...384_000).contains(sourceRate) else {
            throw PCMConverterError.invalidSampleRate
        }
        guard !samples.isEmpty, samples.count.isMultiple(of: channels) else {
            throw PCMConverterError.incompleteInterleavedSamples
        }
        guard samples.allSatisfy(\.isFinite) else { throw PCMConverterError.nonFiniteSample }
        guard lock.try() else {
            throw DictationProtocolError("audio_queue_busy", "Audio capture queue could not accept a buffer without blocking")
        }
        defer { lock.unlock() }
        try ensureAcceptingLocked()
        let budgetCount = Self.canonicalBudgetCount(frameCount: samples.count / channels, sourceRate: sourceRate)
        try checkCapacityLocked(sampleCount: samples.count, budgetCount: budgetCount)
        for (index, sample) in samples.enumerated() {
            rawStorage[(rawWrite + index) % maxRawSamples] = sample
        }
        acceptLocked(sampleCount: samples.count, channels: channels, sourceRate: sourceRate, budgetCount: budgetCount)
    }

    public func enqueue(_ block: CapturedAudioBlock) throws {
        guard lock.try() else {
            throw DictationProtocolError("audio_queue_busy", "Audio capture queue could not accept a buffer without blocking")
        }
        defer { lock.unlock() }
        try ensureAcceptingLocked()
        try validateIdentityLocked(block)
        try checkCapacityLocked(sampleCount: block.samples.count, budgetCount: block.budgetSampleCount)
        for (index, sample) in block.samples.enumerated() {
            rawStorage[(rawWrite + index) % maxRawSamples] = sample
        }
        acceptLocked(
            sampleCount: block.samples.count,
            channels: block.channels,
            sourceRate: block.sourceRate,
            budgetCount: block.budgetSampleCount,
            hostTime: block.hostTime
        )
    }

    private func ensureAcceptingLocked() throws {
        guard case .accepting = state else {
            throw DictationProtocolError("audio_stream_stopped", "Audio was rejected after the capture queue stopped")
        }
    }

    private func validateIdentityLocked(_ block: CapturedAudioBlock) throws {
        guard block.sessionID == sessionID else {
            throw DictationProtocolError("audio_session_mismatch", "Audio block belongs to a different dictation session")
        }
        guard block.sequence == expectedSequence,
              block.sequence <= DictationProtocolConstants.maxSequence else {
            throw DictationProtocolError("non_monotonic_sequence", "Audio block sequence must increase from zero by one")
        }
    }

    private func checkCapacityLocked(sampleCount: Int, budgetCount: Int) throws {
        guard sampleCount > 0, sampleCount <= maxRawSamples,
              rawUsed <= maxRawSamples - sampleCount else {
            state = .failed
            available.signal()
            throw DictationProtocolError("audio_queue_memory_limit", "Audio queue exceeded its raw memory limit; stop the session")
        }
        guard descriptorCount < Self.maxDescriptors else {
            state = .failed
            available.signal()
            throw DictationProtocolError("audio_queue_overflow", "Audio queue contains too many pending buffers; stop the session")
        }
        if let maxAcceptedSamples,
           (budgetCount > maxAcceptedSamples || acceptedSamples > maxAcceptedSamples - budgetCount) {
            // No failure: what was accepted until now is still delivered.
            throw DictationProtocolError("session_audio_limit", "Dictation sessions are limited to 120 seconds")
        }
        guard budgetCount <= maxPendingSamples,
              pendingSamples <= maxPendingSamples - budgetCount else {
            state = .failed
            available.signal()
            throw DictationProtocolError("audio_queue_overflow", "Audio queue exceeded five seconds; stop the session")
        }
    }

    private func acceptLocked(sampleCount: Int, channels: Int, sourceRate: Double, budgetCount: Int,
                              hostTime: UInt64? = nil) {
        descriptors[descriptorWrite] = Entry(
            sequence: expectedSequence,
            sampleCount: sampleCount,
            channels: channels,
            sourceRate: sourceRate,
            budgetSampleCount: budgetCount,
            hostTime: hostTime
        )
        descriptorWrite = (descriptorWrite + 1) % Self.maxDescriptors
        descriptorCount += 1
        rawWrite = (rawWrite + sampleCount) % maxRawSamples
        rawUsed += sampleCount
        pendingSamples += budgetCount
        let (newAcceptedSamples, overflow) = acceptedSamples.addingReportingOverflow(budgetCount)
        acceptedSamples = overflow ? Int.max : newAcceptedSamples
        expectedSequence += 1
        available.signal()
    }

    /// Blocks only the non-real-time consumer. It copies queue storage into a worker-owned block.
    public func next() -> CapturedAudioBlock? {
        available.wait()
        lock.lock()
        switch state {
        case .cancelled, .failed:
            lock.unlock()
            return nil
        case .accepting, .finished: break
        }
        guard inFlight == nil, descriptorCount > 0,
              let entry = descriptors[descriptorRead] else {
            lock.unlock()
            return nil
        }
        descriptors[descriptorRead] = nil
        descriptorRead = (descriptorRead + 1) % Self.maxDescriptors
        descriptorCount -= 1
        inFlight = (entry.sequence, entry.sampleCount, entry.budgetSampleCount)
        let startOffset = rawRead
        lock.unlock()

        let samples = [Float](unsafeUninitializedCapacity: entry.sampleCount) { buffer, initializedCount in
            for index in 0..<entry.sampleCount {
                buffer[index] = rawStorage[(startOffset + index) % maxRawSamples]
            }
            initializedCount = entry.sampleCount
        }
        return CapturedAudioBlock(
            verifiedSessionID: sessionID,
            sequence: entry.sequence,
            samples: samples,
            channels: entry.channels,
            sourceRate: entry.sourceRate,
            hostTime: entry.hostTime
        )
    }

    public func complete(_ block: CapturedAudioBlock) throws {
        lock.lock(); defer { lock.unlock() }
        if case .cancelled = state { return }
        if case .failed = state { return }
        guard inFlight?.sequence == block.sequence,
              block.sessionID == sessionID,
              inFlight?.sampleCount == block.samples.count else {
            throw DictationProtocolError("invalid_audio_release", "Completed audio does not match the in-flight block")
        }
        guard let inFlight else { return }
        rawRead = (rawRead + inFlight.sampleCount) % maxRawSamples
        rawUsed -= inFlight.sampleCount
        pendingSamples -= inFlight.budgetSampleCount
        self.inFlight = nil
    }

    public func finish() {
        lock.lock(); defer { lock.unlock() }
        guard case .accepting = state else { return }
        state = .finished
        available.signal()
    }

    public func cancel() {
        lock.lock(); defer { lock.unlock() }
        guard case .cancelled = state else {
            state = .cancelled
            descriptorRead = 0
            descriptorWrite = 0
            descriptorCount = 0
            inFlight = nil
            rawRead = 0
            rawWrite = 0
            rawUsed = 0
            pendingSamples = 0
            available.signal()
            return
        }
    }

    public var isCancelled: Bool {
        lock.lock(); defer { lock.unlock() }
        if case .cancelled = state { return true }
        return false
    }

    public var shouldStopProcessing: Bool {
        lock.lock(); defer { lock.unlock() }
        switch state {
        case .cancelled, .failed: return true
        case .accepting, .finished: return false
        }
    }

    private static func canonicalBudgetCount(frameCount: Int, sourceRate: Double) -> Int {
        max(1, Int(ceil(Double(frameCount) * Double(AudioFrame.sampleRate) / sourceRate)))
    }
}

public struct CapturedAudioBlock: Equatable, Sendable {
    public let sessionID: UUID
    public let sequence: UInt64
    public let samples: [Float]
    public let channels: Int
    public let sourceRate: Double
    public let hostTime: UInt64?

    public var frameCount: Int { samples.count / channels }

    public var budgetSampleCount: Int {
        max(1, Int(ceil(Double(frameCount) * Double(AudioFrame.sampleRate) / sourceRate)))
    }

    public init(
        sessionID: UUID,
        sequence: UInt64,
        samples: [Float],
        channels: Int,
        sourceRate: Double,
        hostTime: UInt64? = nil
    ) throws {
        guard (1...32).contains(channels) else { throw PCMConverterError.invalidChannelCount }
        guard sourceRate.isFinite, (8_000...384_000).contains(sourceRate) else {
            throw PCMConverterError.invalidSampleRate
        }
        guard !samples.isEmpty, samples.count.isMultiple(of: channels) else {
            throw PCMConverterError.incompleteInterleavedSamples
        }
        guard samples.allSatisfy(\.isFinite) else { throw PCMConverterError.nonFiniteSample }
        self.init(
            verifiedSessionID: sessionID,
            sequence: sequence,
            samples: samples,
            channels: channels,
            sourceRate: sourceRate,
            hostTime: hostTime
        )
    }

    fileprivate init(
        verifiedSessionID sessionID: UUID,
        sequence: UInt64,
        samples: [Float],
        channels: Int,
        sourceRate: Double,
        hostTime: UInt64?
    ) {
        self.sessionID = sessionID
        self.sequence = sequence
        self.samples = samples
        self.channels = channels
        self.sourceRate = sourceRate
        self.hostTime = hostTime
    }
}
