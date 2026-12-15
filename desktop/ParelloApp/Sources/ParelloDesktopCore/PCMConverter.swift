import AVFoundation
import AudioToolbox
import Foundation

public enum PCMConverterError: Error, Equatable, LocalizedError {
    case invalidChannelCount
    case incompleteInterleavedSamples
    case invalidSampleRate
    case nonFiniteSample
    case unsupportedFormat
    case conversionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .invalidChannelCount:
            "Audio must contain between one and 32 channels."
        case .incompleteInterleavedSamples:
            "Audio sample data does not contain complete channel frames."
        case .invalidSampleRate:
            "The audio device reported an invalid sample rate."
        case .nonFiniteSample:
            "Audio contains a non-finite sample."
        case .unsupportedFormat:
            "The audio device format is not supported."
        case let .conversionFailed(message):
            "Audio could not be converted to 16 kHz mono: \(message)"
        }
    }
}

/// Converts a complete fixture buffer into the dictation protocol's mono 16 kHz format.
public enum PCMConverter {
    public static func convert(samples: [Float], channels: Int, sourceRate: Double) throws -> [Float] {
        let converter = try PCMStreamConverter(channels: channels, sourceRate: sourceRate)
        return try converter.convert(samples: samples) + converter.finish()
    }
}

/// Stateful converter used by the capture worker to keep AVAudioConverter's resampler
/// history across tap buffers. It must remain confined to the worker that created it.
final class PCMStreamConverter {
    private let channels: Int
    private let sourceRate: Double
    private let inputFormat: AVAudioFormat
    private let outputFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private var ended = false
    private var inputFrameCount = 0
    private var outputFrameCount = 0

    /// Source audio accepted but not yet returned by AVAudioConverter. Output
    /// may arrive in batches even when the input/output sample rates match.
    var bufferedDurationSeconds: Double {
        Double(inputFrameCount) / sourceRate
            - Double(outputFrameCount) / Double(AudioFrame.sampleRate)
    }

