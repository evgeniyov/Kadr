import AVFoundation
import Foundation
import Speech

// The modern transcribers process files locally and do not request microphone
// or legacy speech authorization. Never fall back to a server recognizer.
enum Subtitles {
    static func locales() async -> [String: String] {
        guard #available(macOS 26, *) else { return [:] }
        var result: [String: String] = [:]
        for language in ["ru", "en"] {
            guard let choice = await SpeechChoice(language) else { continue }
            let status = await AssetInventory.status(forModules: [choice.module])
            guard status != .unsupported else { continue }
            let onDisk = await choice.isOnDisk()
            result[language] = status == .installed || onDisk ? "ready" : "download"
        }
        return result
    }

    static func transcribe(_ args: Args) async throws -> Any {
        guard #available(macOS 26, *) else { throw HelperError.unsupported("speech subtitles") }
        let id = try args.requireString("job")
        let path = try args.requireString("path")
        let language = try args.requireString("language")
        return try await SpeechJobs.shared.run(id, path: path, language: language, download: args.bool("download") == true)
    }

    static func cancel(_ args: Args) async throws -> Bool {
        guard #available(macOS 26, *) else { return false }
        return await SpeechJobs.shared.cancel(try args.requireString("job"))
    }
}

@available(macOS 26, *)
private enum SpeechChoice {
    case transcription(SpeechTranscriber, Locale)
    case dictation(DictationTranscriber, Locale)

    init?(_ language: String) async {
        let locales = ["en": "en-US", "ru": "ru-RU"]
        guard let identifier = locales[language] else { return nil }
        let locale = Locale(identifier: identifier)
        if SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            self = .transcription(SpeechTranscriber(locale: supported, transcriptionOptions: [],
                reportingOptions: [], attributeOptions: [.audioTimeRange]), supported)
        } else if let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            self = .dictation(DictationTranscriber(locale: supported, contentHints: [],
                transcriptionOptions: [.punctuation], reportingOptions: [], attributeOptions: [.audioTimeRange]), supported)
        } else {
            return nil
        }
    }

    /// The model may have been downloaded by the system or another app. The status says
    /// "installed" only after this process has reserved the language.
    func isOnDisk() async -> Bool {
        switch self {
        case .transcription(_, let locale): return await SpeechTranscriber.installedLocales.contains { $0.identifier == locale.identifier }
        case .dictation(_, let locale): return await DictationTranscriber.installedLocales.contains { $0.identifier == locale.identifier }
        }
    }

    var locale: Locale {
        switch self {
        case .transcription(_, let locale), .dictation(_, let locale): return locale
        }
    }

    var module: any SpeechModule {
        switch self {
        case .transcription(let transcriber, _): return transcriber
        case .dictation(let transcriber, _): return transcriber
        }
    }

    func words() async throws -> [SpeechWord] {
        var words: [SpeechWord] = []
        switch self {
        case .transcription(let transcriber, _):
            for try await result in transcriber.results where result.isFinal {
                words += SpeechWord.timed(result.text, fallback: result.range)
            }
        case .dictation(let transcriber, _):
            for try await result in transcriber.results where result.isFinal {
                words += SpeechWord.timed(result.text, fallback: result.range)
            }
        }
        return words
    }
}

private struct SpeechWord {
    let text: String
    let range: CMTimeRange

    var json: Args {
        ["text": text, "start": range.start.seconds, "end": range.end.seconds]
    }

    @available(macOS 26, *)
    static func timed(_ text: AttributedString, fallback: CMTimeRange) -> [SpeechWord] {
        var words: [SpeechWord] = []
        var prefix = ""
        for run in text.runs {
            let fragment = String(text[run.range].characters)
            if let range = run.audioTimeRange, range.start.seconds.isFinite,
               range.end.seconds.isFinite, range.end > range.start, !fragment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                words.append(SpeechWord(text: prefix + fragment, range: range))
                prefix = ""
            } else if let prior = words.popLast() {
                words.append(SpeechWord(text: prior.text + fragment, range: prior.range))
            } else {
                prefix += fragment
            }
        }
        if words.isEmpty, !prefix.isEmpty, fallback.start.seconds.isFinite, fallback.end.seconds.isFinite {
            words.append(SpeechWord(text: prefix, range: fallback))
        }
        return words
    }
}

