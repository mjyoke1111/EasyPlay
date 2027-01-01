import UIKit
import AVFoundation
import AVKit
import CoreImage
import CoreMedia
import CoreVideo
import ImageIO
import MediaPlayer
import MediaToolbox
import Metal
import WebKit

private struct AudioDspTapParams {
    var boostPct: Float = 100.0
    var dialogueBoost: Bool = false
    var nightMode: Bool = false
    var mono: Bool = false
    var eqGains: (Float, Float, Float, Float, Float) = (0, 0, 0, 0, 0)
    var version: Int = 1

    var isBypass: Bool {
        return boostPct <= 100.5
            && !dialogueBoost
            && !nightMode
            && !mono
            && abs(eqGains.0) <= 0.05
            && abs(eqGains.1) <= 0.05
            && abs(eqGains.2) <= 0.05
            && abs(eqGains.3) <= 0.05
            && abs(eqGains.4) <= 0.05
    }

    func eqGain(at index: Int) -> Float {
        switch index {
        case 0: return eqGains.0
        case 1: return eqGains.1
        case 2: return eqGains.2
        case 3: return eqGains.3
        case 4: return eqGains.4
        default: return 0.0
        }
    }
}

private final class AudioBiquadFilter {
    private static let maxChannels = 8
    var b0: Float = 1.0
    var b1: Float = 0.0
    var b2: Float = 0.0
    var a1: Float = 0.0
    var a2: Float = 0.0
    var active: Bool = false
    private var z1 = ContiguousArray<Float>(repeating: 0.0, count: maxChannels)
    private var z2 = ContiguousArray<Float>(repeating: 0.0, count: maxChannels)

    func resetState() {
        for i in 0..<Self.maxChannels {
            z1[i] = 0.0
            z2[i] = 0.0
        }
    }

    func setBypass() {
        active = false
        b0 = 1.0; b1 = 0.0; b2 = 0.0; a1 = 0.0; a2 = 0.0
    }

    func setHighPass(sampleRate: Double, freqHz: Double, q: Double) {
        guard sampleRate > 0.0, freqHz > 0.0, freqHz < sampleRate * 0.48 else { setBypass(); return }
        let w0 = 2.0 * Double.pi * freqHz / sampleRate
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * q)
        let a0 = 1.0 + alpha
        b0 = Float(((1.0 + cosW) * 0.5) / a0)
        b1 = Float(-(1.0 + cosW) / a0)
        b2 = b0
        a1 = Float((-2.0 * cosW) / a0)
        a2 = Float((1.0 - alpha) / a0)
        active = true
    }

    func setPeaking(sampleRate: Double, freqHz: Double, q: Double, gainDb: Double) {
        guard abs(gainDb) > 0.05, sampleRate > 0.0, freqHz < sampleRate * 0.49 else { setBypass(); return }
        let a = pow(10.0, gainDb / 40.0)
        let w0 = 2.0 * Double.pi * freqHz / sampleRate
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * q)
        let a0 = 1.0 + alpha / a
        b0 = Float((1.0 + alpha * a) / a0)
        b1 = Float((-2.0 * cosW) / a0)
        b2 = Float((1.0 - alpha * a) / a0)
        a1 = Float((-2.0 * cosW) / a0)
        a2 = Float((1.0 - alpha / a) / a0)
        active = true
    }

    func setLowShelf(sampleRate: Double, freqHz: Double, gainDb: Double) {
        guard abs(gainDb) > 0.05, sampleRate > 0.0 else { setBypass(); return }
        let a = pow(10.0, gainDb / 40.0)
        let w0 = 2.0 * Double.pi * freqHz / sampleRate
        let cosW = cos(w0)
        let sqrtA2Alpha = 2.0 * sqrt(a) * (sin(w0) / sqrt(2.0))
        let a0 = (a + 1.0) + (a - 1.0) * cosW + sqrtA2Alpha
        b0 = Float((a * ((a + 1.0) - (a - 1.0) * cosW + sqrtA2Alpha)) / a0)
        b1 = Float((2.0 * a * ((a - 1.0) - (a + 1.0) * cosW)) / a0)
        b2 = Float((a * ((a + 1.0) - (a - 1.0) * cosW - sqrtA2Alpha)) / a0)
        a1 = Float((-2.0 * ((a - 1.0) + (a + 1.0) * cosW)) / a0)
        a2 = Float(((a + 1.0) + (a - 1.0) * cosW - sqrtA2Alpha) / a0)
        active = true
    }

    func setHighShelf(sampleRate: Double, freqHz: Double, gainDb: Double) {
        guard abs(gainDb) > 0.05, sampleRate > 0.0, freqHz < sampleRate * 0.49 else { setBypass(); return }
        let a = pow(10.0, gainDb / 40.0)
        let w0 = 2.0 * Double.pi * freqHz / sampleRate
        let cosW = cos(w0)
        let sqrtA2Alpha = 2.0 * sqrt(a) * (sin(w0) / sqrt(2.0))
        let a0 = (a + 1.0) - (a - 1.0) * cosW + sqrtA2Alpha
        b0 = Float((a * ((a + 1.0) + (a - 1.0) * cosW + sqrtA2Alpha)) / a0)
        b1 = Float((-2.0 * a * ((a - 1.0) + (a + 1.0) * cosW)) / a0)
        b2 = Float((a * ((a + 1.0) + (a - 1.0) * cosW - sqrtA2Alpha)) / a0)
        a1 = Float((2.0 * ((a - 1.0) - (a + 1.0) * cosW)) / a0)
        a2 = Float(((a + 1.0) - (a - 1.0) * cosW - sqrtA2Alpha) / a0)
        active = true
    }

    @inline(__always)
    func process(_ x: Float, channel ch: Int) -> Float {
        guard active, ch >= 0, ch < Self.maxChannels else { return x }
        let y = b0 * x + z1[ch]
        let nz1 = b1 * x - a1 * y + z2[ch]
        let nz2 = b2 * x - a2 * y
        z1[ch] = abs(nz1) < 1e-18 ? 0.0 : nz1
        z2[ch] = abs(nz2) < 1e-18 ? 0.0 : nz2
        return y
    }
}

