import XCTest
@testable import ParelloDesktopCore

final class FlowBarPlacementTests: XCTestCase {
    private let screen = CGRect(x: 0, y: 0, width: 1600, height: 900)
    private let secondary = CGRect(x: 1600, y: -200, width: 1200, height: 1000)

    func testNearestEdgeFollowsTheClosestScreenSide() {
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 800, y: 20), in: screen), .bottom)
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 800, y: 880), in: screen), .top)
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 30, y: 450), in: screen), .left)
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 1580, y: 450), in: screen), .right)
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 5000, y: 450), in: screen), .right)
    }

    func testNearestEdgeUsesTheScreensOwnFrame() {
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 1620, y: 300), in: secondary), .left)
        XCTAssertEqual(FlowBarGeometry.nearestEdge(to: CGPoint(x: 2000, y: -190), in: secondary), .bottom)
    }

    func testFramesAnchorToTheEdgeAndStayOnScreen() {
        let size = CGSize(width: 56, height: 20)
        let bottom = FlowBarGeometry.frame(for: FlowBarPlacement(edge: .bottom), size: size, in: screen)
        XCTAssertEqual(bottom, CGRect(x: 772, y: 8, width: 56, height: 20))
        let top = FlowBarGeometry.frame(for: FlowBarPlacement(edge: .top), size: size, in: screen)
        XCTAssertEqual(top.maxY, 892)

        let vertical = CGSize(width: 20, height: 56)
        let left = FlowBarGeometry.frame(for: FlowBarPlacement(edge: .left), size: vertical, in: screen)
        XCTAssertEqual(left, CGRect(x: 8, y: 422, width: 20, height: 56))
        let right = FlowBarGeometry.frame(for: FlowBarPlacement(edge: .right), size: vertical, in: screen)
        XCTAssertEqual(right.maxX, 1592)
        XCTAssertEqual(right.midY, screen.midY)

        let offsetScreen = FlowBarGeometry.frame(for: FlowBarPlacement(edge: .bottom), size: size, in: secondary)
        XCTAssertEqual(offsetScreen.midX, secondary.midX)
        XCTAssertEqual(offsetScreen.minY, secondary.minY + FlowBarGeometry.inset)
    }

    func testControlsFrameIsTheOpenBarsCardInsideTheHoverArea() {
        let expected: [FlowBarEdge: CGRect] = [
            .bottom: CGRect(x: 2151, y: -184, width: 98, height: 34),
            .top: CGRect(x: 2151, y: 750, width: 98, height: 34),
            .left: CGRect(x: 1616, y: 253, width: 48, height: 94),
            .right: CGRect(x: 2736, y: 253, width: 48, height: 94),
        ]
        for edge in FlowBarEdge.allCases {
            let placement = FlowBarPlacement(edge: edge)
            let card = FlowBarGeometry.controlsFrame(for: placement, in: secondary)
            XCTAssertEqual(card, expected[edge])
            let hover = FlowBarGeometry.frame(for: placement, size: FlowBarLayout.hoverSize(edge: edge), in: secondary)
            XCTAssertTrue(hover.contains(card))
        }
    }

    func testPageFrameMeasuresFromThePagesTopLeftAndNeedsTheWholeBar() {
        let page = CGRect(x: 100, y: 200, width: 800, height: 600)
        XCTAssertEqual(FlowBarGeometry.pageFrame(of: CGRect(x: 451, y: 216, width: 98, height: 34), page: page),
                       CGRect(x: 351, y: 550, width: 98, height: 34))
        XCTAssertNil(FlowBarGeometry.pageFrame(of: CGRect(x: 451, y: 180, width: 98, height: 34), page: page))
        XCTAssertNil(FlowBarGeometry.pageFrame(of: CGRect(x: 1000, y: 216, width: 98, height: 34), page: page))
    }

    func testDroppingAnywhereSnapsToTheCentreOfTheNearestEdge() {
        let size = CGSize(width: 56, height: 20)
        let bottom = FlowBarGeometry.placement(snapping: CGPoint(x: 400, y: 30), in: screen)
        XCTAssertEqual(bottom, FlowBarPlacement(edge: .bottom))
        XCTAssertEqual(FlowBarGeometry.frame(for: bottom, size: size, in: screen).midX, screen.midX)

        let right = FlowBarGeometry.placement(snapping: CGPoint(x: 1590, y: 225), in: screen)
        XCTAssertEqual(right, FlowBarPlacement(edge: .right))
        XCTAssertEqual(FlowBarGeometry.frame(for: right, size: CGSize(width: 20, height: 56), in: screen).midY, screen.midY)
    }

    func testFourSnapTargetsSitOnEachEdgeAndOrientToIt() throws {
        let targets = FlowBarGeometry.snapTargets(in: screen)
        XCTAssertEqual(Set(targets.keys), Set(FlowBarEdge.allCases))
        let bottom = try XCTUnwrap(targets[.bottom])
        let left = try XCTUnwrap(targets[.left])
        XCTAssertGreaterThan(bottom.width, bottom.height)
        XCTAssertGreaterThan(left.height, left.width)
        XCTAssertEqual(try XCTUnwrap(targets[.top]).maxY, 892)
        XCTAssertEqual(try XCTUnwrap(targets[.right]).maxX, 1592)
    }

    func testStoreRemembersEdgePerDisplayAndMigratesOldBottomPositions() throws {
        let defaults = try makeIsolatedDefaults()
        let store = FlowBarPositionStore(defaults: defaults)
        XCTAssertEqual(store.currentEdge, .bottom)
        XCTAssertNil(store.placement(forScreen: "1", visible: nil))

        store.save(FlowBarPlacement(edge: .left), forScreen: "1")
        store.save(FlowBarPlacement(edge: .top), forScreen: "2")
        let reloaded = FlowBarPositionStore(defaults: defaults)
        XCTAssertEqual(reloaded.placement(forScreen: "1", visible: nil), FlowBarPlacement(edge: .left))
        XCTAssertEqual(reloaded.placement(forScreen: "2", visible: nil), FlowBarPlacement(edge: .top))
        XCTAssertEqual(reloaded.currentEdge, .top)

        defaults.set(400.0, forKey: "parello.flowbar.position.3.centerX")
        defaults.set(8.0, forKey: "parello.flowbar.position.3.bottom")
        XCTAssertEqual(
            reloaded.placement(forScreen: "3", visible: screen),
            FlowBarPlacement(edge: .bottom)
        )
    }
}
