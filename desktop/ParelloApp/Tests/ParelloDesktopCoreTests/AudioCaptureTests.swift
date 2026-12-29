import AVFoundation
import XCTest
@testable import ParelloDesktopCore

final class AudioCaptureTests: XCTestCase {
    private let sessionID = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!

    @MainActor
    func test_capture_resolves_saved_stable_device_identifier_to_current_system_id() throws {
        let selected = AudioInputDevice(id: "core-audio-uid://nothing-ear", name: "Nothing Ear", systemID: 42)
        let other = AudioInputDevice(id: "core-audio-uid://built-in", name: "MacBook Pro Microphone", systemID: 17)

        let systemID = try AudioCapture.systemDeviceID(for: selected.id, among: [other, selected])

        XCTAssertEqual(systemID, 42)
    }

    @MainActor
    func test_capture_rejects_a_stale_stable_device_identifier() {
        XCTAssertThrowsError(try AudioCapture.systemDeviceID(for: "removed-device", among: [])) { error in
            XCTAssertEqual(error as? AudioCaptureError, .invalidDeviceIdentifier)
        }
    }

    func test_capture_lifecycle_keeps_a_replacement_session_from_a_stale_finalizer() {
        let firstSession = UUID(uuidString: "00000000-0000-0000-0000-000000000010")!
        let secondSession = UUID(uuidString: "00000000-0000-0000-0000-000000000020")!
        var lifecycle = AudioCaptureLifecycle()

        XCTAssertTrue(lifecycle.begin(firstSession))
        XCTAssertTrue(lifecycle.beginStopping(firstSession))
        XCTAssertTrue(lifecycle.beginStopping(firstSession), "Concurrent stop and cancel share this session's finalization")
        XCTAssertTrue(lifecycle.finish(firstSession))
        XCTAssertTrue(lifecycle.begin(secondSession))

        XCTAssertFalse(lifecycle.finish(firstSession), "A stale stop must not clear the replacement session")
        XCTAssertEqual(lifecycle.sessionID, secondSession)
        XCTAssertFalse(lifecycle.canStart)
    }

    func test_engine_configuration_change_can_restart_while_selected_microphone_is_available() {
        var recovery = AudioCaptureConfigurationRecovery()

        XCTAssertTrue(recovery.begin(selectedMicrophoneAvailable: true))
        XCTAssertEqual(recovery.attempts, 1)
    }

    func test_engine_configuration_recovery_stops_when_selected_microphone_disappears() {
        var recovery = AudioCaptureConfigurationRecovery()

        XCTAssertFalse(recovery.begin(selectedMicrophoneAvailable: false))
        XCTAssertEqual(recovery.attempts, 0)
    }

    func test_engine_configuration_recovery_is_bounded() {
        var recovery = AudioCaptureConfigurationRecovery()

        XCTAssertTrue(recovery.begin(selectedMicrophoneAvailable: true))
        XCTAssertTrue(recovery.begin(selectedMicrophoneAvailable: true))
        XCTAssertFalse(recovery.begin(selectedMicrophoneAvailable: true))
        XCTAssertEqual(recovery.attempts, 2)
    }

    @MainActor
    func test_voice_processing_uses_minimum_other_audio_ducking() {
        let configuration = AudioCapture.voiceProcessingDuckingConfiguration

        XCTAssertFalse(configuration.enableAdvancedDucking.boolValue)
        XCTAssertEqual(configuration.duckingLevel, .min)
    }

    func test_capture_failure_box_latches_only_the_first_error_for_a_session() {
        let box = AudioCaptureFailureBox()

        XCTAssertTrue(box.recordFirst(.unsupportedInputFormat))
        XCTAssertFalse(box.recordFirst(.inputDeviceChanged))
        XCTAssertEqual(box.take(), .unsupportedInputFormat)
        XCTAssertFalse(box.recordFirst(.inputDeviceChanged), "Taking the error must not re-arm callback notification")
    }

