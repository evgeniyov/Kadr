import AppKit
import CoreText
import Foundation

func renderSubtitleImage(_ args: Args) throws -> Bool {
    guard let width = args.int("width"), let height = args.int("height"),
          (2...8192).contains(width), (2...8192).contains(height),
          let text = args.string("text"), text.count <= 600 else {
        throw HelperError.badArgs("invalid subtitle image")
    }
    let path = try args.requireString("path")
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw HelperError.failed("subtitle image allocation failed")
    }
    context.clear(CGRect(x: 0, y: 0, width: width, height: height))
    if !text.isEmpty { drawSubtitle(text, in: context, width: CGFloat(width), height: CGFloat(height)) }
    guard let image = context.makeImage(),
          let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        throw HelperError.failed("subtitle image encoding failed")
    }
    do {
        try png.write(to: URL(fileURLWithPath: path))
    } catch {
        throw HelperError.failed("subtitle image write failed")
    }
    return true
}

private func drawSubtitle(_ text: String, in context: CGContext, width: CGFloat, height: CGFloat) {
    var size = min(width * 0.05, height * 0.17)
    let availableWidth = width * 0.88
    let availableHeight = height * 0.82
    let textLength = text.utf16.count
    while size >= 1 {
        let font = CTFontCreateWithName("HelveticaNeue-Medium" as CFString, size, nil)
        let styled = NSAttributedString(string: text, attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1)
        ])
        let setter = CTTypesetterCreateWithAttributedString(styled)
        var lines: [(CTLine, CGFloat)] = []
        var offset = 0
        while offset < textLength {
            let count = CTTypesetterSuggestLineBreak(setter, offset, Double(availableWidth))
            guard count > 0 else { break }
            let line = CTTypesetterCreateLine(setter, CFRange(location: offset, length: count))
            lines.append((line, CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil) - CTLineGetTrailingWhitespaceWidth(line))))
            offset += count
        }
        let lineHeight = size * 1.24
        let boxHeight = CGFloat(lines.count) * lineHeight + size * 0.45
        if offset == textLength, boxHeight <= availableHeight, let longest = lines.map({ $0.1 }).max() {
            let boxWidth = min(width, longest + size * 0.9)
            let bottom = height * 0.10
            let box = CGRect(x: (width - boxWidth) / 2, y: bottom, width: boxWidth, height: boxHeight)
            context.setFillColor(CGColor(gray: 0, alpha: 0.78))
            context.addPath(CGPath(roundedRect: box, cornerWidth: size * 0.22, cornerHeight: size * 0.22, transform: nil))
            context.fillPath()
            for (index, (line, length)) in lines.enumerated() {
                let y = bottom + boxHeight - size * 1.19 - CGFloat(index) * lineHeight
                context.textPosition = CGPoint(x: (width - length) / 2, y: y)
                CTLineDraw(line, context)
            }
            return
        }
        size *= 0.82
    }
}
