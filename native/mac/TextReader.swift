// Reads the text of an image of any size. Vision looks at a reduced copy of a large image:
// in a screenshot of a whole display it misses most of the small text, and often all of it.

import CoreGraphics
import Foundation
import Vision

struct TextWord {
    var text: String
    var box: CGRect  // image pixels, origin at the top left
}

struct TextLine {
    var words: [TextWord]
    var confidence: Double
    var box: CGRect
    /// Vision is slow at word boxes, so a line starts as one piece and is split only on demand.
    var split: (() -> [TextWord])?

    /// Word indices count UTF-16 units for JS.
    func json(details: Bool) -> [String: Any] {
        let words = details ? split?() ?? self.words : self.words
        var text = ""
        var ranges: [[String: Any]] = []
        for word in words {
            if !text.isEmpty { text += " " }
            let start = text.utf16.count
            text += word.text
            ranges.append(["start": start, "end": text.utf16.count, "box": Self.json(word.box)])
        }
        var line: [String: Any] = ["text": text, "confidence": rounded(confidence, 1000), "box": Self.json(box)]
        if details { line["words"] = ranges }
        return line
    }

    private static func json(_ r: CGRect) -> [String: Any] {
        ["x": rounded(r.minX, 100), "y": rounded(r.minY, 100), "width": rounded(r.width, 100), "height": rounded(r.height, 100)]
    }
}

struct TextReader {
    /// Measured on sparse and dense text at 1x and 2x: Vision reads parts of this size in full.
    private static let part = CGSize(width: 1600, height: 1000)
    /// An image up to this size needs no parts.
    private static let small = CGSize(width: 2000, height: 1600)
    /// Half of the width, so a word or a key up to that long is whole in one of the parts.
    static let step = CGSize(width: 800, height: 940)
    private static let largeText: CGFloat = 60
    private static let workers = 4

    let recognize: (CGImage) throws -> [VNRecognizedTextObservation]

    func read(_ image: CGImage) throws -> [TextLine] {
        let lines = try readParts(image)
        // Vision can return nothing for a small image full of small text, and reads it enlarged.
        guard lines.isEmpty, CGFloat(image.width) <= Self.small.width, CGFloat(image.height) <= Self.small.height, let large = enlarged(image) else { return lines }
        return try readParts(large).map { line in
            let half = CGAffineTransform(scaleX: 0.5, y: 0.5)
            func scaled(_ words: [TextWord]) -> [TextWord] { words.map { TextWord(text: $0.text, box: $0.box.applying(half)) } }
            return TextLine(words: scaled(line.words), confidence: line.confidence, box: line.box.applying(half),
                            split: line.split.map { split in { scaled(split()) } })
        }
    }

    private func enlarged(_ image: CGImage) -> CGImage? {
        let size = CGRect(x: 0, y: 0, width: image.width * 2, height: image.height * 2)
        guard let context = CGContext(data: nil, width: image.width * 2, height: image.height * 2, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: size)
        return context.makeImage()
    }

    private func readParts(_ image: CGImage) throws -> [TextLine] {
        let whole = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        let full = try recognize(image).compactMap { Self.line($0, in: whole) }
        if whole.width <= Self.small.width, whole.height <= Self.small.height { return full }

        var parts: [CGRect] = []
        for y in Self.starts(whole.height, part: Self.part.height, step: Self.step.height) {
            for x in Self.starts(whole.width, part: Self.part.width, step: Self.step.width) {
                parts.append(CGRect(x: x, y: y, width: Self.part.width, height: Self.part.height).intersection(whole))
            }
        }
        var merger = TextMerger()
        // Text taller than the overlap of the parts is whole only in the whole image.
        merger.add(full.filter { $0.box.height >= Self.largeText }, part: whole, whole: whole)
        for (part, lines) in zip(parts, try Self.parallel(parts) { part -> [TextLine] in
            guard let crop = image.cropping(to: part) else { return [] }
            var found = try recognize(crop)
            if found.isEmpty, let large = enlarged(crop) { found = try recognize(large) }
            return found.compactMap { Self.line($0, in: part) }
        }) {
            merger.add(lines, part: part, whole: whole)
        }
        merger.add(full.filter { $0.box.height < Self.largeText }, part: whole, whole: whole, ties: false)
        return merger.lines()
    }

