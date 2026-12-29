// The language of recognised text, so that Kadr knows which language pack translates it.

import Foundation
import NaturalLanguage

/// detectLanguage {text} -> {language: "en" | "ru" | …, confidence}
func detectLanguage(_ args: Args) throws -> [String: Any] {
    let text = try args.requireString("text")
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(text)
    guard let lang = recognizer.dominantLanguage else { return ["language": NSNull(), "confidence": 0] }
    let confidence = recognizer.languageHypotheses(withMaximum: 1)[lang] ?? 0
    return ["language": lang.rawValue, "confidence": rounded(confidence, 100)]
}
