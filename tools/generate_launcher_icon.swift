import AppKit

let arguments = CommandLine.arguments
guard arguments.count >= 2 else {
  fputs("Usage: swift generate_launcher_icon.swift <output-png>\n", stderr)
  exit(1)
}

let outputURL = URL(fileURLWithPath: arguments[1])
let size = CGSize(width: 1024, height: 1024)
let image = NSImage(size: size)

image.lockFocus()
guard let context = NSGraphicsContext.current?.cgContext else {
  fputs("Unable to create graphics context.\n", stderr)
  exit(1)
}

context.setShouldAntialias(true)
context.interpolationQuality = .high

let bounds = CGRect(origin: .zero, size: size)
let roundedRect = NSBezierPath(roundedRect: bounds.insetBy(dx: 48, dy: 48), xRadius: 220, yRadius: 220)
context.saveGState()
roundedRect.addClip()

let backgroundColors = [
  NSColor(calibratedRed: 0.96, green: 0.73, blue: 0.37, alpha: 1.0).cgColor,
  NSColor(calibratedRed: 0.62, green: 0.35, blue: 0.13, alpha: 1.0).cgColor,
]
let backgroundGradient = CGGradient(
  colorsSpace: CGColorSpaceCreateDeviceRGB(),
  colors: backgroundColors as CFArray,
  locations: [0.0, 1.0]
)!
context.drawLinearGradient(
  backgroundGradient,
  start: CGPoint(x: 128, y: 960),
  end: CGPoint(x: 896, y: 96),
  options: []
)

let glowColors = [
  NSColor(calibratedRed: 1.0, green: 0.96, blue: 0.86, alpha: 0.28).cgColor,
  NSColor(calibratedWhite: 1.0, alpha: 0.0).cgColor,
]
let glowGradient = CGGradient(
  colorsSpace: CGColorSpaceCreateDeviceRGB(),
  colors: glowColors as CFArray,
  locations: [0.0, 1.0]
)!
context.drawRadialGradient(
  glowGradient,
  startCenter: CGPoint(x: 320, y: 780),
  startRadius: 12,
  endCenter: CGPoint(x: 320, y: 780),
  endRadius: 520,
  options: []
)

context.restoreGState()

context.saveGState()
context.setShadow(offset: CGSize(width: 0, height: -20), blur: 36, color: NSColor(calibratedWhite: 0.0, alpha: 0.18).cgColor)

let pageHeight: CGFloat = 560
let pageWidth: CGFloat = 280
let pageY: CGFloat = 244
let leftPage = NSBezierPath(roundedRect: CGRect(x: 202, y: pageY, width: pageWidth, height: pageHeight), xRadius: 52, yRadius: 52)
let rightPage = NSBezierPath(roundedRect: CGRect(x: 542, y: pageY, width: pageWidth, height: pageHeight), xRadius: 52, yRadius: 52)

NSColor(calibratedWhite: 0.99, alpha: 0.96).setFill()
leftPage.fill()
rightPage.fill()
context.restoreGState()

let pageStroke = NSBezierPath()
pageStroke.move(to: CGPoint(x: 512, y: 244))
pageStroke.line(to: CGPoint(x: 512, y: 804))
pageStroke.lineWidth = 8
NSColor(calibratedRed: 0.87, green: 0.76, blue: 0.61, alpha: 0.95).setStroke()
pageStroke.stroke()

func drawText(_ text: String, rect: CGRect, fontSize: CGFloat, weight: NSFont.Weight, color: NSColor) {
  let paragraph = NSMutableParagraphStyle()
  paragraph.alignment = .left
  let attributes: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: fontSize, weight: weight),
    .foregroundColor: color,
    .paragraphStyle: paragraph,
  ]
  text.draw(in: rect, withAttributes: attributes)
}

drawText("D", rect: CGRect(x: 282, y: 352, width: 140, height: 220), fontSize: 240, weight: .bold, color: NSColor(calibratedRed: 0.39, green: 0.20, blue: 0.07, alpha: 1.0))

let lineColor = NSColor(calibratedRed: 0.72, green: 0.57, blue: 0.41, alpha: 0.55)
for index in 0..<6 {
  let y = 690 - CGFloat(index) * 62
  let line = NSBezierPath(roundedRect: CGRect(x: 584, y: y, width: 172, height: 14), xRadius: 7, yRadius: 7)
  lineColor.setFill()
  line.fill()
}

let sparkle = NSBezierPath()
sparkle.move(to: CGPoint(x: 760, y: 220))
sparkle.line(to: CGPoint(x: 786, y: 284))
sparkle.line(to: CGPoint(x: 850, y: 310))
sparkle.line(to: CGPoint(x: 786, y: 336))
sparkle.line(to: CGPoint(x: 760, y: 400))
sparkle.line(to: CGPoint(x: 734, y: 336))
sparkle.line(to: CGPoint(x: 670, y: 310))
sparkle.line(to: CGPoint(x: 734, y: 284))
sparkle.close()
NSColor(calibratedRed: 1.0, green: 0.95, blue: 0.80, alpha: 0.92).setFill()
sparkle.fill()

image.unlockFocus()

guard
  let tiffData = image.tiffRepresentation,
  let bitmap = NSBitmapImageRep(data: tiffData),
  let pngData = bitmap.representation(using: .png, properties: [:])
else {
  fputs("Unable to encode PNG.\n", stderr)
  exit(1)
}

try pngData.write(to: outputURL)