    private static func parallel<T, R>(_ items: [T], _ work: (T) throws -> R) throws -> [R] {
        var results = [Result<R, Error>?](repeating: nil, count: items.count)
        let lock = NSLock()
        var next = 0
        DispatchQueue.concurrentPerform(iterations: min(workers, items.count)) { _ in
            while true {
                let index = lock.withLock { () -> Int in defer { next += 1 }; return next }
                guard index < items.count else { return }
                let result = autoreleasepool { Result { try work(items[index]) } }
                lock.withLock { results[index] = result }
            }
        }
        return try results.map { try $0!.get() }
    }

    private static func starts(_ length: CGFloat, part: CGFloat, step: CGFloat) -> [CGFloat] {
        guard length > part else { return [0] }
        return Array(stride(from: 0, to: length - part, by: step)) + [length - part]
    }

    private static func line(_ observation: VNRecognizedTextObservation, in part: CGRect) -> TextLine? {
        guard let top = observation.topCandidates(1).first else { return nil }
        func place(_ b: CGRect) -> CGRect {
            CGRect(x: part.minX + b.minX * part.width, y: part.minY + (1 - b.maxY) * part.height,
                   width: b.width * part.width, height: b.height * part.height)
        }
        let box = place(observation.boundingBox)
        let text = top.string
        return TextLine(words: [TextWord(text: text, box: box)], confidence: Double(top.confidence), box: box, split: {
            text.split(whereSeparator: \.isWhitespace).map { word in
                // Without a box of its own a word gets the box of the line: a cover then hides too much, never too little.
                TextWord(text: String(word), box: (try? top.boundingBox(for: word.startIndex..<word.endIndex)).map { place($0.boundingBox) } ?? box)
            }
        })
    }
}

/// Joins the lines of overlapping parts. Text seen twice is kept once and ties its lines together.
private struct TextMerger {
    /// A whole line, or a word of a line that had to be split.
    private struct Entry {
        var word: TextWord
        var line: Int
        var split: (() -> [TextWord])?
    }

    private static let seam: CGFloat = 8
    private var entries: [Entry] = []
    private var cut: [Entry] = []
    private var parent: [Int] = []
    private var sources: [TextLine] = []

    /// Without `ties` the lines only fill gaps: they never join known lines, such as two columns.
    mutating func add(_ lines: [TextLine], part: CGRect, whole: CGRect, ties: Bool = true) {
        for line in lines {
            let id = parent.count
            parent.append(id)
            sources.append(line)
            if !Self.touchesSeam(line.box, part, whole) {
                let known = coverage(line.box)
                if known.share == 0 {
                    entries.append(Entry(word: TextWord(text: line.words.map(\.text).joined(separator: " "), box: line.box), line: id, split: line.split))
                    continue
                }
                if known.share >= 0.9 {
                    if ties { known.lines.forEach { parent[root(id)] = root($0) } }
                    continue
                }
            }
            // The word at the seam may be a piece, and Vision places its box only roughly.
            let words = line.split?() ?? line.words
            let left = part.minX > whole.minX && line.box.minX < part.minX + Self.seam
            let right = part.maxX < whole.maxX && line.box.maxX > part.maxX - Self.seam
            for (i, word) in words.enumerated() {
                if (left && i == 0) || (right && i == words.count - 1) || Self.touchesSeam(word.box, part, whole) {
                    cut.append(Entry(word: word, line: id))
                } else {
                    insert(Entry(word: word, line: id), ties: ties)
                }
            }
        }
    }

    /// The share of the width that known text on the same row takes, and the lines of that text.
    private func coverage(_ box: CGRect) -> (share: CGFloat, lines: [Int]) {
        var width: CGFloat = 0
        var lines: [Int] = []
        for entry in entries {
            let o = entry.word.box
            guard min(box.maxY, o.maxY) - max(box.minY, o.minY) >= min(box.height, o.height) * 0.6 else { continue }
            let common = min(box.maxX, o.maxX) - max(box.minX, o.minX)
            guard common > min(box.height, o.height) * 0.3 else { continue }
            width += common
            lines.append(entry.line)
        }
        return (min(1, width / max(1, box.width)), lines)
    }