    @MainActor
    func test_stop_waits_for_an_in_flight_failure_report() async {
        let callbackEntered = AsyncLatch()
        let releaseCallback = AsyncLatch()
        let stopStarted = AsyncLatch()
        let stopFinished = AsyncLatch()
        let capture = AudioCapture(
            backendIsReady: { true },
            audioFrameSink: { _ in },
            onError: { _ in
                await callbackEntered.signal()
                await releaseCallback.wait()
            }
        )
        let failureTask = Task {
            await capture.reportFailure(.inputDeviceChanged, sessionID: sessionID)
        }
        capture.failureTask = failureTask
        await callbackEntered.wait()

        let stopTask = Task {
            await stopStarted.signal()
            await capture.stop()
            await stopFinished.signal()
        }
        await stopStarted.wait()
        let stoppedBeforeReportCompleted = await stopFinished.isSignaled()
        XCTAssertFalse(stoppedBeforeReportCompleted, "Stop must wait for the failure report to finish")

        await releaseCallback.signal()
        await stopTask.value
        let stoppedAfterReportCompleted = await stopFinished.isSignaled()
        XCTAssertTrue(stoppedAfterReportCompleted)
    }

    func test_stereo_48khz_converts_to_mono_16khz_with_expected_duration() throws {
        let input = [Float](repeating: 0.25, count: 48_000 * 2)

        let output = try PCMConverter.convert(samples: input, channels: 2, sourceRate: 48_000)

        XCTAssertLessThanOrEqual(abs(output.count - 16_000), 2)
        XCTAssertTrue(output.allSatisfy { $0.isFinite && abs($0) <= 1 })
        XCTAssertEqual(output.reduce(0, +) / Float(output.count), 0.25, accuracy: 0.002)
    }

    func test_mono_44_1khz_converts_to_mono_16khz_with_expected_duration() throws {
        let input = [Float](repeating: -0.4, count: 44_100)

        let output = try PCMConverter.convert(samples: input, channels: 1, sourceRate: 44_100)

        XCTAssertLessThanOrEqual(abs(output.count - 16_000), 2)
        XCTAssertTrue(output.allSatisfy { $0.isFinite && abs($0) <= 1 })
        XCTAssertEqual(output.reduce(0, +) / Float(output.count), -0.4, accuracy: 0.002)
    }

    func test_converter_rejects_invalid_layout_rate_and_nonfinite_samples() {
        XCTAssertThrowsError(try PCMConverter.convert(samples: [0.1], channels: 0, sourceRate: 48_000))
        XCTAssertThrowsError(try PCMConverter.convert(samples: [0.1], channels: 2, sourceRate: 48_000))
        XCTAssertThrowsError(try PCMConverter.convert(samples: [0.1], channels: 1, sourceRate: .nan))
        XCTAssertThrowsError(try PCMConverter.convert(samples: [.infinity], channels: 1, sourceRate: 48_000))
    }