    init(channels: Int, sourceRate: Double, channelLayoutTag: UInt32? = nil) throws {
        guard (1...32).contains(channels) else { throw PCMConverterError.invalidChannelCount }
        guard sourceRate.isFinite, (8_000...384_000).contains(sourceRate) else {
            throw PCMConverterError.invalidSampleRate
        }
        let discreteLayoutTag = kAudioChannelLayoutTag_DiscreteInOrder | AudioChannelLayoutTag(channels)
        let suppliedLayout = channelLayoutTag.flatMap {
            AVAudioChannelLayout(layoutTag: AudioChannelLayoutTag($0))
        }.flatMap { layout in
            Int(layout.channelCount) == channels ? layout : nil
        }
        let inputFormat: AVAudioFormat
        let hasDiscreteChannelLayout: Bool
        if let suppliedLayout {
            inputFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: sourceRate,
                interleaved: false,
                channelLayout: suppliedLayout
            )
            hasDiscreteChannelLayout = suppliedLayout.layoutTag == discreteLayoutTag
        } else if let standardFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sourceRate,
            channels: AVAudioChannelCount(channels),
            interleaved: false
        ) {
            inputFormat = standardFormat
            hasDiscreteChannelLayout = false
        } else if channels > 8,
                  let discreteLayout = AVAudioChannelLayout(layoutTag: discreteLayoutTag) {
            inputFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: sourceRate,
                interleaved: false,
                channelLayout: discreteLayout
            )
            hasDiscreteChannelLayout = true
        } else {
            throw PCMConverterError.unsupportedFormat
        }
        guard let outputFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Double(AudioFrame.sampleRate),
            channels: 1,
            interleaved: false
        ), let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
            throw PCMConverterError.unsupportedFormat
        }
        self.channels = channels
        self.sourceRate = sourceRate
        self.inputFormat = inputFormat
        self.outputFormat = outputFormat
        self.converter = converter
        if hasDiscreteChannelLayout {
            // Discrete channels have no speaker mapping to downmix. Use the first
            // channel deterministically instead of letting AVAudioConverter emit silence.
            converter.channelMap = [NSNumber(value: 0)]
        }
        // Live microphone input has no leading or trailing audio to prime with;
        // retaining the converter between tap buffers still preserves resampling phase.
        converter.primeMethod = .none
    }

    func convert(samples: [Float]) throws -> [Float] {
        guard !ended else { throw PCMConverterError.conversionFailed("input arrived after end of stream") }
        guard samples.count.isMultiple(of: channels) else {
            throw PCMConverterError.incompleteInterleavedSamples
        }
        guard samples.allSatisfy(\.isFinite) else { throw PCMConverterError.nonFiniteSample }
        guard !samples.isEmpty else { return [] }

        let frameCount = samples.count / channels
        guard frameCount <= Int(UInt32.max),
              let input = AVAudioPCMBuffer(
                pcmFormat: inputFormat,
                frameCapacity: AVAudioFrameCount(frameCount)
              ) else {
            throw PCMConverterError.unsupportedFormat
        }
        input.frameLength = AVAudioFrameCount(frameCount)
        inputFrameCount += frameCount
        guard let inputPlanes = input.floatChannelData else { throw PCMConverterError.unsupportedFormat }
        for frame in 0..<frameCount {
            for channel in 0..<channels {
                inputPlanes[channel][frame] = samples[frame * channels + channel]
            }
        }

        let expectedOutput = Int(ceil(Double(frameCount) * Double(AudioFrame.sampleRate) / sourceRate))
        let outputCapacity = max(4_096, expectedOutput + 1_024)
        var providedInput = false
        var converted: [Float] = []
        converted.reserveCapacity(expectedOutput + 64)

        for _ in 0..<8 {
            guard let output = AVAudioPCMBuffer(
                pcmFormat: outputFormat,
                frameCapacity: AVAudioFrameCount(outputCapacity)
            ) else { throw PCMConverterError.unsupportedFormat }
            var conversionError: NSError?
            let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
                guard !providedInput else {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                providedInput = true
                inputStatus.pointee = .haveData
                return input
            }
            try append(output, to: &converted)

            switch status {
            case .haveData:
                continue
            case .inputRanDry:
                return converted
            case .endOfStream:
                ended = true
                return converted
            case .error:
                throw PCMConverterError.conversionFailed(
                    conversionError?.localizedDescription ?? "unknown AudioConverter error"
                )
            @unknown default:
                throw PCMConverterError.conversionFailed("unknown AudioConverter status")
            }
        }
        throw PCMConverterError.conversionFailed("the converter did not drain the input buffer")
    }

    func finish() throws -> [Float] {
        guard !ended else { return [] }
        ended = true
        var converted: [Float] = []

        for _ in 0..<16 {
            guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: 4_096) else {
                throw PCMConverterError.unsupportedFormat
            }
            var conversionError: NSError?
            let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
                inputStatus.pointee = .endOfStream
                return nil
            }
            try append(output, to: &converted)

            switch status {
            case .haveData:
                continue
            case .inputRanDry, .endOfStream:
                return try correctDuration(tail: converted)
            case .error:
                throw PCMConverterError.conversionFailed(
                    conversionError?.localizedDescription ?? "unknown AudioConverter error while finishing"
                )
            @unknown default:
                throw PCMConverterError.conversionFailed("unknown AudioConverter status while finishing")
            }
        }
        throw PCMConverterError.conversionFailed("the converter did not finish the input stream")
    }

    private func correctDuration(tail: [Float]) throws -> [Float] {
        let expected = Int((Double(inputFrameCount) * Double(AudioFrame.sampleRate) / sourceRate).rounded())
        let difference = expected - outputFrameCount
        guard difference != 0 else { return tail }
        if difference > 0 {
            outputFrameCount += difference
            return tail + [Float](repeating: 0, count: difference)
        }

        let trimCount = -difference
        guard trimCount <= tail.count else {
            throw PCMConverterError.conversionFailed("the converter exceeded expected duration outside its final buffer")
        }
        outputFrameCount -= trimCount
        return Array(tail.dropLast(trimCount))
    }

    private func append(_ output: AVAudioPCMBuffer, to samples: inout [Float]) throws {
        guard let outputPlane = output.floatChannelData?.pointee else {
            throw PCMConverterError.unsupportedFormat
        }
        for index in 0..<Int(output.frameLength) {
            let sample = outputPlane[index]
            guard sample.isFinite else { throw PCMConverterError.nonFiniteSample }
            samples.append(min(1, max(-1, sample)))
        }
        outputFrameCount += Int(output.frameLength)
    }
}