fileprivate final class AudioDspTapContext {
    private static let eqCentersHz: [Double] = [60.0, 230.0, 910.0, 3600.0, 14000.0]
    private let lock = NSLock()
    private var latestParams = AudioDspTapParams()
    private var audioParams = AudioDspTapParams()
    private var appliedVersion = -1
    private var appliedSampleRate = -1.0

    private var sampleRate: Double = 48000.0
    private var channelCount: Int = 2
    private var isFloat: Bool = true
    private var isInt16: Bool = false
    private var isNonInterleaved: Bool = true
    private var nightEnv: Float = 0.0

    private let eqFilters: [AudioBiquadFilter] = (0..<5).map { _ in AudioBiquadFilter() }
    private let voiceHp = AudioBiquadFilter()
    private let voicePresence = AudioBiquadFilter()
    private let voiceClarity = AudioBiquadFilter()

    init(initial: AudioDspTapParams) {
        self.latestParams = initial
        self.audioParams = initial
    }

    func update(_ params: AudioDspTapParams) {
        lock.lock()
        var next = params
        next.version = latestParams.version &+ 1
        latestParams = next
        lock.unlock()
    }

    func prepare(format: AudioStreamBasicDescription) {
        sampleRate = format.mSampleRate > 0 ? format.mSampleRate : 48000.0
        channelCount = max(1, min(8, Int(format.mChannelsPerFrame)))
        isFloat = (format.mFormatFlags & kAudioFormatFlagIsFloat) != 0 && format.mBitsPerChannel == 32
        isInt16 = (format.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 && format.mBitsPerChannel == 16
        isNonInterleaved = (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        appliedVersion = -1
        nightEnv = 0.0
        for f in eqFilters { f.resetState() }
        voiceHp.resetState()
        voicePresence.resetState()
        voiceClarity.resetState()
    }

    func unprepare() {
        nightEnv = 0.0
        for f in eqFilters { f.resetState() }
        voiceHp.resetState()
        voicePresence.resetState()
        voiceClarity.resetState()
    }

    private func syncFiltersIfNeeded() {
        guard appliedVersion != audioParams.version || appliedSampleRate != sampleRate else { return }
        appliedVersion = audioParams.version
        appliedSampleRate = sampleRate
        for i in 0..<Self.eqCentersHz.count {
            let g = Double(audioParams.eqGain(at: i))
            if i == 0 {
                eqFilters[i].setLowShelf(sampleRate: sampleRate, freqHz: Self.eqCentersHz[i], gainDb: g)
            } else if i == Self.eqCentersHz.count - 1 {
                eqFilters[i].setHighShelf(sampleRate: sampleRate, freqHz: Self.eqCentersHz[i], gainDb: g)
            } else {
                eqFilters[i].setPeaking(sampleRate: sampleRate, freqHz: Self.eqCentersHz[i], q: 1.1, gainDb: g)
            }
        }
        if audioParams.dialogueBoost {
            voiceHp.setHighPass(sampleRate: sampleRate, freqHz: 160.0, q: 0.707)
            voicePresence.setPeaking(sampleRate: sampleRate, freqHz: 1400.0, q: 0.85, gainDb: 4.5)
            voiceClarity.setPeaking(sampleRate: sampleRate, freqHz: 3000.0, q: 1.1, gainDb: 5.5)
        } else {
            voiceHp.setBypass()
            voicePresence.setBypass()
            voiceClarity.setBypass()
        }
    }

    @inline(__always)
    private static func fastSoftClip(_ x: Float) -> Float {
        if x >= 3.0 { return 1.0 }
        if x <= -3.0 { return -1.0 }
        let x2 = x * x
        return x * (27.0 + x2) / (27.0 + 9.0 * x2)
    }

    @inline(__always)
    private func processSample(_ input: Float, channel ch: Int, gain: Float, dialogue: Bool, night: Bool, gainScale: Float) -> Float {
        var s = input
        for f in eqFilters {
            s = f.process(s, channel: ch)
        }
        if dialogue {
            s = voiceHp.process(s, channel: ch)
            s = voicePresence.process(s, channel: ch)
            s = voiceClarity.process(s, channel: ch)
        }
        if night {
            let absS = abs(s)
            let coeff: Float = absS > nightEnv ? 0.012 : 0.0005
            nightEnv += (absS - nightEnv) * coeff
            let compGain: Float = nightEnv > 0.22 ? (0.22 + (nightEnv - 0.22) * 0.28) / max(0.0001, nightEnv) : 1.35
            s *= min(1.45, compGain)
        }
        s *= gain
        if gainScale > 1.01 || abs(s) > 0.85 {
            s = Self.fastSoftClip(s)
        }
        return max(-1.0, min(1.0, s))
    }

    func process(bufferList: UnsafeMutablePointer<AudioBufferList>, frameCount: Int) {
        if lock.try() {
            audioParams = latestParams
            lock.unlock()
        }
        guard frameCount > 0, !audioParams.isBypass else { return }
        syncFiltersIfNeeded()

        let gain = max(1.0, min(4.0, audioParams.boostPct / 100.0))
        let dialogue = audioParams.dialogueBoost
        let night = audioParams.nightMode
        let mono = audioParams.mono
        let buffers = UnsafeMutableAudioBufferListPointer(bufferList)

        if isFloat {
            if isNonInterleaved || buffers.count > 1 {
                let chCount = min(buffers.count, channelCount)
                if mono && chCount >= 2 {
                    for f in 0..<frameCount {
                        var sum: Float = 0.0
                        var valid = 0
                        for ch in 0..<chCount {
                            guard let ptr = buffers[ch].mData else { continue }
                            let maxSamples = Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size
                            if f < maxSamples {
                                sum += ptr.assumingMemoryBound(to: Float.self)[f]
                                valid += 1
                            }
                        }
                        guard valid > 0 else { continue }
                        let avg = sum / Float(valid)
                        let out = processSample(avg, channel: 0, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        for ch in 0..<chCount {
                            guard let ptr = buffers[ch].mData else { continue }
                            let maxSamples = Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size
                            if f < maxSamples {
                                ptr.assumingMemoryBound(to: Float.self)[f] = out
                            }
                        }
                    }
                } else {
                    for ch in 0..<chCount {
                        guard let ptr = buffers[ch].mData else { continue }
                        let count = min(frameCount, Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size)
                        let samples = ptr.assumingMemoryBound(to: Float.self)
                        for f in 0..<count {
                            samples[f] = processSample(samples[f], channel: ch, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        }
                    }
                }
            } else if let buf = buffers.first, let ptr = buf.mData {
                let chCount = max(1, min(8, Int(buf.mNumberChannels)))
                let totalSamples = min(frameCount * chCount, Int(buf.mDataByteSize) / MemoryLayout<Float>.size)
                let samples = ptr.assumingMemoryBound(to: Float.self)
                if mono && chCount >= 2 {
                    var idx = 0
                    while idx + chCount <= totalSamples {
                        var sum: Float = 0.0
                        for ch in 0..<chCount { sum += samples[idx + ch] }
                        let out = processSample(sum / Float(chCount), channel: 0, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        for ch in 0..<chCount { samples[idx + ch] = out }
                        idx += chCount
                    }
                } else {
                    var idx = 0
                    while idx + chCount <= totalSamples {
                        for ch in 0..<chCount {
                            samples[idx + ch] = processSample(samples[idx + ch], channel: ch, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        }
                        idx += chCount
                    }
                }
            }
        } else if isInt16 {
            let scaleToFloat: Float = 1.0 / 32768.0
            let scaleToInt16: Float = 32767.0
            if isNonInterleaved || buffers.count > 1 {
                let chCount = min(buffers.count, channelCount)
                if mono && chCount >= 2 {
                    for f in 0..<frameCount {
                        var sum: Float = 0.0
                        var valid = 0
                        for ch in 0..<chCount {
                            guard let ptr = buffers[ch].mData else { continue }
                            let maxSamples = Int(buffers[ch].mDataByteSize) / MemoryLayout<Int16>.size
                            if f < maxSamples {
                                sum += Float(ptr.assumingMemoryBound(to: Int16.self)[f]) * scaleToFloat
                                valid += 1
                            }
                        }
                        guard valid > 0 else { continue }
                        let out = processSample(sum / Float(valid), channel: 0, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        let quantized = Int16(max(-32768.0, min(32767.0, out * scaleToInt16)))
                        for ch in 0..<chCount {
                            guard let ptr = buffers[ch].mData else { continue }
                            let maxSamples = Int(buffers[ch].mDataByteSize) / MemoryLayout<Int16>.size
                            if f < maxSamples {
                                ptr.assumingMemoryBound(to: Int16.self)[f] = quantized
                            }
                        }
                    }
                } else {
                    for ch in 0..<chCount {
                        guard let ptr = buffers[ch].mData else { continue }
                        let count = min(frameCount, Int(buffers[ch].mDataByteSize) / MemoryLayout<Int16>.size)
                        let samples = ptr.assumingMemoryBound(to: Int16.self)
                        for f in 0..<count {
                            let s = Float(samples[f]) * scaleToFloat
                            let out = processSample(s, channel: ch, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                            samples[f] = Int16(max(-32768.0, min(32767.0, out * scaleToInt16)))
                        }
                    }
                }
            } else if let buf = buffers.first, let ptr = buf.mData {
                let chCount = max(1, min(8, Int(buf.mNumberChannels)))
                let totalSamples = min(frameCount * chCount, Int(buf.mDataByteSize) / MemoryLayout<Int16>.size)
                let samples = ptr.assumingMemoryBound(to: Int16.self)
                var idx = 0
                while idx + chCount <= totalSamples {
                    if mono && chCount >= 2 {
                        var sum: Float = 0.0
                        for ch in 0..<chCount { sum += Float(samples[idx + ch]) * scaleToFloat }
                        let out = processSample(sum / Float(chCount), channel: 0, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                        let quantized = Int16(max(-32768.0, min(32767.0, out * scaleToInt16)))
                        for ch in 0..<chCount { samples[idx + ch] = quantized }
                    } else {
                        for ch in 0..<chCount {
                            let s = Float(samples[idx + ch]) * scaleToFloat
                            let out = processSample(s, channel: ch, gain: gain, dialogue: dialogue, night: night, gainScale: gain)
                            samples[idx + ch] = Int16(max(-32768.0, min(32767.0, out * scaleToInt16)))
                        }
                    }
                    idx += chCount
                }
            }
        }
    }
}

private func epAudioTapInit(
    _ tap: MTAudioProcessingTap,
    _ clientInfo: UnsafeMutableRawPointer?,
    _ tapStorageOut: UnsafeMutablePointer<UnsafeMutableRawPointer?>
) {
    guard let info = clientInfo else { return }
    _ = Unmanaged<AudioDspTapContext>.fromOpaque(info).retain()
    tapStorageOut.pointee = info
}

private func epAudioTapFinalize(_ tap: MTAudioProcessingTap) {
    let ptr = MTAudioProcessingTapGetStorage(tap)
    Unmanaged<AudioDspTapContext>.fromOpaque(ptr).release()
}

private func epAudioTapPrepare(
    _ tap: MTAudioProcessingTap,
    _ maxFrames: CMItemCount,
    _ processingFormat: UnsafePointer<AudioStreamBasicDescription>
) {
    let ctx = Unmanaged<AudioDspTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
    ctx.prepare(format: processingFormat.pointee)
}

private func epAudioTapUnprepare(_ tap: MTAudioProcessingTap) {
    let ctx = Unmanaged<AudioDspTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
    ctx.unprepare()
}

private func epAudioTapProcess(
    _ tap: MTAudioProcessingTap,
    _ numberFrames: CMItemCount,
    _ flags: MTAudioProcessingTapFlags,
    _ bufferListInOut: UnsafeMutablePointer<AudioBufferList>,
    _ numberFramesOut: UnsafeMutablePointer<CMItemCount>,
    _ flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>
) {
    let status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, nil, numberFramesOut)
    guard status == noErr else { return }
    let ctx = Unmanaged<AudioDspTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
    ctx.process(bufferList: bufferListInOut, frameCount: Int(numberFramesOut.pointee))
}

private func epInvokeAudioTapCreate(
    _ create: (CFAllocator?, UnsafePointer<MTAudioProcessingTapCallbacks>, MTAudioProcessingTapCreationFlags, UnsafeMutablePointer<MTAudioProcessingTap?>) -> OSStatus,
    callbacks: MTAudioProcessingTapCallbacks
) -> (OSStatus, MTAudioProcessingTap?) {
    var tap: MTAudioProcessingTap?
    let status = withUnsafePointer(to: callbacks) { cbPtr in
        withUnsafeMutablePointer(to: &tap) { tapPtr in
            create(kCFAllocatorDefault, cbPtr, kMTAudioProcessingTapCreationFlag_PreEffects, tapPtr)
        }
    }
    return (status, tap)
}

private func epInvokeAudioTapCreate(
    _ create: (CFAllocator?, UnsafePointer<MTAudioProcessingTapCallbacks>, MTAudioProcessingTapCreationFlags, UnsafeMutablePointer<Unmanaged<MTAudioProcessingTap>?>) -> OSStatus,
    callbacks: MTAudioProcessingTapCallbacks
) -> (OSStatus, MTAudioProcessingTap?) {
    var unmanagedTap: Unmanaged<MTAudioProcessingTap>?
    let status = withUnsafePointer(to: callbacks) { cbPtr in
        withUnsafeMutablePointer(to: &unmanagedTap) { tapPtr in
            create(kCFAllocatorDefault, cbPtr, kMTAudioProcessingTapCreationFlag_PreEffects, tapPtr)
        }
    }
    return (status, unmanagedTap?.takeRetainedValue())
}

/// Native hardware-accelerated AVPlayer + AirPlay 2 + Picture-in-Picture + Now Playing
/// + Haptics bridge for easyPLAY on iOS & iPadOS.
/// Renders an AVPlayerLayer behind the transparent Capacitor WKWebView so easyPLAY's
/// full cinema HUD overlays native HLS/MP4/HDR10/Dolby Vision video smoothly.
final class NativeAvPlayer: NSObject, WKScriptMessageHandler, AVPictureInPictureControllerDelegate {
    static let messageHandlerName = "EasyPlayIosNative"
    static let epAvHandlerName = "epAv"

    private struct HlsVariantLevel {
        let index: Int
        let width: Int
        let height: Int
        let bitrate: Int
        let frameRate: Int
        let label: String
    }

    private static let hlsResRegex = try? NSRegularExpression(pattern: "RESOLUTION=(\\d+)x(\\d+)", options: [.caseInsensitive])
    private static let hlsBwRegex = try? NSRegularExpression(pattern: "(?:^|[:,])BANDWIDTH=(\\d+)", options: [.caseInsensitive])
    private static let hlsAvgBwRegex = try? NSRegularExpression(pattern: "AVERAGE-BANDWIDTH=(\\d+)", options: [.caseInsensitive])
    private static let hlsFpsRegex = try? NSRegularExpression(pattern: "FRAME-RATE=([\\d.]+)", options: [.caseInsensitive])

    private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
        weak var delegate: WKScriptMessageHandler?
        init(delegate: WKScriptMessageHandler) {
            self.delegate = delegate
        }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            delegate?.userContentController(userContentController, didReceive: message)
        }
    }

    private final class WeakDisplayLinkTarget: NSObject {
        weak var target: NativeAvPlayer?
        init(target: NativeAvPlayer) {
            self.target = target
        }
        @objc func step(_ link: CADisplayLink) {
            guard let target = target else {
                link.invalidate()
                return
            }
            target.renderFilteredFrame(link)
        }
    }

    private final class BackdropContainerView: UIView {
        var onLayout: (() -> Void)?
        private var lastSize: CGSize = .zero
        override func layoutSubviews() {
            super.layoutSubviews()
            let sz = bounds.size
            if abs(sz.width - lastSize.width) > 0.5 || abs(sz.height - lastSize.height) > 0.5 {
                lastSize = sz
                onLayout?()
            }
        }
    }

    private final class PlayerContainerView: UIView {
        override class var layerClass: AnyClass {
            return AVPlayerLayer.self
        }
        var playerLayer: AVPlayerLayer {
            return layer as! AVPlayerLayer
        }
    }

    private struct VideoFilterState {
        var brightness: Float = 100.0
        var contrast: Float = 100.0
        var saturation: Float = 100.0
        var gamma: Float = 100.0
        var warmth: Float = 0.0
        var sharpen: Float = 0.0
        var hue: Float = 0.0

        var isIdentity: Bool {
            return brightness == 100.0
                && contrast == 100.0
                && saturation == 100.0
                && gamma == 100.0
                && warmth == 0.0
                && sharpen == 0.0
                && hue == 0.0
        }
    }

    private static let defaultBgColor = UIColor(red: 14.0 / 255.0, green: 12.0 / 255.0, blue: 19.0 / 255.0, alpha: 1.0)

    private weak var webView: WKWebView?
    private weak var localProxy: LocalIosProxy?
    private var bridgeInstalled = false

    private var backdropView: BackdropContainerView?
    private var playerContainer: PlayerContainerView?
    private var shutterView: UIView?
    private var filterView: UIView?
    private var routePickerView: AVRoutePickerView?

    private var player: AVPlayer?
    private var currentItem: AVPlayerItem?
    private var pipController: AVPictureInPictureController?
    private var videoOutput: AVPlayerItemVideoOutput?
    private var displayLink: CADisplayLink?
    private let filterQueue = DispatchQueue(label: "app.easyplay.ios-av.filter", qos: .userInteractive)
    private let audioSessionQueue = DispatchQueue(label: "app.easyplay.ios-av.audio-session", qos: .userInitiated)
    private let voiceChatLock = NSLock()
    private var _voiceChatActive = false
    private var _ownsVoiceChatAudioSession = false
    private var _shouldRestorePlaybackAudioSession = false
    private var isFilterFrameInFlight = false
    private var needsFilterReapply = true
    private var lastFilteredPixelBuffer: CVPixelBuffer?
    private var currentVideoOrientation: CGImagePropertyOrientation = .up
    private var isApplyingZoomLayout = false
    private lazy var ciContext: CIContext = {
        if let dev = MTLCreateSystemDefaultDevice() {
            return CIContext(mtlDevice: dev, options: [.cacheIntermediates: false])
        }
        return CIContext(options: [.useSoftwareRenderer: false])
    }()
    private lazy var colorControlsFilter: CIFilter? = CIFilter(name: "CIColorControls")
    private lazy var colorMatrixFilter: CIFilter? = CIFilter(name: "CIColorMatrix")
    private lazy var gammaAdjustFilter: CIFilter? = CIFilter(name: "CIGammaAdjust")
    private lazy var hueAdjustFilter: CIFilter? = CIFilter(name: "CIHueAdjust")
    private lazy var sharpenFilter: CIFilter? = CIFilter(name: "CISharpenLuminance")
    private var videoFilterState = VideoFilterState()
    private var audioDspParams = AudioDspTapParams()
    private var audioTapContext: AudioDspTapContext?
    private var audioTapAttached = false
    private var currentRawUrl = ""
    private var currentUpstreamUrl = ""
    private var currentStreamUrlStr = ""
    private var timeObserverToken: Any?
    private var playerStatusToken: NSKeyValueObservation?
    private var playerLayerReadyToken: NSKeyValueObservation?
    private var itemKvoTokens: [NSKeyValueObservation] = []
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var remoteTargets: [(MPRemoteCommand, Any)] = []

    private var active = false
    private var isLive = false
    private var pipActive = false
    private var pipRestoringUi = false
    private var playbackGeneration: UInt64 = 0
    private var clientLoadId: Int64 = 0
    private var tracksLoaded = false
    private var playStartHostTime: CFTimeInterval = 0
    private var renderedFirstFrame = false
    private var hasVideoTrack = false
    private var lastNowPlayingState = false
    private var desiredRate: Float = 1.0
    private var desiredVolume: Float = 1.0
    private var desiredBoostPct: Float = 100.0
    private var currentZoomMode: String = "fit"
    private var pinchScale: CGFloat = 1
    private var pinchPanX: CGFloat = 0
    private var pinchPanY: CGFloat = 0
    private var viewportInsets: UIEdgeInsets = .zero
    private var currentVideoGravity: AVLayerVideoGravity = .resizeAspect
    private var pendingSeekSec: Double = 0.0
    private var pendingAutoPlay = true
    private var nowTitle = ""
    private var nowSubtitle = ""
    private var hlsLevels: [HlsVariantLevel] = []
    private var currentLevelIndex: Int = -1
    private var sessionMaxQuality: Int = 0
    private var levelsFetchTask: URLSessionDataTask?
    private var audioTrackOptions: [AVMediaSelectionOption] = []
    private var subtitleTrackOptions: [AVMediaSelectionOption] = []
    private var savedScreenBrightness: CGFloat?

    private var hasEmittedState = false
    private var lastEmittedPlaying = false
    private var lastEmittedBuffering = false
    private var lastEmittedTime: Double = -1.0
    private var lastEmittedDuration: Double = -1.0
    private var lastEmittedPipActive = false
    private var lastEmittedFirstFrame = false
    private var lastEmittedHasVideo = false

    private lazy var selectionFeedback = UISelectionFeedbackGenerator()
    private lazy var lightImpactFeedback = UIImpactFeedbackGenerator(style: .light)
    private lazy var mediumImpactFeedback = UIImpactFeedbackGenerator(style: .medium)
    private lazy var heavyImpactFeedback = UIImpactFeedbackGenerator(style: .heavy)

    init(localProxy: LocalIosProxy?) {
        self.localProxy = localProxy
        super.init()
        localProxy?.onMasterM3u8 = { [weak self] targetUrl, finalUrl, text in
            self?.handleMasterM3u8FromProxy(targetUrl: targetUrl, finalUrl: finalUrl, text: text)
        }
    }

    deinit {
        levelsFetchTask?.cancel()
        levelsFetchTask = nil
        displayLink?.invalidate()
        displayLink = nil
        if let obs = endObserver { NotificationCenter.default.removeObserver(obs) }
        if let obs = failObserver { NotificationCenter.default.removeObserver(obs) }
        if let token = timeObserverToken, let av = player { av.removeTimeObserver(token) }
        for (command, target) in remoteTargets { command.removeTarget(target) }
        playerLayerReadyToken?.invalidate()
        playerLayerReadyToken = nil
        playerStatusToken = nil
        itemKvoTokens.removeAll()
        player?.pause()
        player?.replaceCurrentItem(with: nil)
    }

    func attach(to webView: WKWebView) {
        onMain { [weak self] in
            guard let self = self else { return }
            if self.webView === webView && self.bridgeInstalled {
                self.pushProxyBaseUrl()
                return
            }
            self.detachBridgeOnly()
            self.webView = webView
            let ucc = webView.configuration.userContentController
            ucc.removeScriptMessageHandler(forName: Self.messageHandlerName)
            ucc.removeScriptMessageHandler(forName: Self.epAvHandlerName)
            let weakHandler = WeakScriptMessageHandler(delegate: self)
            ucc.add(weakHandler, name: Self.messageHandlerName)
            ucc.add(weakHandler, name: Self.epAvHandlerName)

            let scriptSrc = self.buildBridgeJs(proxyBase: self.localProxy?.baseUrl ?? "")
            let userScript = WKUserScript(source: scriptSrc, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            ucc.addUserScript(userScript)
            self.bridgeInstalled = true

            // Also evaluate immediately in case the initial Capacitor page already loaded.
            webView.evaluateJavaScript(scriptSrc, completionHandler: nil)
        }
    }

    func pushProxyBaseUrl() {
        let base = localProxy?.baseUrl ?? ""
        guard !base.isEmpty else { return }
        let escaped = Self.jsStringLiteral(base)
        evalJs("try{window.__easyplayIosProxyBase=\(escaped);}catch(e){}")
    }

    private func buildBridgeJs(proxyBase: String) -> String {
        let escapedBase = Self.jsStringLiteral(proxyBase)
        return """
        (function(){
          if (window.__easyplayIosProxyBase === undefined || !window.__easyplayIosProxyBase) {
            window.__easyplayIosProxyBase = \(escapedBase);
          }
          if (window.EasyPlayIosNative && window.EasyPlayIosNative.__v6) return;
          function post(cmd, payload) {
            try {
              var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(Self.messageHandlerName);
              if (h) h.postMessage({ cmd: cmd, payload: payload === undefined ? null : payload });
            } catch (e) {}
          }
          function asJson(v) {
            if (typeof v === 'string') return v;
            try { return JSON.stringify(v || {}); } catch (e) { return '{}'; }
          }
          window.EasyPlayIosNative = {
            __v3: true,
            __v4: true,
            __v5: true,
            __v6: true,
            hasAvPlayer: function() { return true; },
            getProxyBaseUrl: function() { return window.__easyplayIosProxyBase || \(escapedBase) || ''; },
            avPlay: function(json) { post('avPlay', asJson(json)); },
            avPrewarm: function(json) { post('avPrewarm', asJson(json)); },
            avPrewarmPlayer: function() { post('avPrewarmPlayer'); },
            avPause: function() { post('avPause'); },
            avResume: function() { post('avResume'); },
            avSeek: function(sec) { post('avSeek', Number(sec) || 0); },
            avStop: function() { post('avStop'); },
            avSetRate: function(rate) { post('avSetRate', Number(rate) || 1); },
            avSetVolume: function(vol, boostPct) { post('avSetVolume', { vol: Number(vol), boost: Number(boostPct) || 100 }); },
            avSetZoom: function(mode) { post('avSetZoom', mode === undefined ? 'fit' : String(mode)); },
            avSetPinch: function(scale, panX, panY) { post('avSetPinch', { scale: Number(scale) || 1, panX: Number(panX) || 0, panY: Number(panY) || 0 }); },
            avSetViewportInsets: function(t, r, b, l) { post('avSetViewportInsets', { top: Number(t) || 0, right: Number(r) || 0, bottom: Number(b) || 0, left: Number(l) || 0 }); },
            avSetQuality: function(idx) { post('avSetQuality', Number(idx)); },
            avSetAudioTrack: function(idx) { post('avSetAudioTrack', Number(idx)); },
            avSetSubtitleTrack: function(idx) { post('avSetSubtitleTrack', Number(idx)); },
            avSetBrightness: function(level) { post('avSetBrightness', Number(level)); },
            avSetOrientation: function(mode) { post('avSetOrientation', String(mode || 'auto')); },
            avSetVideoFilter: function(json) { post('avSetVideoFilter', asJson(json)); },
            avSetAudioDsp: function(json) { post('avSetAudioDsp', asJson(json)); },
            avStartPiP: function() { post('avStartPiP'); },
            avStopPiP: function() { post('avStopPiP'); },
            avShowAirPlayPicker: function() { post('avShowAirPlayPicker'); },
            avSetVoiceChat: function(active) { post('avSetVoiceChat', Boolean(active)); },
            setNowPlaying: function(json) { post('setNowPlaying', asJson(json)); },
            haptic: function(style) { post('haptic', String(style || 'light')); }
          };
        })();
        """
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              (message.name == Self.messageHandlerName || message.name == Self.epAvHandlerName),
              let body = message.body as? [String: Any],
              let cmd = (body["cmd"] as? String) ?? (body["action"] as? String) else { return }
        let payload = body["payload"] ?? body["index"]

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            switch cmd {
            case "avPlay":
                if let json = payload as? String {
                    self.play(json: json)
                }
            case "avPrewarm":
                if let json = payload as? String {
                    self.prewarmFromJs(json: json)
                }
            case "avPrewarmPlayer":
                self.ensurePlayerHierarchy()
            case "avPause":
                self.pause()
            case "avResume":
                self.resume()
            case "avSeek":
                if let sec = payload as? Double {
                    self.seek(to: sec)
                } else if let num = payload as? NSNumber {
                    self.seek(to: num.doubleValue)
                }
            case "avStop":
                self.stop()
            case "avSetRate":
                if let num = payload as? NSNumber {
                    self.setRate(num.floatValue)
                }
            case "avSetVolume":
                if let dict = payload as? [String: Any] {
                    let v = (dict["vol"] as? NSNumber)?.floatValue ?? 1.0
                    let b = (dict["boost"] as? NSNumber)?.floatValue ?? 100.0
                    self.setVolume(v, boostPct: b)
                } else if let num = payload as? NSNumber {
                    self.setVolume(num.floatValue, boostPct: self.desiredBoostPct)
                }
            case "avSetZoom":
                self.setZoom(mode: (payload as? String) ?? "fit")
            case "avSetPinch":
                if let dict = payload as? [String: Any] {
                    let scale = (dict["scale"] as? NSNumber)?.floatValue ?? 1.0
                    let panX = (dict["panX"] as? NSNumber)?.floatValue ?? 0.0
                    let panY = (dict["panY"] as? NSNumber)?.floatValue ?? 0.0
                    self.setPinch(scale: scale, panX: panX, panY: panY)
                }
            case "avSetViewportInsets":
                if let dict = payload as? [String: Any] {
                    let top = (dict["top"] as? NSNumber)?.doubleValue ?? 0.0
                    let right = (dict["right"] as? NSNumber)?.doubleValue ?? 0.0
                    let bottom = (dict["bottom"] as? NSNumber)?.doubleValue ?? 0.0
                    let left = (dict["left"] as? NSNumber)?.doubleValue ?? 0.0
                    self.setViewportInsets(top: CGFloat(top), right: CGFloat(right), bottom: CGFloat(bottom), left: CGFloat(left))
                }
            case "avSetQuality", "setQuality":
                if let num = payload as? NSNumber {
                    self.avSetQuality(index: num.intValue)
                } else if let str = payload as? String, let idx = Int(str) {
                    self.avSetQuality(index: idx)
                }
            case "avSetAudioTrack":
                if let num = payload as? NSNumber {
                    self.setAudioTrack(index: num.intValue)
                }
            case "avSetSubtitleTrack":
                if let num = payload as? NSNumber {
                    self.setSubtitleTrack(index: num.intValue)
                }
            case "avSetBrightness":
                if let num = payload as? NSNumber {
                    self.setBrightness(level: num.floatValue)
                }
            case "avSetOrientation":
                self.setOrientation(mode: (payload as? String) ?? "auto")
            case "avSetVideoFilter":
                if let json = payload as? String {
                    self.setVideoFilter(json: json)
                }
            case "avSetAudioDsp":
                if let json = payload as? String {
                    self.setAudioDsp(json: json)
                }
            case "avStartPiP":
                self.startPiP()
            case "avStopPiP":
                self.stopPiP()
            case "avShowAirPlayPicker":
                self.showAirPlayPicker()
            case "avSetVoiceChat":
                self.setVoiceChat(active: (payload as? Bool) ?? false)
            case "setNowPlaying":
                if let json = payload as? String {
                    self.updateNowPlayingFromJs(json: json)
                }
            case "haptic":
                self.triggerHaptic(style: (payload as? String) ?? "light")
            default:
                break
            }
        }
    }

    private func prewarmFromJs(json: String) {
        guard let data = json.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
              let rawUrl = (dict["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawUrl.isEmpty else { return }
        let headers = (dict["headers"] as? [String: String]) ?? [:]
        DispatchQueue.main.async { [weak self] in
            self?.ensurePlayerHierarchy()
        }
        localProxy?.prewarm(url: rawUrl, headers: headers)
    }

    func play(json: String) {
        guard let data = json.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
              let rawUrl = (dict["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawUrl.isEmpty else {
            emitAvEvent(type: "error", error: "Invalid stream URL")
            return
        }

        let headers = (dict["headers"] as? [String: String]) ?? [:]
        let startSec = (dict["startSec"] as? NSNumber)?.doubleValue ?? 0.0
        let live = (dict["live"] as? Bool) ?? false
        let title = (dict["title"] as? String) ?? ""
        let subtitle = (dict["subtitle"] as? String) ?? ""
        let maxQuality = (dict["maxQuality"] as? NSNumber)?.intValue ?? 0
        let streamType = ((dict["type"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let lowerRaw = rawUrl.lowercased()
        let isHlsCandidate = streamType == "hls" || streamType == "m3u8"
            || lowerRaw.contains(".m3u8") || lowerRaw.contains("mpegurl")
            || lowerRaw.contains("/master.txt") || lowerRaw.contains("/playlist.txt") || lowerRaw.contains("/index.txt")
            || lowerRaw.contains("format=hls") || lowerRaw.contains("format=m3u8") || lowerRaw.contains("type=hls")

        let resolvedUrlStr: String
        if let parsed = URL(string: rawUrl),
           let host = parsed.host?.lowercased(),
           host != "127.0.0.1" && host != "localhost" && host != "::1" && host != "[::1]",
           !Self.isAlreadyProxiedPath(parsed.path),
           (!headers.isEmpty || isHlsCandidate),
           let proxy = localProxy,
           !proxy.baseUrl.isEmpty {
            resolvedUrlStr = proxy.buildProxyUrl(target: rawUrl, headers: headers)
        } else {
            resolvedUrlStr = rawUrl
        }

        guard let streamUrl = URL(string: resolvedUrlStr) else {
            emitAvEvent(type: "error", error: "Malformed stream URL")
            return
        }

        playbackGeneration &+= 1
        let gen = playbackGeneration
        clientLoadId = (dict["loadId"] as? NSNumber)?.int64Value ?? 0
        tracksLoaded = false
        playStartHostTime = CACurrentMediaTime()
        renderedFirstFrame = false
        hasVideoTrack = false
        if player != nil || currentItem != nil || playerContainer?.playerLayer.player != nil {
            stopActivePipIfNeeded(emitJs: true)
            teardownActivePlayerAndLayer()
        }
        configureAudioSession()
        ensurePlayerHierarchy()
        levelsFetchTask?.cancel()
        levelsFetchTask = nil
        hlsLevels.removeAll()
        currentLevelIndex = -1
        pipRestoringUi = false
        currentRawUrl = rawUrl
        currentUpstreamUrl = LocalIosProxy.unwrapProxiedTarget(rawUrl, proxyBase: localProxy?.baseUrl ?? "")
        currentStreamUrlStr = streamUrl.absoluteString
        currentVideoOrientation = .up
        lastFilteredPixelBuffer = nil
        needsFilterReapply = true
        isFilterFrameInFlight = false
        audioTapAttached = false
        audioTapContext = nil

        active = true
        isLive = live
        if let rateNum = dict["rate"] as? NSNumber, rateNum.floatValue.isFinite {
            desiredRate = max(0.25, min(3.0, rateNum.floatValue))
        } else {
            desiredRate = 1.0
        }
        pendingSeekSec = (!live && startSec > 2.0) ? startSec : 0.0
        pendingAutoPlay = true
        nowTitle = title
        nowSubtitle = subtitle
        hasEmittedState = false

        shutterView?.isHidden = false
        filterView?.isHidden = true
        filterView?.layer.contents = nil
        if let wv = webView, let parent = wv.superview, let bg = backdropView {
            bg.frame = parent.bounds
            parent.insertSubview(bg, belowSubview: wv)
            bg.isHidden = false
            wv.isOpaque = false
            wv.scrollView.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.backgroundColor = .clear
            setNativeCutout(true)
        } else {
            backdropView?.isHidden = false
            if let wv = webView {
                wv.isOpaque = false
                wv.scrollView.isOpaque = false
                wv.backgroundColor = .clear
                wv.scrollView.backgroundColor = .clear
                setNativeCutout(true)
            }
        }

        let asset = AVURLAsset(url: streamUrl, options: [AVURLAssetPreferPreciseDurationAndTimingKey: false])
        let item = AVPlayerItem(asset: asset)
        // Prefer full peak bitrate immediately (master playlist is sorted highest-variant-first by LocalIosProxy)
        item.preferredPeakBitRate = 0
        sessionMaxQuality = maxQuality > 0 ? maxQuality : 0
        if #available(iOS 11.0, *) {
            item.preferredMaximumResolution = Self.resolutionCap(for: sessionMaxQuality)
        }
        if #available(iOS 14.0, *) {
            item.startsOnFirstEligibleVariant = true
        }
        item.preferredForwardBufferDuration = live ? 2.0 : 4.0
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = !live
        localProxy?.prewarm(url: rawUrl, headers: headers)
        currentItem = item
        audioTrackOptions.removeAll()
        subtitleTrackOptions.removeAll()

        let streamHost = streamUrl.host?.lowercased() ?? ""
        let isLoopbackStream = streamHost == "127.0.0.1" || streamHost == "localhost" || streamHost == "::1" || streamHost == "[::1]"

        let av = AVPlayer(playerItem: item)
        av.allowsExternalPlayback = !isLoopbackStream
        av.usesExternalPlaybackWhileExternalScreenIsActive = true
        av.automaticallyWaitsToMinimizeStalling = true
        av.volume = desiredVolume
        if #available(iOS 15.0, *) {
            av.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        }
        playerContainer?.playerLayer.player = av
        player = av
        installPlayerObservers(av)
        setupPipIfSupported()
        if let layer = playerContainer?.playerLayer {
            playerLayerReadyToken = layer.observe(\.isReadyForDisplay, options: [.initial, .new]) { [weak self] observedLayer, _ in
                let readyNow = observedLayer.isReadyForDisplay
                DispatchQueue.main.async {
                    guard let self = self, self.active, self.playbackGeneration == gen else { return }
                    if readyNow && !self.renderedFirstFrame {
                        self.renderedFirstFrame = true
                        self.hasVideoTrack = true
                        self.shutterView?.isHidden = true
                        self.reassertWebViewTransparent()
                        self.emitAvEvent(type: "state", force: true)
                    }
                }
            }
        }

        installItemObservers(item)
        loadAssetTracksAsync(for: item)
        if let cachedMaster = localProxy?.cachedMasterM3u8(forUrl: rawUrl) {
            let parsed = Self.parseHlsVariantLevels(cachedMaster)
            if !parsed.isEmpty {
                hlsLevels = parsed
            }
        }
        if hlsLevels.isEmpty && (!isLoopbackStream || localProxy == nil || (localProxy?.baseUrl.isEmpty ?? true)) {
            fetchHlsMasterLevelsIfNeeded(streamUrl: streamUrl, rawUrl: rawUrl, headers: headers, item: item)
        }
        setupRemoteCommandsIfNeeded()
        updateFilterPipeline()
        applyZoomLayout()
        setIdleAndHomeBar(playing: true)
        if pendingSeekSec > 0.0 {
            // Wait for .readyToPlay seek before starting playback so AVPlayer skips downloading t=0 segments on resume.
            player?.pause()
        } else {
            player?.playImmediately(atRate: desiredRate)
        }
        updateNowPlayingCenter(playing: true)
        emitAvEvent(type: "state", force: true)
    }

    private func setIdleAndHomeBar(playing: Bool) {
        DispatchQueue.main.async { [weak self] in
            UIApplication.shared.isIdleTimerDisabled = playing
            if let vc = self?.webView?.window?.rootViewController as? EasyPlayBridgeViewController {
                vc.setVideoPlaying(playing)
            }
        }
    }

    func pause() {
        onMain { [weak self] in
            guard let self = self, self.active else { return }
            self.pendingAutoPlay = false
            self.player?.pause()
            self.setIdleAndHomeBar(playing: false)
            self.updateNowPlayingCenter(playing: false)
            self.emitAvEvent(type: "state", force: true)
        }
    }

    func resume() {
        onMain { [weak self] in
            guard let self = self, self.active else { return }
            self.pendingAutoPlay = true
            self.configureAudioSession()
            self.setIdleAndHomeBar(playing: true)
            self.player?.playImmediately(atRate: self.desiredRate)
            self.updateNowPlayingCenter(playing: true)
            self.emitAvEvent(type: "state", force: true)
        }
    }

    func seek(to sec: Double, tolerance: CMTime = .zero) {
        guard active, sec.isFinite, let av = player else { return }
        let clamped = max(0.0, sec)
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        av.seek(to: target, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.updateNowPlayingCenter(playing: self.isCurrentlyPlaying())
                self.emitAvEvent(type: "state", force: true)
            }
        }
    }

    func setRate(_ rate: Float) {
        guard rate.isFinite else { return }
        desiredRate = max(0.25, min(3.0, rate))
        guard active, let av = player else { return }
        if av.timeControlStatus == .playing || av.timeControlStatus == .waitingToPlayAtSpecifiedRate {
            av.rate = desiredRate
            updateNowPlayingCenter(playing: isCurrentlyPlaying())
        }
    }

    func setVolume(_ vol: Float, boostPct: Float = 100.0) {
        guard vol.isFinite else { return }
        desiredVolume = max(0.0, min(1.0, vol))
        if boostPct.isFinite {
            desiredBoostPct = max(100.0, min(400.0, boostPct))
            audioDspParams.boostPct = desiredBoostPct
        }
        player?.volume = desiredVolume
        syncAudioTapState()
    }

    func setAudioDsp(json: String) {
        guard let data = json.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else { return }
        if let b = (dict["boost"] as? NSNumber)?.floatValue, b.isFinite {
            desiredBoostPct = max(100.0, min(400.0, b))
            audioDspParams.boostPct = desiredBoostPct
        }
        if let d = dict["dialogueBoost"] as? Bool { audioDspParams.dialogueBoost = d }
        if let n = dict["nightMode"] as? Bool { audioDspParams.nightMode = n }
        if let m = dict["mono"] as? Bool { audioDspParams.mono = m }
        if let eq = dict["eqGains"] as? [NSNumber] {
            let g: (Int) -> Float = { i in
                guard i < eq.count, eq[i].floatValue.isFinite else { return 0.0 }
                return max(-12.0, min(12.0, eq[i].floatValue))
            }
            audioDspParams.eqGains = (g(0), g(1), g(2), g(3), g(4))
        }
        player?.volume = desiredVolume
        syncAudioTapState()
    }

    private func syncAudioTapState() {
        audioTapContext?.update(audioDspParams)
        if active, let item = currentItem, !audioDspParams.isBypass, !audioTapAttached {
            attachAudioTapIfReady(to: item)
        }
    }

    private func attachAudioTapIfReady(to item: AVPlayerItem) {
        guard !audioTapAttached, !audioDspParams.isBypass else { return }
        guard item.asset.statusOfValue(forKey: "tracks", error: nil) == .loaded else { return }
        let audioTracks = item.asset.tracks(withMediaType: .audio)
        guard !audioTracks.isEmpty else { return }

        let tapCtx = AudioDspTapContext(initial: audioDspParams)
        let callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: Unmanaged.passUnretained(tapCtx).toOpaque(),
            init: epAudioTapInit,
            finalize: epAudioTapFinalize,
            prepare: epAudioTapPrepare,
            unprepare: epAudioTapUnprepare,
            process: epAudioTapProcess
        )
        let (status, createdTap) = withExtendedLifetime(tapCtx) {
            epInvokeAudioTapCreate(MTAudioProcessingTapCreate, callbacks: callbacks)
        }
        guard status == noErr, let createdTap = createdTap else { return }

        let mix = AVMutableAudioMix()
        var paramsList: [AVAudioMixInputParameters] = []
        for track in audioTracks {
            let inputParams = AVMutableAudioMixInputParameters(track: track)
            inputParams.audioTapProcessor = createdTap
            paramsList.append(inputParams)
        }
        mix.inputParameters = paramsList
        audioTapContext = tapCtx
        audioTapAttached = true
        item.audioMix = mix
    }

    private static func orientation(from t: CGAffineTransform) -> CGImagePropertyOrientation {
        let a = round(t.a)
        let b = round(t.b)
        let c = round(t.c)
        let d = round(t.d)
        if a == 0 && b == 1 && c == -1 && d == 0 { return .right }
        if a == 0 && b == -1 && c == 1 && d == 0 { return .left }
        if a == -1 && b == 0 && c == 0 && d == -1 { return .down }
        if a == -1 && b == 0 && c == 0 && d == 1 { return .upMirrored }
        if a == 1 && b == 0 && c == 0 && d == -1 { return .downMirrored }
        if a == 0 && b == 1 && c == 1 && d == 0 { return .leftMirrored }
        if a == 0 && b == -1 && c == -1 && d == 0 { return .rightMirrored }
        return .up
    }

    private func loadAssetTracksAsync(for item: AVPlayerItem) {
        let asset = item.asset
        asset.loadValuesAsynchronously(forKeys: ["tracks"]) { [weak self, weak item] in
            DispatchQueue.main.async {
                guard let self = self, let item = item, self.active, self.currentItem === item else { return }
                guard item.asset.statusOfValue(forKey: "tracks", error: nil) == .loaded else { return }
                let vTracks = item.asset.tracks(withMediaType: .video)
                self.tracksLoaded = true
                if !vTracks.isEmpty { self.hasVideoTrack = true }
                if let vTrack = vTracks.first {
                    let orient = Self.orientation(from: vTrack.preferredTransform)
                    if self.currentVideoOrientation != orient {
                        self.currentVideoOrientation = orient
                        self.needsFilterReapply = true
                    }
                }
                if self.hasVideoTrack && !self.renderedFirstFrame && self.playerContainer?.playerLayer.isReadyForDisplay == true {
                    self.renderedFirstFrame = true
                    self.shutterView?.isHidden = true
                }
                if !self.audioDspParams.isBypass {
                    self.attachAudioTapIfReady(to: item)
                }
            }
        }
    }

    func setVideoFilter(json: String) {
        guard let data = json.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else {
            videoFilterState = VideoFilterState()
            needsFilterReapply = true
            updateFilterPipeline()
            return
        }
        var next = VideoFilterState()
        if let v = (dict["brightness"] as? NSNumber)?.floatValue, v.isFinite { next.brightness = max(20.0, min(200.0, v)) }
        if let v = (dict["contrast"] as? NSNumber)?.floatValue, v.isFinite { next.contrast = max(20.0, min(200.0, v)) }
        if let v = (dict["saturation"] as? NSNumber)?.floatValue, v.isFinite { next.saturation = max(0.0, min(200.0, v)) }
        if let v = (dict["gamma"] as? NSNumber)?.floatValue, v.isFinite { next.gamma = max(50.0, min(200.0, v)) }
        if let v = (dict["warmth"] as? NSNumber)?.floatValue, v.isFinite { next.warmth = max(-40.0, min(40.0, v)) }
        if let v = (dict["sharpen"] as? NSNumber)?.floatValue, v.isFinite { next.sharpen = max(0.0, min(100.0, v)) }
        if let v = (dict["hue"] as? NSNumber)?.floatValue, v.isFinite { next.hue = max(-180.0, min(180.0, v)) }
        videoFilterState = next
        needsFilterReapply = true
        updateFilterPipeline()
    }

    func setZoom(mode: String) {
        let lower = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        currentZoomMode = lower.isEmpty ? "fit" : lower
        applyZoomLayout()
    }

    func setPinch(scale: Float, panX: Float, panY: Float) {
        pinchScale = CGFloat(max(0.5, min(3.0, Double(scale))))
        pinchPanX = CGFloat(max(-1.0, min(1.0, Double(panX))))
        pinchPanY = CGFloat(max(-1.0, min(1.0, Double(panY))))
        applyZoomLayout()
    }

    func setViewportInsets(top: CGFloat, right: CGFloat, bottom: CGFloat, left: CGFloat) {
        viewportInsets = UIEdgeInsets(
            top: max(0.0, top),
            left: max(0.0, left),
            bottom: max(0.0, bottom),
            right: max(0.0, right)
        )
        applyZoomLayout()
    }

    private func applyZoomLayout() {
        guard !isApplyingZoomLayout else { return }
        isApplyingZoomLayout = true
        defer { isApplyingZoomLayout = false }

        let lower = currentZoomMode
        let gravity: AVLayerVideoGravity
        let contentsGravity: CALayerContentsGravity
        var scale: CGFloat = 1.0
        var targetAspect: CGFloat?
        switch lower {
        case "crop", "fill", "zoom", "true":
            gravity = .resizeAspectFill
            contentsGravity = .resizeAspectFill
        case "stretch":
            gravity = .resize
            contentsGravity = .resize
        case "16:9":
            gravity = .resize
            contentsGravity = .resize
            targetAspect = 16.0 / 9.0
        case "4:3":
            gravity = .resize
            contentsGravity = .resize
            targetAspect = 4.0 / 3.0
        case "21:9":
            gravity = .resizeAspectFill
            contentsGravity = .resizeAspectFill
            scale = 1.32
        default:
            gravity = .resizeAspect
            contentsGravity = .resizeAspect
        }
        currentVideoGravity = gravity
        playerContainer?.playerLayer.videoGravity = gravity
        filterView?.layer.contentsGravity = contentsGravity

        let rawBounds = backdropView?.bounds ?? .zero
        var l = max(0.0, viewportInsets.left)
        var t = max(0.0, viewportInsets.top)
        var r = max(0.0, viewportInsets.right)
        var b = max(0.0, viewportInsets.bottom)
        if rawBounds.width > 120.0 && l + r > rawBounds.width - 120.0 {
            let avail = rawBounds.width - 120.0
            let s = avail / max(1.0, l + r)
            l *= s
            r = max(0.0, avail - l)
        }
        if rawBounds.height > 120.0 && t + b > rawBounds.height - 120.0 {
            let avail = rawBounds.height - 120.0
            let s = avail / max(1.0, t + b)
            t *= s
            b = max(0.0, avail - t)
        }
        let parentBounds = CGRect(
            x: rawBounds.origin.x + l,
            y: rawBounds.origin.y + t,
            width: max(0.0, rawBounds.width - l - r),
            height: max(0.0, rawBounds.height - t - b)
        )
        let frame: CGRect
        if let ratio = targetAspect, parentBounds.width > 1.0, parentBounds.height > 1.0 {
            let parentRatio = parentBounds.width / parentBounds.height
            if parentRatio > ratio {
                let h = parentBounds.height
                let w = h * ratio
                frame = CGRect(x: parentBounds.origin.x + (parentBounds.width - w) * 0.5, y: parentBounds.origin.y, width: w, height: h)
            } else {
                let w = parentBounds.width
                let h = w / ratio
                frame = CGRect(x: parentBounds.origin.x, y: parentBounds.origin.y + (parentBounds.height - h) * 0.5, width: w, height: h)
            }
        } else {
            frame = parentBounds
        }
        let targetBounds = CGRect(origin: .zero, size: frame.size)
        let targetCenter = CGPoint(x: frame.midX, y: frame.midY)
        let totalScale = scale * pinchScale
        let tx = pinchPanX * rawBounds.width
        let ty = pinchPanY * rawBounds.height
        let tf: CGAffineTransform
        if abs(totalScale - 1.0) > 0.01 || abs(tx) > 0.5 || abs(ty) > 0.5 {
            tf = CGAffineTransform(translationX: tx, y: ty).scaledBy(x: totalScale, y: totalScale)
        } else {
            tf = .identity
        }
        let applyToView: (UIView) -> Void = { v in
            if v.bounds != targetBounds { v.bounds = targetBounds }
            if v.center != targetCenter { v.center = targetCenter }
            if v.transform != tf { v.transform = tf }
        }
        if let pc = playerContainer { applyToView(pc) }
        if let sv = shutterView, sv.frame != rawBounds { sv.frame = rawBounds }
        if let fv = filterView { applyToView(fv) }
    }

    func startPiP() {
        guard active else { return }
        if pipController == nil {
            setupPipIfSupported()
        }
        guard let pip = pipController, AVPictureInPictureController.isPictureInPictureSupported() else { return }
        if !pip.isPictureInPictureActive {
            pip.startPictureInPicture()
        }
    }

    func stopPiP() {
        guard let pip = pipController, pip.isPictureInPictureActive else { return }
        if active {
            pipRestoringUi = true
        }
        pip.stopPictureInPicture()
    }

    func setBrightness(level: Float) {
        if !level.isFinite || level < 0 {
            if let prev = savedScreenBrightness {
                UIScreen.main.brightness = prev
                savedScreenBrightness = nil
            }
            return
        }
        if savedScreenBrightness == nil {
            savedScreenBrightness = UIScreen.main.brightness
        }
        UIScreen.main.brightness = CGFloat(max(0.01, min(1.0, level)))
    }

    func setOrientation(mode: String) {
        let lower = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let mask: UIInterfaceOrientationMask
        if lower == "landscape" {
            mask = .landscape
        } else if lower == "portrait" {
            mask = .portrait
        } else {
            mask = .allButUpsideDown
        }
        onMain { [weak self] in
            guard let self = self else { return }
            if #available(iOS 16.0, *) {
                let windowScene = self.webView?.window?.windowScene
                    ?? (UIApplication.shared.connectedScenes.first { $0.activationState == .foregroundActive } as? UIWindowScene)
                    ?? (UIApplication.shared.connectedScenes.first as? UIWindowScene)
                guard let scene = windowScene else { return }
                let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mask)
                scene.requestGeometryUpdate(prefs) { _ in }
                self.webView?.window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            } else {
                UIViewController.attemptRotationToDeviceOrientation()
            }
        }
    }

    private static func resolutionCap(for maxQuality: Int) -> CGSize {
        if maxQuality <= 0 { return .zero }
        let maxWidth = max(maxQuality * 2, Int(round(Double(maxQuality) * 16.0 / 9.0)))
        return CGSize(width: maxWidth, height: maxQuality)
    }

    func avSetQuality(index: Int) {
        guard active, let item = currentItem else { return }
        if index < 0 || index >= hlsLevels.count {
            currentLevelIndex = -1
            item.preferredPeakBitRate = 0
            if #available(iOS 11.0, *) {
                item.preferredMaximumResolution = Self.resolutionCap(for: sessionMaxQuality)
            }
        } else {
            let lvl = hlsLevels[index]
            currentLevelIndex = index
            item.preferredPeakBitRate = lvl.bitrate > 0 ? Double(lvl.bitrate) : 0
            if #available(iOS 11.0, *) {
                item.preferredMaximumResolution = (lvl.width > 0 && lvl.height > 0)
                    ? CGSize(width: lvl.width, height: lvl.height)
                    : .zero
            }
        }
        emitTracks(for: item)
        // Flush buffered segments of the previous quality immediately on VOD streams.
        if !isLive, item.status == .readyToPlay, let av = player {
            let cur = av.currentTime()
            if cur.isValid && cur.isNumeric {
                let sec = CMTimeGetSeconds(cur)
                if sec.isFinite && sec > 0.05 {
                    let nudge = CMTime(seconds: max(0.0, sec - 0.001), preferredTimescale: 600)
                    av.seek(to: nudge, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                        DispatchQueue.main.async {
                            guard let self = self, self.active, self.currentItem === item else { return }
                            self.updateNowPlayingCenter(playing: self.isCurrentlyPlaying())
                            self.emitAvEvent(type: "state", force: true)
                        }
                    }
                }
            }
        }
    }

    func setAudioTrack(index: Int) {
        guard active, let item = currentItem,
              let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .audible),
              index >= 0, index < audioTrackOptions.count else { return }
        item.select(audioTrackOptions[index], in: group)
        emitTracks(for: item)
    }

    func setSubtitleTrack(index: Int) {
        guard active, let item = currentItem,
              let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible) else { return }
        if index < 0 {
            item.select(nil, in: group)
        } else if index < subtitleTrackOptions.count {
            item.select(subtitleTrackOptions[index], in: group)
        }
        emitTracks(for: item)
    }

    private static func collectTrackOptions(
        from item: AVPlayerItem,
        characteristic: AVMediaCharacteristic,
        fallbackPrefix: String,
        skipForced: Bool,
        into storage: inout [AVMediaSelectionOption]
    ) -> (items: [[String: Any]], selected: Int) {
        storage.removeAll()
        var list: [[String: Any]] = []
        var selected = -1
        guard let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: characteristic) else {
            return (list, selected)
        }
        let currentOpt = item.currentMediaSelection.selectedMediaOption(in: group)
        for opt in group.options {
            if skipForced && opt.hasMediaCharacteristic(.containsOnlyForcedSubtitles) { continue }
            let idx = storage.count
            storage.append(opt)
            let sel = (opt == currentOpt)
            if sel { selected = idx }
            let lang = opt.extendedLanguageTag ?? opt.locale?.languageCode ?? ""
            let name = opt.displayName.isEmpty ? (lang.isEmpty ? "\(fallbackPrefix) \(idx + 1)" : lang.uppercased()) : opt.displayName
            list.append(["id": idx, "name": name, "lang": lang, "selected": sel])
        }
        return (list, selected)
    }

    private func handleMasterM3u8FromProxy(targetUrl: String, finalUrl: String, text: String) {
        let parsed = Self.parseHlsVariantLevels(text)
        guard !parsed.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.active, let item = self.currentItem else { return }
            let matchesCurrent = (!self.currentUpstreamUrl.isEmpty && (targetUrl == self.currentUpstreamUrl || finalUrl == self.currentUpstreamUrl))
                || (!self.currentRawUrl.isEmpty && (targetUrl == self.currentRawUrl || finalUrl == self.currentRawUrl))
                || (!self.currentStreamUrlStr.isEmpty && (targetUrl == self.currentStreamUrlStr || finalUrl == self.currentStreamUrlStr))
            guard matchesCurrent else { return }
            self.levelsFetchTask?.cancel()
            self.levelsFetchTask = nil
            self.hlsLevels = parsed
            self.emitTracks(for: item)
        }
    }

    private func fetchHlsMasterLevelsIfNeeded(streamUrl: URL, rawUrl: String, headers: [String: String], item: AVPlayerItem) {
        let lowerRaw = rawUrl.lowercased()
        let lowerStream = streamUrl.absoluteString.lowercased()
        guard lowerRaw.contains(".m3u8") || lowerRaw.contains("mpegurl")
                || lowerStream.contains(".m3u8") || lowerStream.contains("mpegurl") else {
            return
        }
        var req = URLRequest(url: streamUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4.0)
        let host = streamUrl.host?.lowercased() ?? ""
        let isLoopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
        if !isLoopback {
            for (k, v) in headers where !v.isEmpty {
                req.setValue(v, forHTTPHeaderField: k)
            }
        }
        let task = URLSession.shared.dataTask(with: req) { [weak self, weak item] data, _, _ in
            guard let self = self,
                  let data = data,
                  let text = String(data: data, encoding: .utf8),
                  text.contains("#EXT-X-STREAM-INF") else {
                return
            }
            let parsed = Self.parseHlsVariantLevels(text)
            guard !parsed.isEmpty else { return }
            DispatchQueue.main.async { [weak self, weak item] in
                guard let self = self,
                      let item = item,
                      self.active,
                      self.currentItem === item else {
                    return
                }
                self.hlsLevels = parsed
                self.emitTracks(for: item)
            }
        }
        levelsFetchTask = task
        task.resume()
    }

    private static func parseHlsVariantLevels(_ text: String) -> [HlsVariantLevel] {
        struct RawVariant {
            let width: Int
            let height: Int
            let bitrate: Int
            let frameRate: Int
        }
        var rawVariants: [RawVariant] = []
        var pendingInf: String?
        for rawLine in text.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            var line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("\u{FEFF}") { line = String(line.dropFirst()) }
            if line.isEmpty { continue }
            if line.uppercased().hasPrefix("#EXT-X-STREAM-INF:") {
                pendingInf = line
            } else if !line.hasPrefix("#"), let inf = pendingInf {
                pendingInf = nil
                let ns = inf as NSString
                let fullRange = NSRange(location: 0, length: ns.length)
                var w = 0
                var h = 0
                if let rm = hlsResRegex?.firstMatch(in: inf, options: [], range: fullRange), rm.numberOfRanges >= 3 {
                    let rw = Int(ns.substring(with: rm.range(at: 1))) ?? 0
                    let rh = Int(ns.substring(with: rm.range(at: 2))) ?? 0
                    let widthTier = rw >= 3800 ? 2160 : (rw >= 2500 ? 1440 : (rw >= 1900 ? 1080 : (rw >= 1260 ? 720 : 0)))
                    w = rw
                    h = max(rh, widthTier)
                }
                var bw = 0
                if let bm = hlsBwRegex?.firstMatch(in: inf, options: [], range: fullRange), bm.numberOfRanges >= 2 {
                    bw = Int(ns.substring(with: bm.range(at: 1))) ?? 0
                } else if let abm = hlsAvgBwRegex?.firstMatch(in: inf, options: [], range: fullRange), abm.numberOfRanges >= 2 {
                    bw = Int(ns.substring(with: abm.range(at: 1))) ?? 0
                }
                if h == 0 && bw > 0 {
                    h = bw >= 9_000_000 ? 2160 : (bw >= 3_500_000 ? 1080 : (bw >= 1_500_000 ? 720 : (bw >= 600_000 ? 480 : 360)))
                }
                var fps = 0
                if let fm = hlsFpsRegex?.firstMatch(in: inf, options: [], range: fullRange), fm.numberOfRanges >= 2 {
                    if let d = Double(ns.substring(with: fm.range(at: 1))), d.isFinite {
                        fps = Int(round(d))
                    }
                }
                if h > 0 || bw > 0 {
                    rawVariants.append(RawVariant(width: w, height: h, bitrate: bw, frameRate: fps))
                }
            }
        }
        let sorted = rawVariants.sorted { a, b in
            if a.height != b.height { return a.height > b.height }
            return a.bitrate > b.bitrate
        }
        var seen = Set<String>()
        var out: [HlsVariantLevel] = []
        for v in sorted {
            let key = "\(v.height):\(v.bitrate)"
            if !seen.insert(key).inserted { continue }
            let label: String
            if v.height >= 2100 {
                label = "4K"
            } else if v.height > 0 {
                label = "\(v.height)p"
            } else if v.bitrate > 0 {
                label = "\(Int(round(Double(v.bitrate) / 1000.0))) kbps"
            } else {
                label = "Auto"
            }
            out.append(HlsVariantLevel(index: out.count, width: v.width, height: v.height, bitrate: v.bitrate, frameRate: v.frameRate, label: label))
        }
        return out
    }

    private func emitTracks(for item: AVPlayerItem) {
        let audio = Self.collectTrackOptions(from: item, characteristic: .audible, fallbackPrefix: "Audio", skipForced: false, into: &audioTrackOptions)
        let sub = Self.collectTrackOptions(from: item, characteristic: .legible, fallbackPrefix: "Subtitle", skipForced: true, into: &subtitleTrackOptions)
        let levelsArray: [[String: Any]] = hlsLevels.map { lvl in
            return [
                "index": lvl.index,
                "width": lvl.width,
                "height": lvl.height,
                "bitrate": lvl.bitrate,
                "frameRate": lvl.frameRate,
                "label": lvl.label,
                "selected": lvl.index == currentLevelIndex
            ]
        }
        let payload: [String: Any] = [
            "type": "tracks",
            "levels": levelsArray,
            "currentLevel": currentLevelIndex,
            "audioTracks": audio.items,
            "selectedAudio": audio.selected,
            "subtitleTracks": sub.items,
            "selectedSubtitle": sub.selected
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else { return }
        evalJs("window.dispatchEvent(new CustomEvent('easyplay:av',{detail:\(json)}))")
    }

    func showAirPlayPicker() {
        ensureRoutePicker()
        guard let picker = routePickerView else { return }
        positionRoutePicker(picker)
        for subview in picker.subviews {
            if let button = subview as? UIButton {
                button.sendActions(for: .touchUpInside)
                break
            }
        }
    }

    private func stopActivePipIfNeeded(emitJs: Bool) {
        let wasPip = pipActive || (pipController?.isPictureInPictureActive ?? false)
        if let pip = pipController, pip.isPictureInPictureActive {
            pip.stopPictureInPicture()
        }
        pipActive = false
        pipRestoringUi = false
        if emitJs && wasPip {
            emitAvEvent(type: "pip", force: true)
            evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:false}))")
        }
    }

    private func teardownActivePlayerAndLayer() {
        playerLayerReadyToken?.invalidate()
        playerLayerReadyToken = nil
        teardownCurrentItemObservers()
        teardownPlayerObservers()
        pipController?.delegate = nil
        pipController = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        currentItem = nil
        playerContainer?.playerLayer.player = nil
        playerContainer?.removeFromSuperview()
        playerContainer = nil
    }

    private func resetPlaybackState(fullTeardown: Bool) {
        playbackGeneration &+= 1
        renderedFirstFrame = false
        hasVideoTrack = false
        levelsFetchTask?.cancel()
        levelsFetchTask = nil
        hlsLevels.removeAll()
        currentLevelIndex = -1
        sessionMaxQuality = 0
        active = false
        stopActivePipIfNeeded(emitJs: !fullTeardown)
        viewportInsets = .zero
        hasEmittedState = false
        audioTrackOptions.removeAll()
        subtitleTrackOptions.removeAll()
        setIdleAndHomeBar(playing: false)
        if let prevBrightness = savedScreenBrightness {
            UIScreen.main.brightness = prevBrightness
            savedScreenBrightness = nil
        }
        if !fullTeardown {
            isLive = false
            pendingSeekSec = 0.0
        }
        if fullTeardown {
            teardownRemoteCommands()
        }
        currentRawUrl = ""
        currentUpstreamUrl = ""
        currentStreamUrlStr = ""
        currentVideoOrientation = .up
        lastFilteredPixelBuffer = nil
        needsFilterReapply = true
        isFilterFrameInFlight = false
        audioTapAttached = false
        audioTapContext = nil
        teardownActivePlayerAndLayer()
        stopFilterDisplayLink()
        filterView?.isHidden = true
        filterView?.layer.contents = nil
        if fullTeardown {
            routePickerView?.removeFromSuperview()
            routePickerView = nil
            shutterView?.removeFromSuperview()
            shutterView = nil
            filterView?.removeFromSuperview()
            filterView = nil
            backdropView?.removeFromSuperview()
            backdropView = nil
            detachBridgeOnly()
        } else {
            shutterView?.isHidden = false
            backdropView?.isHidden = true
            setNativeCutout(false)
            if let wv = webView {
                wv.isOpaque = true
                wv.scrollView.isOpaque = true
                wv.backgroundColor = Self.defaultBgColor
                wv.scrollView.backgroundColor = Self.defaultBgColor
            }
        }
        clearNowPlayingCenter()
    }

    func stop() {
        onMain { [weak self] in
            self?.resetPlaybackState(fullTeardown: false)
        }
    }

    func destroy() {
        onMain { [weak self] in
            self?.resetPlaybackState(fullTeardown: true)
        }
    }

    private func detachBridgeOnly() {
        if let wv = webView, bridgeInstalled {
            wv.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageHandlerName)
            wv.configuration.userContentController.removeScriptMessageHandler(forName: Self.epAvHandlerName)
        }
        bridgeInstalled = false
    }

    var isVoiceChatActive: Bool {
        voiceChatLock.lock()
        let v = _voiceChatActive
        voiceChatLock.unlock()
        return v
    }

    func setVoiceChat(active: Bool) {
        voiceChatLock.lock()
        let wasActive = _voiceChatActive
        _voiceChatActive = active
        if active {
            _ownsVoiceChatAudioSession = true
            _shouldRestorePlaybackAudioSession = false
        } else if wasActive || _ownsVoiceChatAudioSession {
            _shouldRestorePlaybackAudioSession = true
        }
        voiceChatLock.unlock()
        configureAudioSession()
    }

    func configureAudioSession() {
        voiceChatLock.lock()
        let voiceChat = _voiceChatActive
        let restorePlayback = !voiceChat && (_shouldRestorePlaybackAudioSession || _ownsVoiceChatAudioSession)
        if restorePlayback {
            _ownsVoiceChatAudioSession = false
            _shouldRestorePlaybackAudioSession = false
        }
        voiceChatLock.unlock()
        audioSessionQueue.async {
            let session = AVAudioSession.sharedInstance()
            do {
                if voiceChat {
                    if session.category != .playAndRecord || session.mode != .videoChat {
                        try session.setCategory(
                            .playAndRecord,
                            mode: .videoChat,
                            options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .mixWithOthers]
                        )
                    }
                    try session.setActive(true)
                    return
                }
                if !restorePlayback && session.category == .playAndRecord {
                    try session.setActive(true)
                    return
                }
                if session.category != .playback || session.mode != .moviePlayback {
                    try session.setCategory(.playback, mode: .moviePlayback, options: [])
                }
                try session.setActive(true)
            } catch {}
        }
    }

    private func ensurePlayerContainer() {
        guard playerContainer == nil, let bg = backdropView else { return }
        let pv = PlayerContainerView(frame: bg.bounds)
        pv.backgroundColor = .clear
        pv.isUserInteractionEnabled = false
        pv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        pv.playerLayer.videoGravity = currentVideoGravity
        if let sv = shutterView {
            bg.insertSubview(pv, belowSubview: sv)
        } else if let fv = filterView {
            bg.insertSubview(pv, belowSubview: fv)
        } else {
            bg.insertSubview(pv, at: 0)
        }
        playerContainer = pv
    }

    private func ensurePlayerHierarchy() {
        guard let wv = webView, let parent = wv.superview else { return }
        if backdropView != nil {
            ensurePlayerContainer()
            return
        }
        let bg = BackdropContainerView(frame: parent.bounds)
        bg.backgroundColor = .black
        bg.isHidden = true
        bg.isUserInteractionEnabled = false
        bg.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        bg.onLayout = { [weak self] in
            self?.applyZoomLayout()
        }

        let sv = UIView(frame: bg.bounds)
        sv.backgroundColor = .black
        sv.isHidden = false
        sv.isUserInteractionEnabled = false
        sv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        bg.addSubview(sv)

        let fv = UIView(frame: bg.bounds)
        fv.backgroundColor = .black
        fv.isHidden = true
        fv.isUserInteractionEnabled = false
        fv.clipsToBounds = true
        fv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        fv.layer.contentsGravity = .resizeAspect
        bg.addSubview(fv)

        parent.insertSubview(bg, belowSubview: wv)
        backdropView = bg
        shutterView = sv
        filterView = fv
        ensurePlayerContainer()
        ensureRoutePicker()
        applyZoomLayout()
    }

    private func stopFilterDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
        isFilterFrameInFlight = false
    }

    private func updateFilterPipeline() {
        guard active, !pipActive, !videoFilterState.isIdentity, let item = currentItem else {
            stopFilterDisplayLink()
            lastFilteredPixelBuffer = nil
            filterView?.isHidden = true
            filterView?.layer.contents = nil
            return
        }
        if videoOutput == nil || !item.outputs.contains(where: { $0 === self.videoOutput }) {
            let attrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
                kCVPixelBufferMetalCompatibilityKey as String: true
            ]
            let out = AVPlayerItemVideoOutput(pixelBufferAttributes: attrs)
            item.add(out)
            videoOutput = out
        }
        needsFilterReapply = true
        applyZoomLayout()
        if displayLink == nil {
            let proxy = WeakDisplayLinkTarget(target: self)
            let link = CADisplayLink(target: proxy, selector: #selector(WeakDisplayLinkTarget.step(_:)))
            link.add(to: .main, forMode: .common)
            displayLink = link
        }
    }

    fileprivate func renderFilteredFrame(_ link: CADisplayLink) {
        guard active, !pipActive, !videoFilterState.isIdentity,
              let output = videoOutput, let fv = filterView else {
            stopFilterDisplayLink()
            return
        }
        if isFilterFrameInFlight { return }

        let itemTime = output.itemTime(forHostTime: CACurrentMediaTime())
        var pixelBuffer: CVPixelBuffer?
        if itemTime.isValid, output.hasNewPixelBuffer(forItemTime: itemTime),
           let px = output.copyPixelBuffer(forItemTime: itemTime, itemTimeForDisplay: nil) {
            lastFilteredPixelBuffer = px
            pixelBuffer = px
            needsFilterReapply = true
        } else if needsFilterReapply {
            if let prev = lastFilteredPixelBuffer {
                pixelBuffer = prev
            } else {
                let fallbackTime = itemTime.isValid ? itemTime : (currentItem?.currentTime() ?? .invalid)
                if fallbackTime.isValid,
                   let px = output.copyPixelBuffer(forItemTime: fallbackTime, itemTimeForDisplay: nil) {
                    lastFilteredPixelBuffer = px
                    pixelBuffer = px
                }
            }
        }

        guard needsFilterReapply, let px = pixelBuffer else { return }

        let st = videoFilterState
        let orient = currentVideoOrientation
        let gen = playbackGeneration
        needsFilterReapply = false
        isFilterFrameInFlight = true

        filterQueue.async { [weak self, weak fv] in
            guard let self = self else { return }
            var ci = CIImage(cvPixelBuffer: px)
            if orient != .up {
                ci = ci.oriented(orient)
            }

            if (st.saturation != 100.0 || st.contrast != 100.0), let f = self.colorControlsFilter {
                f.setValue(ci, forKey: kCIInputImageKey)
                f.setValue(NSNumber(value: Double(st.saturation / 100.0)), forKey: kCIInputSaturationKey)
                f.setValue(NSNumber(value: Double(st.contrast / 100.0)), forKey: kCIInputContrastKey)
                f.setValue(NSNumber(value: 0.0), forKey: kCIInputBrightnessKey)
                if let out = f.outputImage { ci = out }
                f.setValue(nil, forKey: kCIInputImageKey)
            }
            if (st.brightness != 100.0 || st.warmth != 0.0), let f = self.colorMatrixFilter {
                let b = CGFloat(st.brightness / 100.0)
                let w = CGFloat(st.warmth)
                let rScale = w > 0 ? (1.0 + 0.004 * w) : (w < 0 ? (1.0 + 0.003 * w) : 1.0)
                let gScale = w > 0 ? (1.0 + 0.001 * w) : 1.0
                let bScale = w > 0 ? max(0.55, 1.0 - 0.006 * w) : (w < 0 ? (1.0 - 0.004 * w) : 1.0)
                f.setValue(ci, forKey: kCIInputImageKey)
                f.setValue(CIVector(x: b * rScale, y: 0, z: 0, w: 0), forKey: "inputRVector")
                f.setValue(CIVector(x: 0, y: b * gScale, z: 0, w: 0), forKey: "inputGVector")
                f.setValue(CIVector(x: 0, y: 0, z: b * bScale, w: 0), forKey: "inputBVector")
                f.setValue(CIVector(x: 0, y: 0, z: 0, w: 1), forKey: "inputAVector")
                if let out = f.outputImage { ci = out }
                f.setValue(nil, forKey: kCIInputImageKey)
            }
            if st.gamma != 100.0, let f = self.gammaAdjustFilter {
                f.setValue(ci, forKey: kCIInputImageKey)
                f.setValue(NSNumber(value: Double(100.0 / max(50.0, st.gamma))), forKey: "inputPower")
                if let out = f.outputImage { ci = out }
                f.setValue(nil, forKey: kCIInputImageKey)
            }
            let effHue = st.hue + (st.warmth < 0 ? st.warmth * 0.45 : 0.0)
            if abs(effHue) > 0.01, let f = self.hueAdjustFilter {
                f.setValue(ci, forKey: kCIInputImageKey)
                f.setValue(NSNumber(value: Double(effHue) * Double.pi / 180.0), forKey: kCIInputAngleKey)
                if let out = f.outputImage { ci = out }
                f.setValue(nil, forKey: kCIInputImageKey)
            }
            if st.sharpen > 0.0, let f = self.sharpenFilter {
                f.setValue(ci, forKey: kCIInputImageKey)
                f.setValue(NSNumber(value: Double(st.sharpen / 100.0) * 1.2), forKey: kCIInputSharpnessKey)
                if let out = f.outputImage { ci = out }
                f.setValue(nil, forKey: kCIInputImageKey)
            }
            let extent = ci.extent
            let cgImg = !extent.isEmpty ? self.ciContext.createCGImage(ci, from: extent) : nil
            DispatchQueue.main.async { [weak self, weak fv] in
                guard let self = self, self.playbackGeneration == gen else { return }
                self.isFilterFrameInFlight = false
                guard self.active, !self.pipActive, !self.videoFilterState.isIdentity,
                      let fv = fv, self.filterView === fv, let cgImg = cgImg else {
                    return
                }
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                fv.layer.contents = cgImg
                fv.isHidden = false
                let lifted = !self.renderedFirstFrame
                if lifted {
                    self.renderedFirstFrame = true
                    self.hasVideoTrack = true
                    self.shutterView?.isHidden = true
                }
                CATransaction.commit()
                if lifted {
                    self.emitAvEvent(type: "state", force: true)
                }
            }
        }
    }

    private func positionRoutePicker(_ picker: AVRoutePickerView) {
        guard let parent = picker.superview else { return }
        let size: CGFloat = 44.0
        let x = floor((parent.bounds.width - size) * 0.5)
        let y = floor((parent.bounds.height - size) * 0.5)
        picker.frame = CGRect(x: max(0.0, x), y: max(0.0, y), width: size, height: size)
    }

    private func ensureRoutePicker() {
        if let existing = routePickerView {
            if existing.superview == nil, let parent = webView?.superview ?? webView ?? backdropView {
                parent.addSubview(existing)
            }
            positionRoutePicker(existing)
            return
        }
        let host = webView?.superview ?? webView ?? backdropView
        guard let parent = host else { return }
        let picker = AVRoutePickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        picker.prioritizesVideoDevices = true
        picker.alpha = 0.01
        picker.isHidden = false
        picker.isUserInteractionEnabled = false
        picker.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin, .flexibleTopMargin, .flexibleBottomMargin]
        parent.addSubview(picker)
        positionRoutePicker(picker)
        routePickerView = picker
    }

    private static func isAlreadyProxiedPath(_ path: String) -> Bool {
        let lower = path.lowercased()
        return lower == "/api/proxy" || lower.hasPrefix("/api/proxy/") || lower.hasSuffix("/api/proxy")
    }

    private func setupPipIfSupported() {
        guard pipController == nil,
              AVPictureInPictureController.isPictureInPictureSupported(),
              let layer = playerContainer?.playerLayer else { return }
        let pip = AVPictureInPictureController(playerLayer: layer)
        pip?.delegate = self
        if #available(iOS 14.2, *) {
            pip?.canStartPictureInPictureAutomaticallyFromInline = true
        }
        pipController = pip
    }

    private func setNativeCutout(_ on: Bool) {
        let cls = on ? "add" : "remove"
        evalJs("(function(){try{document.documentElement.classList.\(cls)('ep-native-av');requestAnimationFrame(function(){void document.documentElement.offsetHeight;});}catch(e){}})()")
    }

    private func reassertWebViewTransparent() {
        if let wv = webView {
            wv.isOpaque = false
            wv.scrollView.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.backgroundColor = .clear
        }
        setNativeCutout(true)
    }

    private func maybeLiftShutterFallback(_ av: AVPlayer) -> Bool {
        guard !renderedFirstFrame, active else { return false }
        let ready = playerContainer?.playerLayer.isReadyForDisplay == true
        let timedOutPlaying = av.timeControlStatus == .playing && (CACurrentMediaTime() - playStartHostTime) >= 1.5
        if ready || timedOutPlaying {
            renderedFirstFrame = true
            if ready { hasVideoTrack = true }
            shutterView?.isHidden = true
            reassertWebViewTransparent()
            return true
        }
        return false
    }

    func handleAppDidBecomeActive() {
        onMain { [weak self] in
            guard let self = self, self.active else { return }
            self.reassertWebViewTransparent()
            if let av = self.player, let container = self.playerContainer, container.playerLayer.player !== av {
                container.playerLayer.player = av
            }
            if let av = self.player, self.maybeLiftShutterFallback(av) {
                self.emitAvEvent(type: "state", force: true)
            }
        }
    }

    private func installPlayerObservers(_ av: AVPlayer) {
        teardownPlayerObservers()
        let gen = playbackGeneration
        let interval = CMTime(seconds: 0.35, preferredTimescale: 600)
        timeObserverToken = av.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self, weak av] _ in
            guard let self = self, let av = av, self.active, self.playbackGeneration == gen, self.player === av else { return }
            let lifted = self.maybeLiftShutterFallback(av)
            self.emitAvEvent(type: "state", force: lifted)
        }
        playerStatusToken = av.observe(\.timeControlStatus, options: [.new]) { [weak self] observedAv, _ in
            DispatchQueue.main.async {
                guard let self = self, self.active, self.playbackGeneration == gen, self.player === observedAv else { return }
                if observedAv.timeControlStatus == .playing {
                    if !self.isLive, let curItem = self.currentItem, curItem.preferredForwardBufferDuration < 12.0 {
                        curItem.preferredForwardBufferDuration = 12.0
                    }
                    if abs(observedAv.rate - self.desiredRate) > 0.01 {
                        observedAv.rate = self.desiredRate
                    }
                }
                let lifted = self.maybeLiftShutterFallback(observedAv)
                self.updateNowPlayingCenter(playing: self.isCurrentlyPlaying())
                self.emitAvEvent(type: "state", force: lifted)
            }
        }
    }

    private func installItemObservers(_ item: AVPlayerItem) {
        let gen = playbackGeneration
        let statusObs = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self = self, self.active, self.playbackGeneration == gen, self.currentItem === observed else { return }
                switch observed.status {
                case .readyToPlay:
                    if observed.asset.statusOfValue(forKey: "tracks", error: nil) == .loaded {
                        let vTracks = observed.asset.tracks(withMediaType: .video)
                        if !vTracks.isEmpty { self.hasVideoTrack = true }
                        if let vTrack = vTracks.first {
                            let orient = Self.orientation(from: vTrack.preferredTransform)
                            if self.currentVideoOrientation != orient {
                                self.currentVideoOrientation = orient
                                self.needsFilterReapply = true
                            }
                        }
                        if self.hasVideoTrack && !self.renderedFirstFrame && self.playerContainer?.playerLayer.isReadyForDisplay == true {
                            self.renderedFirstFrame = true
                            self.shutterView?.isHidden = true
                        }
                        if !self.audioDspParams.isBypass {
                            self.attachAudioTapIfReady(to: observed)
                        }
                    }
                    if self.pendingSeekSec > 0.0 {
                        let seekTarget = self.pendingSeekSec
                        self.pendingSeekSec = 0.0
                        let clamped = max(0.0, seekTarget)
                        let target = CMTime(seconds: clamped, preferredTimescale: 600)
                        let shouldPlay = self.pendingAutoPlay
                        let tol = CMTime(seconds: 2, preferredTimescale: 600)
                        self.player?.seek(to: target, toleranceBefore: tol, toleranceAfter: tol) { [weak self] _ in
                            DispatchQueue.main.async {
                                guard let self = self, self.active, self.currentItem === observed else { return }
                                if shouldPlay && self.pendingAutoPlay {
                                    self.player?.playImmediately(atRate: self.desiredRate)
                                }
                                self.updateNowPlayingCenter(playing: self.isCurrentlyPlaying())
                                self.emitAvEvent(type: "state", force: true)
                            }
                        }
                    } else if let av = self.player, av.timeControlStatus != .paused, abs(av.rate - self.desiredRate) > 0.01 {
                        av.rate = self.desiredRate
                    }
                    self.updateNowPlayingCenter(playing: self.isCurrentlyPlaying())
                    self.emitTracks(for: observed)
                    self.emitAvEvent(type: "state")
                case .failed:
                    self.setIdleAndHomeBar(playing: false)
                    let msg = observed.error?.localizedDescription ?? "AVPlayer failed to load stream"
                    self.emitAvEvent(type: "error", error: msg)
                default:
                    break
                }
            }
        }
        let emptyObs = item.observe(\.isPlaybackBufferEmpty, options: [.new]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self = self, self.active, self.playbackGeneration == gen, self.currentItem === observed else { return }
                self.emitAvEvent(type: "state")
            }
        }
        let keepUpObs = item.observe(\.isPlaybackLikelyToKeepUp, options: [.new]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self = self, self.active, self.playbackGeneration == gen, self.currentItem === observed else { return }
                self.emitAvEvent(type: "state")
            }
        }
        itemKvoTokens.append(contentsOf: [statusObs, emptyObs, keepUpObs])

        let nc = NotificationCenter.default
        endObserver = nc.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self, weak item] _ in
            guard let self = self, let item = item, self.active, self.playbackGeneration == gen, self.currentItem === item else { return }
            self.setIdleAndHomeBar(playing: false)
            self.updateNowPlayingCenter(playing: false)
            self.emitAvEvent(type: "ended")
        }
        failObserver = nc.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self, weak item] note in
            guard let self = self, let item = item, self.active, self.playbackGeneration == gen, self.currentItem === item else { return }
            self.setIdleAndHomeBar(playing: false)
            let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            self.emitAvEvent(type: "error", error: err?.localizedDescription ?? "Playback failed")
        }
    }

    private func teardownCurrentItemObservers() {
        stopFilterDisplayLink()
        if let out = videoOutput, let item = currentItem {
            item.remove(out)
        }
        videoOutput = nil
        lastFilteredPixelBuffer = nil
        if let obs = endObserver {
            NotificationCenter.default.removeObserver(obs)
            endObserver = nil
        }
        if let obs = failObserver {
            NotificationCenter.default.removeObserver(obs)
            failObserver = nil
        }
        itemKvoTokens.removeAll()
    }

    private func teardownPlayerObservers() {
        if let token = timeObserverToken, let av = player {
            av.removeTimeObserver(token)
        }
        timeObserverToken = nil
        playerStatusToken = nil
        itemKvoTokens.removeAll()
    }

    private func registerRemoteCommand(
        _ command: MPRemoteCommand,
        handler: @escaping (NativeAvPlayer, MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus
    ) {
        command.isEnabled = true
        let target = command.addTarget { [weak self] event in
            guard let self = self else { return .commandFailed }
            return handler(self, event)
        }
        remoteTargets.append((command, target))
    }

    private func setupRemoteCommandsIfNeeded() {
        guard remoteTargets.isEmpty else { return }
        let cc = MPRemoteCommandCenter.shared()
        registerRemoteCommand(cc.playCommand) { me, _ in
            if me.active { me.resume() } else { me.evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'play'}}))") }
            return .success
        }
        registerRemoteCommand(cc.pauseCommand) { me, _ in
            if me.active { me.pause() } else { me.evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'pause'}}))") }
            return .success
        }
        registerRemoteCommand(cc.togglePlayPauseCommand) { me, _ in
            if me.active {
                if me.isCurrentlyPlaying() { me.pause() } else { me.resume() }
            } else {
                let nextAction = me.lastNowPlayingState ? "pause" : "play"
                me.lastNowPlayingState = !me.lastNowPlayingState
                me.evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'\(nextAction)'}}))")
            }
            return .success
        }
        cc.skipForwardCommand.preferredIntervals = [NSNumber(value: 10)]
        registerRemoteCommand(cc.skipForwardCommand) { me, _ in
            if me.active {
                if !me.isLive { me.seek(to: me.currentTimeSeconds() + 10.0, tolerance: CMTime(seconds: 0.5, preferredTimescale: 600)) }
            } else {
                me.evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'seek',value:10}}))")
            }
            return .success
        }
        cc.skipBackwardCommand.preferredIntervals = [NSNumber(value: 10)]
        registerRemoteCommand(cc.skipBackwardCommand) { me, _ in
            if me.active {
                if !me.isLive { me.seek(to: max(0.0, me.currentTimeSeconds() - 10.0), tolerance: CMTime(seconds: 0.5, preferredTimescale: 600)) }
            } else {
                me.evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'seek',value:-10}}))")
            }
            return .success
        }
        registerRemoteCommand(cc.changePlaybackPositionCommand) { me, event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent, me.active, !me.isLive else { return .commandFailed }
            me.seek(to: posEvent.positionTime)
            return .success
        }
    }

    private func teardownRemoteCommands() {
        for (command, target) in remoteTargets {
            command.removeTarget(target)
        }
        remoteTargets.removeAll()
    }

    private func updateNowPlayingFromJs(json: String) {
        guard let data = json.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else { return }
        if let title = dict["title"] as? String { nowTitle = title }
        if let subtitle = dict["subtitle"] as? String { nowSubtitle = subtitle }
        let playing = (dict["playing"] as? Bool) ?? isCurrentlyPlaying()
        let time = (dict["time"] as? NSNumber)?.doubleValue ?? currentTimeSeconds()
        let dur = (dict["duration"] as? NSNumber)?.doubleValue ?? currentDurationSeconds()
        let live = (dict["live"] as? Bool) ?? isLive
        setupRemoteCommandsIfNeeded()
        applyNowPlayingInfo(title: nowTitle, subtitle: nowSubtitle, playing: playing, time: time, duration: dur, live: live)
    }

    private func updateNowPlayingCenter(playing: Bool) {
        applyNowPlayingInfo(
            title: nowTitle,
            subtitle: nowSubtitle,
            playing: playing,
            time: currentTimeSeconds(),
            duration: currentDurationSeconds(),
            live: isLive
        )
    }

    private func applyNowPlayingInfo(title: String, subtitle: String, playing: Bool, time: Double, duration: Double, live: Bool) {
        lastNowPlayingState = playing
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title.isEmpty ? "easyPLAY" : title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0.0, time),
            MPNowPlayingInfoPropertyPlaybackRate: playing ? Double(desiredRate) : 0.0,
            MPNowPlayingInfoPropertyIsLiveStream: live
        ]
        if !subtitle.isEmpty {
            info[MPMediaItemPropertyArtist] = subtitle
        }
        if !live && duration > 0.0 && duration.isFinite {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func clearNowPlayingCenter() {
        lastNowPlayingState = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    private func triggerHaptic(style: String) {
        switch style.lowercased() {
        case "selection":
            selectionFeedback.prepare()
            selectionFeedback.selectionChanged()
        case "heavy":
            heavyImpactFeedback.prepare()
            heavyImpactFeedback.impactOccurred()
        case "medium":
            mediumImpactFeedback.prepare()
            mediumImpactFeedback.impactOccurred()
        default:
            lightImpactFeedback.prepare()
            lightImpactFeedback.impactOccurred()
        }
    }

    private func isCurrentlyPlaying() -> Bool {
        guard let av = player else { return false }
        return av.timeControlStatus == .playing
    }

    private func isCurrentlyBuffering() -> Bool {
        guard let av = player else { return false }
        if av.timeControlStatus == .waitingToPlayAtSpecifiedRate { return true }
        if let item = currentItem, item.isPlaybackBufferEmpty && !item.isPlaybackLikelyToKeepUp { return true }
        return false
    }

    private func currentTimeSeconds() -> Double {
        guard let av = player else { return 0.0 }
        let sec = CMTimeGetSeconds(av.currentTime())
        return (sec.isFinite && sec >= 0.0) ? sec : 0.0
    }

    private func currentDurationSeconds() -> Double {
        guard let item = currentItem else { return 0.0 }
        let sec = CMTimeGetSeconds(item.duration)
        return (sec.isFinite && sec > 0.0) ? sec : 0.0
    }

    private func emitAvEvent(type: String, error: String? = nil, force: Bool = false) {
        let playing = isCurrentlyPlaying()
        let buffering = isCurrentlyBuffering()
        let time = currentTimeSeconds()
        let duration = currentDurationSeconds()
        if type == "state" && !force && error == nil {
            if hasEmittedState
                && !playing
                && !buffering
                && !lastEmittedPlaying
                && !lastEmittedBuffering
                && pipActive == lastEmittedPipActive
                && renderedFirstFrame == lastEmittedFirstFrame
                && hasVideoTrack == lastEmittedHasVideo
                && abs(time - lastEmittedTime) < 0.05
                && abs(duration - lastEmittedDuration) < 0.05 {
                return
            }
        }
        if type == "state" {
            hasEmittedState = true
            lastEmittedPlaying = playing
            lastEmittedBuffering = buffering
            lastEmittedTime = time
            lastEmittedDuration = duration
            lastEmittedPipActive = pipActive
            lastEmittedFirstFrame = renderedFirstFrame
            lastEmittedHasVideo = hasVideoTrack
        }
        var payload: [String: Any] = [
            "type": type,
            "playing": playing,
            "buffering": buffering,
            "time": time,
            "duration": duration,
            "pipActive": pipActive,
            "firstFrame": renderedFirstFrame,
            "hasVideo": hasVideoTrack,
            "tracksLoaded": tracksLoaded,
            "loadId": clientLoadId
        ]
        if let err = error, !err.isEmpty {
            payload["error"] = err
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else { return }
        evalJs("window.dispatchEvent(new CustomEvent('easyplay:av',{detail:\(json)}))")
    }

    private func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    private func evalJs(_ js: String) {
        onMain { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func jsStringLiteral(_ raw: String) -> String {
        let escaped = raw
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "\"\(escaped)\""
    }

    // MARK: - AVPictureInPictureControllerDelegate

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        pipRestoringUi = false
        pipActive = true
        updateFilterPipeline()
        emitAvEvent(type: "pip")
        evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:true}))")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        let closedByDismiss = !pipRestoringUi
        pipRestoringUi = false
        pipActive = false
        updateFilterPipeline()
        if closedByDismiss {
            pendingAutoPlay = false
            player?.pause()
            setIdleAndHomeBar(playing: false)
            updateNowPlayingCenter(playing: false)
            if !isVoiceChatActive {
                audioSessionQueue.async {
                    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
                }
            }
            emitAvEvent(type: "pause", force: true)
            emitAvEvent(type: "state", force: true)
            evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip-dismissed',{detail:{dismissed:true}}))")
        }
        emitAvEvent(type: "pip")
        evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:false}))")
    }

    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        failedToStartPictureInPictureWithError error: Error
    ) {
        pipRestoringUi = false
        pipActive = false
        emitAvEvent(type: "pip", error: error.localizedDescription)
    }

    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
    ) {
        pipRestoringUi = true
        completionHandler(true)
    }
}
