// 책장 라벨 영상 → 한 장짜리 인덱스 시트(프레임 격자).
//
// 왜 필요한가: 이 환경에 ffmpeg 이 없다. macOS 의 AVFoundation 으로 직접 프레임을 뜬다.
// 영상을 통째로 프레임으로 쪼개 한 장씩 보면 느리고 비싸서, 격자로 묶어 한 번에 훑는다.
// 라벨이 있는 시각을 찾은 다음 그 시각만 크게 다시 뽑으면 글씨가 또렷하게 읽힌다.
//
//   swiftc -O -o video-sheet tools/video-sheet.swift
//   ./video-sheet <영상> <출력.jpg> <시작초> <끝초> <간격초> <열수> <셀폭>
//   ./video-sheet <영상> <출력.jpg> "12.5,15.0,17.5" 0 0 3 620   ← 시각을 콤마로 직접 지정
//
// 실제로 쓴 값: 훑을 땐 간격 0.5 · 열 8 · 셀폭 300,
//              또렷하게 읽을 땐 시각 지정 · 열 3 · 셀폭 620.

import Foundation
import AVFoundation
import AppKit

// sheet <mov> <out.jpg> <start> <end> <step> <cols> <cellW>
let a = CommandLine.arguments
guard a.count >= 8 else { print("usage"); exit(2) }
let asset = AVURLAsset(url: URL(fileURLWithPath: a[1]))
let outURL = URL(fileURLWithPath: a[2])
let start = Double(a[3]) ?? 0, end = Double(a[4]) ?? 0, step = Double(a[5]) ?? 1
let cols = Int(a[6])!, cellW = Int(a[7])!

let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero
gen.requestedTimeToleranceAfter = .zero
gen.maximumSize = CGSize(width: cellW, height: cellW * 3)

var times: [Double] = []
if a[3].contains(",") {
    times = a[3].split(separator: ",").compactMap { Double($0) }
} else {
    var t = start
    while t <= end { times.append(t); t += step }
}
var imgs: [(Double, CGImage)] = []
for t in times {
    if let cg = try? gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil) {
        imgs.append((t, cg))
    }
}
guard let first = imgs.first?.1 else { print("no frames"); exit(1) }
let cw = first.width, ch = first.height
let rows = (imgs.count + cols - 1) / cols
let lab = 26
let W = cw * cols, H = (ch + lab) * rows

let cs = CGColorSpaceCreateDeviceRGB()
let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))

let ns = NSGraphicsContext(cgContext: ctx, flipped: false)
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = ns
for (i, pair) in imgs.enumerated() {
    let r = i / cols, c = i % cols
    let x = c * cw
    let y = H - (r + 1) * (ch + lab)
    ctx.draw(pair.1, in: CGRect(x: x, y: y + lab, width: cw, height: ch))
    let s = String(format: "%.1fs", pair.0) as NSString
    s.draw(at: NSPoint(x: CGFloat(x) + 6, y: CGFloat(y) + 4),
           withAttributes: [.font: NSFont.boldSystemFont(ofSize: 20),
                            .foregroundColor: NSColor.black])
}
NSGraphicsContext.restoreGraphicsState()

let out = ctx.makeImage()!
let rep = NSBitmapImageRep(cgImage: out)
try! rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85])!.write(to: outURL)
print("\(imgs.count) frames -> \(W)x\(H)")