    func test_audio_tap_copy_reads_interleaved_channel_stride_correctly() throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            channels: 2,
            interleaved: true
        ))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3))
        buffer.frameLength = 3
        let expected: [Float] = [0.1, -0.2, 0.3, -0.4, 0.5, -0.6]
        let planes = try XCTUnwrap(buffer.floatChannelData)
        for frame in 0..<3 {
            for channel in 0..<2 {
                planes[channel][frame * buffer.stride] = expected[frame * 2 + channel]
            }
        }

        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedBytes: 128)
        try queue.capture(buffer: buffer, hostTime: 42)
        queue.finish()
        let block = try XCTUnwrap(queue.next())

        XCTAssertEqual(block.samples, expected)
        XCTAssertEqual(block.hostTime, 42)
        try queue.complete(block)
        XCTAssertNil(queue.next())
    }

    func test_audio_tap_copy_normalizes_interleaved_int16_samples() throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 48_000,
            channels: 2,
            interleaved: true
        ))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3))
        buffer.frameLength = 3
        let expectedInt16: [Int16] = [8_192, -8_192, 16_384, -16_384, 32_767, -32_768]
        let channels = try XCTUnwrap(buffer.int16ChannelData)
        for frame in 0..<3 {
            for channel in 0..<2 {
                channels[channel][frame * buffer.stride] = expectedInt16[frame * 2 + channel]
            }
        }

        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedBytes: 128)
        try queue.capture(buffer: buffer)
        queue.finish()
        let block = try XCTUnwrap(queue.next())
        let expected = expectedInt16.map { Float($0) / 32_768 }

        XCTAssertEqual(block.samples, expected)
        try queue.complete(block)
        XCTAssertNil(queue.next())
    }

    func test_audio_tap_rejection_reports_the_unsupported_buffer_format() throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatInt32,
            sampleRate: 48_000,
            channels: 1,
            interleaved: false
        ))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1))
        buffer.frameLength = 1
        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedBytes: 128)

        XCTAssertThrowsError(try queue.capture(buffer: buffer)) { error in
            let diagnostic = error as? DictationProtocolError
            XCTAssertEqual(diagnostic?.code, "audio_format_unsupported")
            XCTAssertTrue(diagnostic?.message.contains("format=\(format.commonFormat.rawValue)") == true)
            XCTAssertTrue(diagnostic?.message.contains("channels=1") == true)
            XCTAssertTrue(diagnostic?.message.contains("rate=48000") == true)
        }
    }

    func test_converter_keeps_duration_across_repeated_short_microphone_buffers() throws {
        let oneTapBuffer = [Float](repeating: 0.125, count: 1_024 * 2)
        let converter = try PCMStreamConverter(channels: 2, sourceRate: 48_000)
        var convertedCount = 0

        for _ in 0..<47 {
            convertedCount += try converter.convert(samples: oneTapBuffer).count
        }
        convertedCount += try converter.finish().count

        XCTAssertLessThanOrEqual(abs(convertedCount - 16_043), 2)
    }

    func test_converter_preserves_audio_from_unlabeled_nine_channel_input() throws {
        let converter = try PCMStreamConverter(channels: 9, sourceRate: 48_000)
        var input = [Float](repeating: 0, count: 48_000 * 9)
        for frame in 0..<48_000 {
            input[frame * 9] = 0.1 * sin(2 * Float.pi * 440 * Float(frame) / 48_000)
        }

        let output = try converter.convert(samples: input) + converter.finish()
        let rms = sqrt(output.reduce(Float.zero) { $0 + $1 * $1 } / Float(output.count))

        XCTAssertLessThanOrEqual(abs(output.count - 16_000), 2)
        XCTAssertGreaterThan(rms, 0.05, "The selected discrete microphone channel must survive conversion")
    }

    func test_encoded_audio_frame_round_trips_with_little_endian_protocol_layout() throws {
        let frame = AudioFrame(sessionID: sessionID, sequence: 7, samples: [0.25, -0.5])

        let decoded = try AudioFrame.decode(frame.encodeData())

        XCTAssertEqual(decoded, frame)
    }

    @MainActor
    func test_worker_sends_one_binary_final_short_frame_when_capture_finishes() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let output = AudioFrameStore()
        let tapBuffer = [Float](repeating: 0.2, count: 1_024 * 2)
        for _ in 0..<47 {
            try queue.capture(samples: tapBuffer, channels: 2, sourceRate: 48_000)
        }
        queue.finish()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { data in output.append(data) },
            onFailure: { error in XCTFail("Unexpected stream failure: \(error)") }
        )
        await worker.value

        let frames = try output.values.map(AudioFrame.decode)
        XCTAssertEqual(frames.map(\.sequence), [0, 1])
        XCTAssertTrue(frames.allSatisfy { $0.sessionID == sessionID })
        XCTAssertEqual(frames.map { $0.samples.count }, [16_000, 43])
        XCTAssertEqual(frames[0].samples.reduce(0, +) / Float(frames[0].samples.count), 0.2, accuracy: 0.002)
    }

    @MainActor
    func test_worker_reports_frame_start_from_captured_host_time() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let timestamps = AudioFrameTimestampStore()
        let origin = AVAudioTime.hostTime(forSeconds: 100)
        let frameTime = AVAudioTime.hostTime(forSeconds: 100.375)
        try queue.enqueue(try CapturedAudioBlock(
            sessionID: sessionID, sequence: 0,
            samples: [Float](repeating: 0.1, count: 16_000), channels: 1,
            sourceRate: 16_000, hostTime: frameTime
        ))
        queue.finish()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { _ in },
            onFailure: { XCTFail("Unexpected stream failure: \($0)") },
            timestampOriginHostTime: origin,
            onFrameTimestamp: { sequence, timestamp in timestamps.append(sequence, timestamp) }
        )
        await worker.value

        XCTAssertEqual(timestamps.values.map(\.sequence), [0])
        XCTAssertEqual(timestamps.values.first?.timestamp ?? -1, 0.375, accuracy: 0.001)
    }

    @MainActor
    func test_worker_keeps_one_second_frames_contiguous_for_regular_host_time_input() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let timestamps = AudioFrameTimestampStore()
        let originSeconds = 100.0
        let origin = AVAudioTime.hostTime(forSeconds: originSeconds)
        let inputFrames = 1_024
        let channels = 2

        for sequence in 0..<150 {
            let start = originSeconds + Double(sequence * inputFrames) / 48_000
            try queue.enqueue(try CapturedAudioBlock(
                sessionID: sessionID,
                sequence: UInt64(sequence),
                samples: [Float](repeating: 0.1, count: inputFrames * channels),
                channels: channels,
                sourceRate: 48_000,
                hostTime: AVAudioTime.hostTime(forSeconds: start)
            ))
        }
        queue.finish()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { _ in },
            onFailure: { XCTFail("Unexpected stream failure: \($0)") },
            timestampOriginHostTime: origin,
            onFrameTimestamp: { sequence, timestamp in timestamps.append(sequence, timestamp) }
        )
        await worker.value

        let frameStarts = timestamps.values.map(\.timestamp)
        XCTAssertGreaterThanOrEqual(frameStarts.count, 3)
        for (previous, current) in zip(frameStarts, frameStarts.dropFirst()) {
            XCTAssertEqual(current - previous, 1, accuracy: 0.015)
        }
    }

    @MainActor
    func test_worker_preserves_every_chunk_boundary_through_real_resampling_and_stop() async throws {
        for rate in [16_000, 24_000, 44_100, 48_000] {
            for bufferSize in [1_024, 4_096, 4_800] {
                let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedSamples: 16_000 * 12)
                let timestamps = AudioFrameTimestampStore()
                let output = AudioFrameStore()
                var inputFrames = 0
                var sequence: UInt64 = 0
                while inputFrames < rate * 10 {
                    let count = min(bufferSize, rate * 10 - inputFrames)
                    try queue.enqueue(try CapturedAudioBlock(
                        sessionID: sessionID, sequence: sequence,
                        samples: [Float](repeating: 0.1, count: count), channels: 1,
                        sourceRate: Double(rate),
                        hostTime: AVAudioTime.hostTime(forSeconds: 100.4 + Double(inputFrames) / Double(rate))
                    ))
                    inputFrames += count
                    sequence += 1
                }
                queue.finish()
                await AudioCapture.makeWorker(
                    queue: queue, sessionID: sessionID,
                    sink: { output.append($0) },
                    onFailure: { XCTFail("Unexpected failure: \($0)") },
                    timestampOriginHostTime: AVAudioTime.hostTime(forSeconds: 100),
                    onFrameTimestamp: { timestamps.append($0, $1) }
                ).value
                let frames = try output.values.map(AudioFrame.decode)
                let starts = timestamps.values.map(\.timestamp)
                var emitted = 0
                for (index, frame) in frames.enumerated() {
                    XCTAssertEqual(starts[index], 0.4 + Double(emitted) / 16_000, accuracy: 0.002,
                                   "rate=\(rate), buffer=\(bufferSize), frame=\(index)")
                    emitted += frame.samples.count
                }
                XCTAssertEqual(emitted, 160_000)
            }
        }
    }

    @MainActor
    func test_worker_still_reports_a_real_source_clock_gap_after_converter_buffering_is_accounted_for() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedSamples: 16_000 * 12)
        let timestamps = AudioFrameTimestampStore()
        let output = AudioFrameStore()
        for sequence in 0..<100 {
            let gap = sequence >= 50 ? 0.25 : 0.0
            try queue.enqueue(try CapturedAudioBlock(
                sessionID: sessionID, sequence: UInt64(sequence),
                samples: [Float](repeating: 0.1, count: 4_800), channels: 1,
                sourceRate: 48_000,
                hostTime: AVAudioTime.hostTime(forSeconds: 100.4 + Double(sequence) / 10 + gap)
            ))
        }
        queue.finish()
        await AudioCapture.makeWorker(
            queue: queue, sessionID: sessionID,
            sink: { output.append($0) },
            onFailure: { XCTFail("Unexpected failure: \($0)") },
            timestampOriginHostTime: AVAudioTime.hostTime(forSeconds: 100),
            onFrameTimestamp: { timestamps.append($0, $1) }
        ).value
        let frames = try output.values.map(AudioFrame.decode)
        let starts = timestamps.values.map(\.timestamp)
        var deltas: [Double] = []
        for index in 1..<starts.count {
            let previousDuration = Double(frames[index - 1].samples.count) / 16_000.0
            deltas.append(starts[index] - starts[index - 1] - previousDuration)
        }
        XCTAssertEqual(deltas.filter { $0 > 0.05 }.count, 1)
        XCTAssertEqual(deltas.reduce(0, +), 0.25, accuracy: 0.002)
        XCTAssertEqual(frames.reduce(0) { $0 + $1.samples.count }, 160_000)
    }

    @MainActor
    func test_worker_reports_backend_failure_and_discards_waiting_audio() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let failures = AudioCaptureFailureStore()
        try queue.capture(samples: [Float](repeating: 0.1, count: 9_600), channels: 1, sourceRate: 48_000)
        queue.finish()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { _ in throw InjectedSinkError.failed },
            onFailure: { failures.append($0) }
        )
        await worker.value

        XCTAssertEqual(failures.values.first, .audioFrameSendFailed("injected sink failure"))
        XCTAssertTrue(queue.isCancelled)
        XCTAssertEqual(queue.queuedSamples, 0)
    }

    @MainActor
    func test_worker_sends_nothing_when_capture_is_cancelled_before_drain() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let output = AudioFrameStore()
        try queue.capture(samples: [Float](repeating: 0.1, count: 4_800), channels: 1, sourceRate: 48_000)
        queue.cancel()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { data in output.append(data) },
            onFailure: { error in XCTFail("Unexpected stream failure: \(error)") }
        )
        await worker.value

        XCTAssertTrue(output.values.isEmpty)
    }

    @MainActor
    func test_slow_sink_stops_at_five_second_queue_limit_with_explicit_overflow() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let sinkEntered = AsyncLatch()
        let releaseSink = AsyncLatch()
        let output = AudioFrameStore()
        let failures = AudioCaptureFailureStore()
        let tapBuffer = [Float](repeating: 0.1, count: 1_024)
        for _ in 0..<47 {
            try queue.capture(samples: tapBuffer, channels: 1, sourceRate: 48_000)
        }

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { data in
                output.append(data)
                await sinkEntered.signal()
                await releaseSink.wait()
            },
            onFailure: { failures.append($0) }
        )
        await sinkEntered.wait()

        var overflow: DictationProtocolError?
        for _ in 0..<300 {
            do {
                try queue.capture(samples: tapBuffer, channels: 1, sourceRate: 48_000)
            } catch let error as DictationProtocolError {
                overflow = error
                failures.append(.queueFailure(code: error.code, message: error.message))
                queue.cancel()
                break
            }
        }

        await releaseSink.signal()
        await worker.value

        XCTAssertEqual(overflow?.code, "audio_queue_overflow")
        XCTAssertLessThanOrEqual(queue.acceptedSampleCount, AudioFrameQueue.maxSessionSamples)
        XCTAssertTrue(queue.isCancelled)
        XCTAssertEqual(output.values.count, 1)
        guard case let .queueFailure(code, _)? = failures.values.first else {
            return XCTFail("Expected an explicit queue error")
        }
        XCTAssertEqual(code, "audio_queue_overflow")
    }

    func test_audio_frame_queue_fails_explicitly_at_five_seconds() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        for sequence in 0..<5 {
            try queue.enqueue(try makeBlock(sequence: UInt64(sequence), samples: 16_000))
        }

        XCTAssertThrowsError(try queue.enqueue(makeBlock(sequence: 5, samples: 1))) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "audio_queue_overflow")
        }
        XCTAssertEqual(queue.queuedSamples, AudioFrameQueue.maxQueuedSamples)
        XCTAssertNil(queue.next(), "A failed queue must stop draining rather than send a partial session")
        queue.cancel()
        XCTAssertEqual(queue.queuedSamples, 0)
    }

    func test_audio_frame_queue_preserves_fifo_order() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        for sequence in 0..<5 {
            try queue.enqueue(try makeBlock(sequence: UInt64(sequence), samples: 128))
        }
        queue.finish()
        var sequences: [UInt64] = []
        for _ in 0..<5 {
            let block = try XCTUnwrap(queue.next())
            sequences.append(block.sequence)
            try queue.complete(block)
        }
        XCTAssertEqual(sequences, [0, 1, 2, 3, 4])
        XCTAssertEqual(queue.queuedSamples, 0)
    }

    func test_audio_frame_queue_wraps_raw_storage_without_reordering_samples() throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedBytes: 8 * MemoryLayout<Float>.size)

        for sequence in 0..<6 {
            let values = (0..<6).map { Float(sequence * 10 + $0) }
            try queue.capture(samples: values, channels: 1, sourceRate: 16_000)
            let block = try XCTUnwrap(queue.next())
            XCTAssertEqual(block.sequence, UInt64(sequence))
            XCTAssertEqual(block.samples, values)
            try queue.complete(block)
        }
    }

    func test_audio_frame_queue_has_a_hard_raw_byte_limit() throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxQueuedBytes: 16)

        XCTAssertThrowsError(try queue.capture(samples: [0, 0, 0, 0, 0], channels: 1, sourceRate: 16_000)) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "audio_queue_memory_limit")
        }
        XCTAssertLessThanOrEqual(queue.queuedBytes, 16)
        XCTAssertEqual(queue.queuedBytes, 0)
        queue.cancel()
        XCTAssertEqual(queue.queuedBytes, 0)
    }

    func test_audio_frame_queue_finish_drains_accepted_audio_once() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        try queue.enqueue(makeBlock(sequence: 0, samples: 256))
        queue.finish()

        let accepted = try XCTUnwrap(queue.next())
        try queue.complete(accepted)
        XCTAssertNil(queue.next())
        XCTAssertThrowsError(try queue.enqueue(makeBlock(sequence: 1, samples: 1)))
    }

    func test_audio_frame_queue_capture_assigns_monotonic_sequences() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        for _ in 0..<3 {
            try queue.capture(samples: [0.1, 0.1], channels: 2, sourceRate: 48_000)
        }

        var sequences: [UInt64] = []
        for _ in 0..<3 {
            let block = try XCTUnwrap(queue.next())
            sequences.append(block.sequence)
            try queue.complete(block)
        }
        XCTAssertEqual(sequences, [0, 1, 2])
    }

    func test_audio_frame_queue_cancel_discards_waiting_audio() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        try queue.enqueue(makeBlock(sequence: 0, samples: 8_000))

        queue.cancel()

        XCTAssertNil(queue.next())
        XCTAssertEqual(queue.queuedSamples, 0)
    }

    func test_audio_frame_queue_enforces_session_identity_sequence_and_duration() throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxSessionSamples: 2_048)
        try queue.enqueue(makeBlock(sequence: 0, samples: 1_024))
        XCTAssertThrowsError(try queue.enqueue(makeBlock(sequence: 2, samples: 1))) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "non_monotonic_sequence")
        }
        let wrongSession = AudioFrameQueue(sessionID: UUID())
        XCTAssertThrowsError(try wrongSession.enqueue(makeBlock(sequence: 0, samples: 1))) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "audio_session_mismatch")
        }

        let next = try XCTUnwrap(queue.next())
        try queue.complete(next)
        try queue.enqueue(makeBlock(sequence: 1, samples: 1_024))
        let second = try XCTUnwrap(queue.next())
        try queue.complete(second)
        XCTAssertThrowsError(try queue.enqueue(makeBlock(sequence: 2, samples: 1))) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "session_audio_limit")
        }
    }

    func test_default_audio_queue_retains_the_two_minute_dictation_limit() throws {
        let queue = AudioFrameQueue(sessionID: sessionID)
        let oneSecond = [Float](repeating: 0.1, count: AudioFrame.sampleRate)

        for _ in 0..<120 {
            try queue.capture(samples: oneSecond, channels: 1, sourceRate: Double(AudioFrame.sampleRate))
            let block = try XCTUnwrap(queue.next())
            try queue.complete(block)
        }

        XCTAssertThrowsError(
            try queue.capture(samples: oneSecond, channels: 1, sourceRate: Double(AudioFrame.sampleRate))
        ) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "session_audio_limit")
        }
        XCTAssertEqual(queue.acceptedSampleCount, 120 * AudioFrame.sampleRate)
    }

    /// The engine fails a dictation that sends anything after the engine's own limit.
    func test_a_dictation_ends_before_the_engine_would_end_it() {
        XCTAssertEqual(AudioCaptureDurationPolicy.dictation.maxSessionSamples,
                       AudioBudget.maxSessionSamples - AudioFrame.sampleRate)
    }

    func test_session_limit_keeps_the_accepted_audio_for_delivery() throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxSessionSamples: 2_048)
        try queue.enqueue(makeBlock(sequence: 0, samples: 1_024))
        try queue.enqueue(makeBlock(sequence: 1, samples: 1_024))

        XCTAssertThrowsError(try queue.enqueue(makeBlock(sequence: 2, samples: 1))) { error in
            XCTAssertEqual((error as? DictationProtocolError)?.code, "session_audio_limit")
        }

        XCTAssertFalse(queue.shouldStopProcessing)
        for sequence: UInt64 in [0, 1] {
            let block = try XCTUnwrap(queue.next())
            XCTAssertEqual(block.sequence, sequence)
            try queue.complete(block)
        }
    }

    @MainActor
    func test_worker_sends_everything_accepted_before_the_session_limit() async throws {
        let queue = AudioFrameQueue(sessionID: sessionID, maxSessionSamples: 16_100)
        let output = AudioFrameStore()
        for count in [16_000, 100] {
            try queue.capture(samples: [Float](repeating: 0.1, count: count), channels: 1, sourceRate: 16_000)
        }
        XCTAssertThrowsError(try queue.capture(samples: [0.1], channels: 1, sourceRate: 16_000))
        queue.finish()

        let worker = AudioCapture.makeWorker(
            queue: queue,
            sessionID: sessionID,
            sink: { data in output.append(data) },
            onFailure: { error in XCTFail("Unexpected stream failure: \(error)") }
        )
        await worker.value

        XCTAssertEqual(try output.values.map(AudioFrame.decode).map(\.samples.count), [16_000, 100])
    }

    func test_the_session_limit_ends_the_dictation_and_an_overflow_fails_it() {
        var limits = 0
        var failures: [AudioCaptureError] = []

        AudioCapture.report(DictationProtocolError("session_audio_limit", "limit"),
                            limit: { limits += 1 }, failure: { failures.append($0) })
        XCTAssertEqual(limits, 1)
        XCTAssertTrue(failures.isEmpty)

        AudioCapture.report(DictationProtocolError("audio_queue_overflow", "overflow"),
                            limit: { limits += 1 }, failure: { failures.append($0) })
        XCTAssertEqual(limits, 1)
        XCTAssertEqual(failures, [.queueFailure(code: "audio_queue_overflow", message: "overflow")])
    }

    @MainActor
    func test_capture_refuses_to_start_without_permission_or_ready_backend_without_prompting() async {
        let probe = PermissionProbe()
        let permission = PermissionService(
            microphoneStatus: { .denied },
            accessibilityStatus: { .denied },
            inputMonitoringStatus: { .notRequired },
            microphoneRequester: {
                probe.requestCount += 1
                return false
            },
            settingsOpener: { _ in }
        )
        let deniedCapture = AudioCapture(
            permissionService: permission,
            backendIsReady: { true },
            audioFrameSink: { _ in }
        )

        do {
            try await deniedCapture.start(sessionID: UUID(), deviceID: nil)
            XCTFail("Capture must not start without a granted microphone permission")
        } catch let error as AudioCaptureError {
            XCTAssertEqual(error, .microphonePermissionRequired(.denied))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        XCTAssertEqual(probe.requestCount, 0)

        let readyPermission = PermissionService(
            microphoneStatus: { .granted },
            accessibilityStatus: { .denied },
            inputMonitoringStatus: { .notRequired },
            microphoneRequester: { true },
            settingsOpener: { _ in }
        )
        let unavailableCapture = AudioCapture(
            permissionService: readyPermission,
            backendIsReady: { false },
            audioFrameSink: { _ in }
        )
        do {
            try await unavailableCapture.start(sessionID: UUID(), deviceID: nil)
            XCTFail("Capture must wait until the backend is ready")
        } catch let error as AudioCaptureError {
            XCTAssertEqual(error, .backendNotReady)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    private func makeBlock(sequence: UInt64, samples: Int) throws -> CapturedAudioBlock {
        try CapturedAudioBlock(
            sessionID: sessionID,
            sequence: sequence,
            samples: [Float](repeating: 0.1, count: samples),
            channels: 1,
            sourceRate: 16_000
        )
    }
}

private final class PermissionProbe {
    var requestCount = 0
}

private final class AudioFrameStore: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Data] = []

    var values: [Data] {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func append(_ data: Data) {
        lock.lock()
        storage.append(data)
        lock.unlock()
    }
}

private final class AudioFrameTimestampStore: @unchecked Sendable {
    struct Value { let sequence: UInt64; let timestamp: Double }
    private let lock = NSLock()
    private var storage: [Value] = []

    var values: [Value] {
        lock.lock(); defer { lock.unlock() }
        return storage
    }

    func append(_ sequence: UInt64, _ timestamp: Double) {
        lock.lock(); defer { lock.unlock() }
        storage.append(Value(sequence: sequence, timestamp: timestamp))
    }
}

private final class AudioCaptureFailureStore: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [AudioCaptureError] = []

    var values: [AudioCaptureError] {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func append(_ error: AudioCaptureError) {
        lock.lock()
        storage.append(error)
        lock.unlock()
    }
}

private enum InjectedSinkError: Error, LocalizedError {
    case failed

    var errorDescription: String? { "injected sink failure" }
}

private actor AsyncLatch {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        isOpen = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }

    func wait() async {
        guard !isOpen else { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func isSignaled() -> Bool { isOpen }
}