@available(macOS 26, *)
private actor SpeechJobs {
    static let shared = SpeechJobs()
    private var jobs: [String: Task<[SpeechWord], Error>] = [:]
    private var earlyCancels: [String] = []

    func cancel(_ id: String) -> Bool {
        if let job = jobs[id] {
            job.cancel()
        } else {
            // The helper dispatches RPC requests concurrently, even when they arrive in order.
            earlyCancels = Array(earlyCancels.suffix(63)) + [id]
        }
        return true
    }

    func run(_ id: String, path: String, language: String, download: Bool) async throws -> [Args] {
        if let index = earlyCancels.firstIndex(of: id) {
            earlyCancels.remove(at: index)
            throw HelperError("CANCELLED", "speech recognition cancelled")
        }
        guard jobs.isEmpty else { throw HelperError("BUSY", "speech recognizer busy") }
        let task = Task { try await Self.recognize(id, path: path, language: language, download: download) }
        jobs[id] = task
        defer { jobs.removeValue(forKey: id) }
        do {
            return try await task.value.map(\.json)
        } catch let error as HelperError {
            throw error
        } catch is CancellationError {
            throw HelperError("CANCELLED", "speech recognition cancelled")
        } catch {
            // Framework diagnostics can contain file or recognition data.
            throw HelperError.failed("local speech recognition failed")
        }
    }

    private static func recognize(_ id: String, path: String, language: String, download: Bool) async throws -> [SpeechWord] {
        guard let choice = await SpeechChoice(language) else { throw HelperError.unsupported("speech language") }
        let modules = [choice.module]
        var status = await AssetInventory.status(forModules: modules)
        if status != .installed, await choice.isOnDisk(), (try? await AssetInventory.reserve(locale: choice.locale)) == true {
            status = await AssetInventory.status(forModules: modules)
        }
        guard status != .unsupported else { throw HelperError.unsupported("speech language") }
        if status != .installed {
            guard download else { throw HelperError("MODEL_REQUIRED", "local speech model required") }
            Output.send(["event": "subtitleProgress", "job": id, "phase": "download"])
            do {
                if let installer = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                    try Task.checkCancellation()
                    try await withTaskCancellationHandler {
                        try await installer.downloadAndInstall()
                    } onCancel: {
                        installer.progress.cancel()
                    }
                }
            } catch {
                try Task.checkCancellation()
                throw HelperError("MODEL_FAILED", "local speech model download failed")
            }
        }
        try Task.checkCancellation()

        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        let duration = Double(file.length) / file.fileFormat.sampleRate
        let analyzer = SpeechAnalyzer(modules: modules)
        Output.send(["event": "subtitleProgress", "job": id, "phase": "recognize", "fraction": 0])
        await analyzer.setVolatileRangeChangedHandler { range, _, _ in
            let progress = range.end.seconds / duration
            if progress.isFinite {
                Output.send(["event": "subtitleProgress", "job": id, "phase": "recognize", "fraction": min(max(progress, 0), 0.99)])
            }
        }
        return try await withTaskCancellationHandler {
            async let results = choice.words()
            do {
                try Task.checkCancellation()
                if let last = try await analyzer.analyzeSequence(from: file) {
                    try await analyzer.finalizeAndFinish(through: last)
                } else {
                    await analyzer.cancelAndFinishNow()
                }
                try Task.checkCancellation()
                return try await results
            } catch {
                await analyzer.cancelAndFinishNow()
                throw error
            }
        } onCancel: {
            Task { await analyzer.cancelAndFinishNow() }
        }
    }
}
