import ScreenCaptureKit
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

    // A recording goes on when headphones or a monitor are connected or taken away.

    @MainActor
    func test_a_microphone_that_goes_away_is_replaced_and_its_frames_go_on_counting() async throws {
        var devices = [AudioInputDevice(id: "headset", name: "Headset")]
        let failures = MeetingCaptureFailureStore()
        var frames: [MeetingAudioFrame] = []
        let capture = makeCapture(failures: failures, devices: { devices }, onFrame: { frames.append($0) })
        var started: [AudioCapture] = []
        var requested: [String?] = []
        capture.startMicrophone = { fresh, _, device in started.append(fresh); requested.append(device) }

        try await capture.start(sources: ["microphone"], deviceID: "headset")
        try await send(to: started[0], sequence: 0)
        devices = []
        await started[0].reportFailure(.inputDeviceChanged, sessionID: UUID())

        XCTAssertEqual(requested, ["headset", nil])
        try await send(to: XCTUnwrap(started.last), sequence: 0)
        try await send(to: XCTUnwrap(started.last), sequence: 1)
        XCTAssertEqual(frames.map(\.sequence), [0, 1, 2])
        XCTAssertEqual(frames.map(\.timestampSeconds), frames.map(\.timestampSeconds).sorted())
        XCTAssertTrue(failures.values.isEmpty)
        await capture.cancel()
    }

    @MainActor
    func test_a_chosen_microphone_that_is_still_connected_is_started_again() async throws {
        let capture = makeCapture(devices: { [AudioInputDevice(id: "headset", name: "Headset")] })
        var started: [AudioCapture] = []
        var requested: [String?] = []
        capture.startMicrophone = { fresh, _, device in started.append(fresh); requested.append(device) }

        try await capture.start(sources: ["microphone"], deviceID: "headset")
        await started[0].reportFailure(.audioEngineFailed("format changed"), sessionID: UUID())

        XCTAssertEqual(requested, ["headset", "headset"])
        await capture.cancel()
    }

    @MainActor
    func test_a_microphone_that_cannot_start_again_is_reported_once_with_the_time_it_stopped() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        var started: [AudioCapture] = []
        var starts = 0
        capture.startMicrophone = { fresh, _, _ in
            starts += 1
            guard starts > 1 else { return started.append(fresh) }
            try await Task.sleep(nanoseconds: 50_000_000)
            throw AudioCaptureError.noInputAvailable
        }

        let before = ProcessInfo.processInfo.systemUptime
        try await capture.start(sources: ["microphone"], deviceID: nil)
        let stopped = ProcessInfo.processInfo.systemUptime
        await started[0].reportFailure(.inputDeviceChanged, sessionID: UUID())

        XCTAssertEqual(starts, 6)
        XCTAssertEqual(failures.values, ["microphone: \(AudioCaptureError.inputDeviceChanged.localizedDescription)"])
        XCTAssertLessThan(failures.times.first ?? .infinity, stopped - before + 0.1)
        await capture.cancel()
    }

    @MainActor
    func test_a_microphone_that_keeps_failing_is_given_up_after_five_starts() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        var started: [AudioCapture] = []
        capture.startMicrophone = { fresh, _, _ in started.append(fresh) }

        try await capture.start(sources: ["microphone"], deviceID: nil)
        for index in 0..<6 where index < started.count {
            await started[index].reportFailure(.inputDeviceChanged, sessionID: UUID())
        }

        XCTAssertEqual(started.count, 6)
        XCTAssertEqual(failures.values.count, 1)
        await capture.cancel()
    }

    @MainActor
    func test_nothing_is_started_again_after_stop() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        var started: [AudioCapture] = []
        capture.startMicrophone = { fresh, _, _ in started.append(fresh) }

        try await capture.start(sources: ["microphone"], deviceID: nil)
        await capture.stop()
        await started[0].reportFailure(.inputDeviceChanged, sessionID: UUID())

        XCTAssertEqual(started.count, 1)
        XCTAssertEqual(failures.values.count, 1)
    }

    @MainActor
    func test_stop_during_the_pause_before_a_new_start_starts_nothing() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        capture.restartPause = 200_000_000
        var started: [AudioCapture] = []
        capture.startMicrophone = { fresh, _, _ in started.append(fresh) }

        try await capture.start(sources: ["microphone"], deviceID: nil)
        let failed = started[0]
        let restart = Task { await failed.reportFailure(.inputDeviceChanged, sessionID: UUID()) }
        try await Task.sleep(nanoseconds: 20_000_000)
        await capture.stop()
        await restart.value

        XCTAssertEqual(started.count, 1)
        XCTAssertTrue(failures.values.isEmpty, "a late report could reach the next recording")
    }

    @MainActor
    func test_stop_during_a_new_start_leaves_no_capture_running() async throws {
        let capture = makeCapture()
        var first: AudioCapture?
        weak var fresh: AudioCapture?
        var starts = 0
        capture.startMicrophone = { [unowned capture] started, _, _ in
            starts += 1
            if starts == 1 {
                first = started
            } else {
                fresh = started
                await capture.stop()
            }
        }

        try await capture.start(sources: ["microphone"], deviceID: nil)
        await first?.reportFailure(.inputDeviceChanged, sessionID: UUID())

        XCTAssertEqual(starts, 2)
        XCTAssertNil(fresh, "the fresh capture is still held")
    }

    @MainActor
    func test_a_microphone_that_stops_while_system_audio_fails_to_start_does_not_end_the_recording() async throws {
        let capture = makeCapture()
        capture.restartPause = 500_000_000
        capture.systemAudioAllowed = { true }
        var started: [AudioCapture] = []
        capture.startMicrophone = { fresh, _, _ in started.append(fresh) }
        capture.startSystemAudio = { _ in
            let microphone = started[0]
            Task { await microphone.reportFailure(.inputDeviceChanged, sessionID: UUID()) }
            try await Task.sleep(nanoseconds: 20_000_000)
            throw MeetingAudioCaptureError.systemAudioUnavailable
        }

        let running = try await capture.start(sources: ["microphone", "system"], deviceID: nil)

        XCTAssertEqual(running, ["microphone"])
        await capture.cancel()
    }

    @MainActor
    func test_system_audio_that_stops_is_started_again_and_its_frames_go_on_counting() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        capture.systemAudioAllowed = { true }
        var started: [SystemAudioCapture] = []
        capture.startSystemAudio = { started.append($0) }

        try await capture.start(sources: ["system"], deviceID: nil)
        for sequence in 0..<3 {
            await started[0].onFrame(MeetingAudioFrame(
                sourceID: "system", sequence: sequence, timestampSeconds: Double(sequence),
                pcmFloat32: Data(count: 4), level: 0
            ))
        }
        await started[0].onFailure("the monitor is gone")

        XCTAssertEqual(started.map(\.sequence), [0, 3])
        XCTAssertTrue(failures.values.isEmpty)
        await capture.cancel()
    }

    @MainActor
    func test_sound_before_the_clock_of_a_restarted_source_carries_the_time_of_the_restart() async throws {
        let arrived = expectation(description: "the first second after the restart")
        var times: [Double] = []
        let capture = makeCapture(onFrame: { times.append($0.timestampSeconds); arrived.fulfill() })
        capture.systemAudioAllowed = { true }
        var started: [SystemAudioCapture] = []
        capture.startSystemAudio = { started.append($0) }

        try await capture.start(sources: ["system"], deviceID: nil)
        try await Task.sleep(nanoseconds: 50_000_000)
        await started[0].onFailure("the monitor is gone")
        let stream = unsafeBitCast(NSObject(), to: SCStream.self)
        started[1].stream(stream, didOutputSampleBuffer: try oneSecondOfSound(), of: .audio)
        await fulfillment(of: [arrived], timeout: 5)

        XCTAssertGreaterThan(times[0], 0.04, "0:00 lies before what is recorded already, and the recording refuses it")
        await capture.cancel()
    }

    private func oneSecondOfSound() throws -> CMSampleBuffer {
        let rate = AudioFrame.sampleRate
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(rate), channels: 1, interleaved: false))
        let sound = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate)))
        sound.frameLength = sound.frameCapacity
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(rate)), presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
        var buffer: CMSampleBuffer?
        XCTAssertEqual(CMSampleBufferCreate(
            allocator: nil, dataBuffer: nil, dataReady: false, makeDataReadyCallback: nil, refcon: nil,
            formatDescription: format.formatDescription, sampleCount: rate, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &buffer
        ), noErr)
        let filled = try XCTUnwrap(buffer)
        XCTAssertEqual(CMSampleBufferSetDataBufferFromAudioBufferList(
            filled, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, bufferList: sound.audioBufferList
        ), noErr)
        XCTAssertEqual(CMSampleBufferSetDataReady(filled), noErr)
        return filled
    }

    @MainActor
    func test_the_last_system_audio_is_kept_when_the_recording_stops() async throws {
        var frames: [MeetingAudioFrame] = []
        let capture = makeCapture(onFrame: { frames.append($0) })
        capture.systemAudioAllowed = { true }
        var started: [SystemAudioCapture] = []
        capture.startSystemAudio = { started.append($0) }

        try await capture.start(sources: ["system"], deviceID: nil)
        await capture.stop()
        // What SystemAudioCapture.stop() hands over last: the part of a second it still held.
        await started[0].onFrame(MeetingAudioFrame(
            sourceID: "system", sequence: 0, timestampSeconds: 0, pcmFloat32: Data(count: 4), level: 0
        ))

        XCTAssertEqual(frames.map(\.sequence), [0])
    }

    @MainActor
    func test_system_audio_is_not_started_again_when_macos_would_ask() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        capture.systemAudioAllowed = { false }
        var started: [SystemAudioCapture] = []
        capture.startSystemAudio = { started.append($0) }

        try await capture.start(sources: ["system"], deviceID: nil)
        await started[0].onFailure("gone")

        XCTAssertEqual(started.count, 1)
        XCTAssertEqual(failures.values, ["system: gone"])
        await capture.cancel()
    }

    @MainActor
    func test_system_audio_the_person_stopped_is_not_started_again() async throws {
        let failures = MeetingCaptureFailureStore()
        let capture = makeCapture(failures: failures)
        capture.systemAudioAllowed = { true }
        var started: [SystemAudioCapture] = []
        capture.startSystemAudio = { started.append($0) }

        try await capture.start(sources: ["system"], deviceID: nil)
        // The delegate does not look at the stream, and a real one would need the screen recording permission.
        let stream = unsafeBitCast(NSObject(), to: SCStream.self)
        withExtendedLifetime(stream) {
            started[0].stream(stream, didStopWithError: SCStreamError(.userStopped))
        }
        for _ in 0..<100 where failures.values.isEmpty { try await Task.sleep(nanoseconds: 10_000_000) }

        XCTAssertEqual(started.count, 1)
        XCTAssertEqual(failures.values.count, 1)
        await capture.cancel()
    }

    @MainActor
    private func send(to capture: AudioCapture, sequence: UInt64) async throws {
        try await capture.audioFrameSink(
            AudioFrame(sessionID: UUID(), sequence: sequence, samples: [0.1]).encodeData()
        )
    }

    @MainActor
    private func makeCapture(
        failures: MeetingCaptureFailureStore = MeetingCaptureFailureStore(),
        devices: @escaping () -> [AudioInputDevice] = { [] },
        onFrame: @escaping MeetingAudioCapture.FrameHandler = { _ in }
    ) -> MeetingAudioCapture {
        let capture = MeetingAudioCapture(
            permissionService: PermissionService(
                microphoneStatus: { .granted },
                accessibilityStatus: { .denied },
                inputMonitoringStatus: { .denied },
                microphoneRequester: { false },
                settingsOpener: { _ in },
                audioInputDevices: devices
            ),
            onFrame: onFrame,
            onMeter: { _, _ in },
            onFailure: { source, message, time in failures.append("\(source): \(message)", at: time) }
        )
        capture.restartPause = 0
        return capture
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
    private var timeStorage: [Double] = []

    var values: [String] {
        lock.lock(); defer { lock.unlock() }
        return storage
    }

    var times: [Double] {
        lock.lock(); defer { lock.unlock() }
        return timeStorage
    }

    func append(_ error: String, at time: Double = 0) {
        lock.lock(); defer { lock.unlock() }
        storage.append(error)
        timeStorage.append(time)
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
