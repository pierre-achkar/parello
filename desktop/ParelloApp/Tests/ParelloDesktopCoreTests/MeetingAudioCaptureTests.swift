import XCTest
@testable import ParelloDesktopCore

final class MeetingAudioCaptureTests: XCTestCase {
    @MainActor
    func test_meeting_policy_sends_more_than_two_minutes_through_the_native_capture_worker() async throws {
        let sessionID = UUID()
        let output = MeetingAudioFrameStore()
        let processed = ProcessedFrameCounter()
        let failures = MeetingCaptureFailureStore()
        let capture = AudioCapture(
            backendIsReady: { true },
            audioFrameSink: { _ in },
            durationPolicy: MeetingAudioCapture.microphoneDurationPolicy
        )
        let queue = capture.makeAudioFrameQueue(sessionID: sessionID)
        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { data in
                output.append(data)
                await processed.record()
            },
            onFailure: { failures.append($0.localizedDescription) }
        )
        let oneSecond = [Float](repeating: 0.1, count: AudioFrame.sampleRate)

        for second in 1...121 {
            try queue.capture(samples: oneSecond, channels: 1, sourceRate: Double(AudioFrame.sampleRate))
            await processed.wait(until: second)
        }
        queue.finish()
        await worker.value

        XCTAssertTrue(failures.values.isEmpty)
        XCTAssertEqual(output.values.count, 121)
        XCTAssertEqual(queue.acceptedSampleCount, 121 * AudioFrame.sampleRate)
        XCTAssertEqual(queue.queuedSamples, 0)
    }

    @MainActor
    func test_meeting_policy_still_enforces_the_five_second_pending_audio_bound() throws {
        let capture = AudioCapture(
            backendIsReady: { true },
            audioFrameSink: { _ in },
            durationPolicy: MeetingAudioCapture.microphoneDurationPolicy
        )
        let queue = capture.makeAudioFrameQueue(sessionID: UUID())
        let oneSecond = [Float](repeating: 0.1, count: AudioFrame.sampleRate)

        for _ in 0..<5 {
            try queue.capture(samples: oneSecond, channels: 1, sourceRate: Double(AudioFrame.sampleRate))
        }
        XCTAssertThrowsError(
            try queue.capture(samples: oneSecond, channels: 1, sourceRate: Double(AudioFrame.sampleRate))
        ) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "audio_queue_overflow")
        }
        XCTAssertEqual(queue.queuedSamples, AudioFrameQueue.maxQueuedSamples)
    }

    @MainActor
    func test_normal_stop_does_not_drop_a_pending_microphone_failure() async {
        let failures = MeetingCaptureFailureStore()
        let capture = MeetingAudioCapture(
            onFrame: { _ in },
            onMeter: { _, _ in },
            onFailure: { source, message, _ in failures.append("\(source): \(message)") }
        )

        await capture.stop()
        await capture.reportFailure("microphone", "The microphone changed during recording.", at: 1)

        XCTAssertEqual(failures.values, ["microphone: The microphone changed during recording."])
    }

    @MainActor
    func test_both_sides_without_system_audio_record_the_microphone_alone_without_echo_reduction() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        var echoReduction: [Bool] = []
        weak var microphone: AudioCapture?
        capture.systemAudioAllowed = { false }
        capture.startMicrophone = { started, _, _ in
            echoReduction.append(started.voiceProcessingEnabled)
            microphone = started
        }
        capture.startSystemAudio = { _ in throw MeetingAudioCaptureError.systemAudioUnavailable }

        let running = try await capture.start(sources: ["microphone", "system"], deviceID: nil)

        XCTAssertEqual(running, ["microphone"])
        XCTAssertEqual(echoReduction, [false])
        XCTAssertNotNil(microphone, "the microphone capture is still held")
        await capture.stop()
        XCTAssertTrue(failures.values.isEmpty)
    }

    @MainActor
    func test_both_sides_with_system_audio_allowed_run_both_with_echo_reduction() async throws {
        let capture = makeCapture()
        var echoReduction: [Bool] = []
        capture.systemAudioAllowed = { true }
        capture.startMicrophone = { started, _, _ in echoReduction.append(started.voiceProcessingEnabled) }
        capture.startSystemAudio = { _ in }

        let running = try await capture.start(sources: ["microphone", "system"], deviceID: nil)

        XCTAssertEqual(running, ["microphone", "system"])
        XCTAssertEqual(echoReduction, [true])
        await capture.cancel()
    }

    @MainActor
    func test_system_audio_alone_that_cannot_start_still_fails() async {
        let capture = makeCapture()
        capture.systemAudioAllowed = { false }
        capture.startMicrophone = { _, _, _ in XCTFail("no microphone was asked for") }
        capture.startSystemAudio = { _ in throw MeetingAudioCaptureError.systemAudioUnavailable }

        do {
            try await capture.start(sources: ["system"], deviceID: nil)
            XCTFail("there is nothing left to record")
        } catch {
            guard case MeetingAudioCaptureError.systemAudioUnavailable = error else { return XCTFail("\(error)") }
        }
        await capture.cancel()
    }

    @MainActor
    private func makeCapture(failures: MeetingCaptureFailureStore = MeetingCaptureFailureStore()) -> MeetingAudioCapture {
        MeetingAudioCapture(
            permissionService: PermissionService(
                microphoneStatus: { .granted },
                accessibilityStatus: { .denied },
                inputMonitoringStatus: { .denied },
                microphoneRequester: { false },
                settingsOpener: { _ in }
            ),
            onFrame: { _ in },
            onMeter: { _, _ in },
            onFailure: { source, message, _ in failures.append("\(source): \(message)") }
        )
    }

    func test_chunker_emits_bounded_frames_and_flushes_final_tail() {
        var chunker = MeetingPCMChunker(chunkSize: 4)

        XCTAssertEqual(chunker.append([1, 2, 3]), [])
        XCTAssertEqual(chunker.append([4, 5, 6]), [[1, 2, 3, 4]])
        XCTAssertEqual(chunker.finish(), [5, 6])
        XCTAssertNil(chunker.finish())
    }

    func test_microphone_and_system_chunks_share_session_relative_offsets() {
        let microphoneStart = MeetingAudioTimeline.timestamp(startOffsetSeconds: 0.12, sequence: 0)
        let systemStart = MeetingAudioTimeline.timestamp(startOffsetSeconds: 0.38, sequence: 0)
        let microphoneSecondChunk = MeetingAudioTimeline.timestamp(startOffsetSeconds: 0.12, sequence: 1)

        XCTAssertEqual(microphoneStart, 0.12, accuracy: 0.000_001)
        XCTAssertEqual(systemStart, 0.38, accuracy: 0.000_001)
        XCTAssertEqual(microphoneSecondChunk, 1.12, accuracy: 0.000_001)
        XCTAssertGreaterThan(systemStart, microphoneStart)
    }

    func test_timed_chunker_uses_observed_source_clock_for_full_chunk_and_tail() {
        var chunker = MeetingPCMChunker(chunkSize: 4, sampleRate: 4)

        let full = chunker.appendTimed([1, 2, 3, 4, 5, 6], inputEndTimestampSeconds: 1.5)
        let tail = chunker.finishTimed(inputEndTimestampSeconds: 1.5)

        XCTAssertEqual(full.map(\.samples), [[1, 2, 3, 4]])
        XCTAssertEqual(full.first?.timestampSeconds ?? -1, 0, accuracy: 0.000_001)
        XCTAssertEqual(tail?.samples, [5, 6])
        XCTAssertEqual(tail?.timestampSeconds ?? -1, 1, accuracy: 0.000_001)
    }
}

private final class MeetingAudioFrameStore: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Data] = []

    var values: [Data] {
        lock.lock(); defer { lock.unlock() }
        return storage
    }

    func append(_ data: Data) {
        lock.lock(); defer { lock.unlock() }
        storage.append(data)
    }
}

private final class MeetingCaptureFailureStore: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String] = []

    var values: [String] {
        lock.lock(); defer { lock.unlock() }
        return storage
    }

    func append(_ error: String) {
        lock.lock(); defer { lock.unlock() }
        storage.append(error)
    }
}

private actor ProcessedFrameCounter {
    private var count = 0
    private var waiters: [(Int, CheckedContinuation<Void, Never>)] = []

    func record() {
        count += 1
        let ready = waiters.filter { $0.0 <= count }
        waiters.removeAll { $0.0 <= count }
        for (_, waiter) in ready { waiter.resume() }
    }

    func wait(until target: Int) async {
        guard count < target else { return }
        await withCheckedContinuation { waiters.append((target, $0)) }
    }
}
