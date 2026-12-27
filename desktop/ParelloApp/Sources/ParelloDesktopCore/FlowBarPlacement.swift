import CoreGraphics
import Foundation

public enum FlowBarEdge: String, CaseIterable, Sendable {
    case bottom, top, left, right

    public var isVertical: Bool { self == .left || self == .right }
}

/// Where the Flow Bar sits on one screen. It is always centred on its edge (owner, 2026-11-21):
/// dragging snaps to one of four fixed positions, never to a free spot.
public struct FlowBarPlacement: Equatable, Sendable {
    public var edge: FlowBarEdge

    public init(edge: FlowBarEdge = .bottom) {
        self.edge = edge
    }
}

/// Pure geometry in AppKit screen coordinates (origin at the bottom left of the visible frame).
public enum FlowBarGeometry {
    /// Gap between the bar and the screen edge.
    public static let inset: CGFloat = 8
    public static let snapTargetLength: CGFloat = 120
    public static let snapTargetThickness: CGFloat = 36

    public static func frame(for placement: FlowBarPlacement, size: CGSize, in visible: CGRect) -> CGRect {
        let width = min(size.width, visible.width)
        let height = min(size.height, visible.height)
        var x: CGFloat
        var y: CGFloat
        if placement.edge.isVertical {
            y = visible.midY - height / 2
            x = placement.edge == .left ? visible.minX + inset : visible.maxX - inset - width
        } else {
            x = visible.midX - width / 2
            y = placement.edge == .bottom ? visible.minY + inset : visible.maxY - inset - height
        }
        x = min(max(x, visible.minX), visible.maxX - width)
        y = min(max(y, visible.minY), visible.maxY - height)
        return CGRect(x: x, y: y, width: width, height: height)
    }

    /// Where the open bar's card is on the screen: it stands another `inset` inside the panel.
    public static func controlsFrame(for placement: FlowBarPlacement, in visible: CGRect) -> CGRect {
        frame(for: placement, size: FlowBarLayout.controlsSize(edge: placement.edge),
              in: visible.insetBy(dx: inset, dy: inset))
    }

    /// `frame` as the page measures it, from its top left corner downwards; nil unless all of it is over the page.
    /// Both arguments are in screen coordinates.
    public static func pageFrame(of frame: CGRect, page: CGRect) -> CGRect? {
        guard page.contains(frame) else { return nil }
        return CGRect(x: frame.minX - page.minX, y: page.maxY - frame.maxY, width: frame.width, height: frame.height)
    }

    /// The edge closest to `point`. Ties prefer bottom, top, left, right.
    public static func nearestEdge(to point: CGPoint, in visible: CGRect) -> FlowBarEdge {
        let x = min(max(point.x, visible.minX), visible.maxX)
        let y = min(max(point.y, visible.minY), visible.maxY)
        let distances: [(FlowBarEdge, CGFloat)] = [
            (.bottom, y - visible.minY),
            (.top, visible.maxY - y),
            (.left, x - visible.minX),
            (.right, visible.maxX - x),
        ]
        return distances.min { $0.1 < $1.1 }?.0 ?? .bottom
    }

    /// Snaps a dragged bar, given its centre, to the middle of the nearest edge.
    public static func placement(snapping center: CGPoint, in visible: CGRect) -> FlowBarPlacement {
        FlowBarPlacement(edge: nearestEdge(to: center, in: visible))
    }

    /// The four drop targets shown while dragging, centred on each edge.
    public static func snapTargets(in visible: CGRect) -> [FlowBarEdge: CGRect] {
        var targets: [FlowBarEdge: CGRect] = [:]
        for edge in FlowBarEdge.allCases {
            let size = edge.isVertical
                ? CGSize(width: snapTargetThickness, height: snapTargetLength)
                : CGSize(width: snapTargetLength, height: snapTargetThickness)
            targets[edge] = frame(for: FlowBarPlacement(edge: edge), size: size, in: visible)
        }
        return targets
    }
}

/// Remembers the edge and position of the Flow Bar for each display.
public final class FlowBarPositionStore {
    private static let selectedScreenKey = "parello.flowbar.selectedScreen"
    private static let prefix = "parello.flowbar.position."
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public var selectedScreenID: String? {
        get { defaults.string(forKey: Self.selectedScreenKey) }
        set { defaults.set(newValue, forKey: Self.selectedScreenKey) }
    }

    /// The edge on the display the bar was last placed on; the bottom until the user chooses.
    public var currentEdge: FlowBarEdge {
        selectedScreenID.flatMap { placement(forScreen: $0, visible: nil)?.edge } ?? .bottom
    }

    /// Bars saved before edges existed (a free bottom position) come back centred at the bottom.
    public func placement(forScreen id: String, visible: CGRect?) -> FlowBarPlacement? {
        let key = Self.prefix + id
        if let raw = defaults.string(forKey: "\(key).edge"), let edge = FlowBarEdge(rawValue: raw) {
            return FlowBarPlacement(edge: edge)
        }
        return defaults.object(forKey: "\(key).centerX") != nil ? FlowBarPlacement(edge: .bottom) : nil
    }

    public func save(_ placement: FlowBarPlacement, forScreen id: String) {
        let key = Self.prefix + id
        defaults.set(placement.edge.rawValue, forKey: "\(key).edge")
        defaults.removeObject(forKey: "\(key).along")
        selectedScreenID = id
    }
}