    /// A word at an inner edge of its part may be only a piece. It counts where no part has it whole.
    private static func touchesSeam(_ b: CGRect, _ part: CGRect, _ whole: CGRect) -> Bool {
        (part.minX > whole.minX && b.minX < part.minX + seam) || (part.maxX < whole.maxX && b.maxX > part.maxX - seam)
            || (part.minY > whole.minY && b.minY < part.minY + seam) || (part.maxY < whole.maxY && b.maxY > part.maxY - seam)
    }

    private mutating func insert(_ entry: Entry, ties: Bool = true) {
        let box = entry.word.box
        var known = false
        for (i, other) in entries.enumerated() {
            let o = other.word.box
            let height = min(box.maxY, o.maxY) - max(box.minY, o.minY)
            let width = min(box.maxX, o.maxX) - max(box.minX, o.minX)
            guard width > 0, height >= min(box.height, o.height) * 0.6, width >= min(box.width, o.width) * 0.35 else { continue }
            known = true
            guard ties else { continue }
            parent[root(entry.line)] = root(other.line)
            // A key too long for any part comes in two pieces that share their middle.
            if min(box.width, o.width) > TextReader.step.width, width < min(box.width, o.width) * 0.95, other.split == nil {
                let (left, right) = box.minX < o.minX ? (entry.word, other.word) : (other.word, entry.word)
                entries[i].word = TextWord(text: Self.join(left.text, right.text, shared: width / right.box.width), box: box.union(o))
            }
        }
        if !known { entries.append(entry) }
    }

    /// Joins two readings of one long word where both have the same characters, near the place
    /// that the boxes suggest: a key can repeat itself.
    private static func join(_ left: String, _ right: String, shared: CGFloat) -> String {
        let a = Array(left), b = Array(right)
        let size = 6, slack = 4
        let common = Int((CGFloat(b.count) * shared).rounded())
        for drop in 0..<max(1, min(common, a.count) - size) {
            let end = a.count - drop
            guard end >= size else { break }
            let anchor = a[(end - size)..<end]
            let expected = common - drop - size
            let places = (max(0, expected - slack)...max(0, expected + slack)).filter { $0 + size <= b.count && b[$0...].starts(with: anchor) }
            if let at = places.min(by: { abs($0 - expected) < abs($1 - expected) }) {
                return String(a[..<end]) + String(b[(at + size)...])
            }
        }
        return left + String(b.dropFirst(common))
    }

    private func root(_ line: Int) -> Int {
        var line = line
        while parent[line] != line { line = parent[line] }
        return line
    }

    mutating func lines() -> [TextLine] {
        for entry in cut.sorted(by: { $0.word.box.width > $1.word.box.width }) { insert(entry) }
        cut = []
        let result = Dictionary(grouping: entries, by: { root($0.line) }).values.map { group -> TextLine in
            let sorted = group.sorted { $0.word.box.minX < $1.word.box.minX }
            return TextLine(words: sorted.map(\.word), confidence: group.map { sources[$0.line].confidence }.min() ?? 0,
                            box: sorted.dropFirst().reduce(sorted[0].word.box) { $0.union($1.word.box) },
                            split: { sorted.flatMap { $0.split?() ?? [$0.word] } })
        }
        return Self.readingOrder(result)
    }

    /// Top to bottom, and left to right among the lines of one row.
    private static func readingOrder(_ lines: [TextLine]) -> [TextLine] {
        var rows: [[TextLine]] = []
        for line in lines.sorted(by: { $0.box.midY < $1.box.midY }) {
            if let first = rows.last?.first, line.box.midY - first.box.midY < min(line.box.height, first.box.height) * 0.5 {
                rows[rows.count - 1].append(line)
            } else {
                rows.append([line])
            }
        }
        return rows.flatMap { $0.sorted { $0.box.minX < $1.box.minX } }
    }
}
