// The helper owns references and input. DSH owns reads and traversal of the selected root.
import ApplicationServices
import Foundation

extension WindowBounds {
    init(_ frame: CGRect) {
        self.init(x: frame.minX, y: frame.minY, width: frame.width, height: frame.height)
    }
}

extension AXAccess {
    static let observationAttributes = [
        "AXRole", "AXSubrole", "AXIdentifier", "AXTitle", "AXDescription", "AXPosition",
        "AXSize", "AXFocused", "AXChildren", "AXProtectedContent", "AXEnabled",
        "AXVisibleChildren", "AXVisibleRows", "AXVisibleColumns", "AXVisibleCells"
    ]

    func remainingTimeout(_ limit: Float) throws -> Float {
        let t = ContinuousClock.now.duration(to: deadline).components
        let seconds = Float(t.seconds) + Float(t.attoseconds) / 1e18
        guard seconds > 0 else { throw NativeFailure(code: "READ_DEADLINE", message: "Window read budget exhausted") }
        return min(limit, max(0.001, seconds))
    }

    static func allowedValue(role: String, subrole: String, protected: () throws -> Bool?,
                             read: () throws -> String?) rethrows -> String? {
        guard !role.isEmpty, role != "AXUnknown", role != "AXSecureTextField", subrole != "AXSecureTextField",
              try protected() != true else { return nil }
        return try read()
    }
}

struct DSHNode {
    let element: AXUIElement
    let parent: Int?
    let text: AXTextNode
    let canFocus: Bool
    let visible: [String: [AXUIElement]]
    let rows: Int?
    let insideWebArea: Bool

    var asRoot: DSHNode {
        DSHNode(element: element, parent: nil, text: text, canFocus: canFocus, visible: visible,
                rows: rows, insideWebArea: insideWebArea)
    }

    var rect: CGRect {
        guard let p = text.bounds else { return .zero }
        return CGRect(x: p.x, y: p.y, width: p.width, height: p.height)
    }
}

struct DSHObservation {
    var nodes: [DSHNode] = []
    var reason: String?
    var complete: Bool { reason == nil }
    var status: [String: String] {
        var output = ["provider": "deepseek-harness", "outline": complete ? "complete" : (nodes.isEmpty ? "skipped" : "partial")]
        output["reason"] = reason
        return output
    }

    // A partial result can prove presence, never absence.
    func confirmedGone(matched: Bool) -> Bool { complete && !matched }

    static func read(_ root: AXUIElement, until deadline: ContinuousClock.Instant, exact: Bool = false,
                     cancellation: CancellationLatch = CancellationLatch(), connected: () -> Bool = { true }) throws -> DSHObservation {
        let access = AXAccess(deadline: deadline, timeout: 0.2, cancellation: cancellation)
        var recovery = AXChildRecoveryBudget(maxElements: 2000, timeout: 0.15)
        return try traverse(root, access: access) { element, parent, insideWeb in
            if !connected() { cancellation.cancel(); try cancellation.check() }
            defer { AXUIElementSetMessagingTimeout(element, 0) }
            let attributes = try access.metadata(element)
            let field = try access.nodeObservation(attributes: attributes) { try access.attribute(element, $0) }
            // AppKit can expose a container or label with no role. Continue to its children and
            // later siblings, but do not read text values or grant it any input capabilities.
            let knownRole = !field.role.isEmpty && field.role != "AXUnknown"
            let subrole = try field.attribute("AXSubrole") as? String ?? ""
            let value = try AXAccess.allowedValue(role: field.role, subrole: subrole,
                protected: { try field.boolean("AXProtectedContent") },
                read: { try access.attribute(element, "AXValue") as? String })
            let actions = knownRole ? try access.actions(element) : []
            let writable = knownRole ? try access.writable(element, "AXValue", forDiscovery: true) : nil
            let focusable = knownRole ? try access.writable(element, "AXFocused", forDiscovery: true) : nil
            let text = try AXTextNode(role: field.role, title: field.attribute("AXTitle") as? String,
                value: value, description: field.attribute("AXDescription") as? String, actions: actions,
                enabled: field.boolean("AXEnabled"), valueWritable: writable, subrole: subrole,
                identifier: field.attribute("AXIdentifier") as? String, focused: field.boolean("AXFocused"),
                bounds: access.bounds(position: field.attribute("AXPosition"), size: field.attribute("AXSize")))
            var children = exact ? AXObservedChildren() : try access.readChildren(element, budget: &recovery) {
                try access.childValues(field.attribute("AXChildren"), attribute: "AXChildren")
            }
            // AXUnknown wrappers around readable AppKit labels have a complete child list.
            // A leaf with no type cannot tell us whether a control disappeared.
            if !knownRole && children.entries.isEmpty { children.parentIncomplete = true }
            var visible: [String: [AXUIElement]] = [:]
            var rows: Int?
            if !children.entries.isEmpty {
                for (role, name) in [("*", "AXVisibleChildren"), ("AXRow", "AXVisibleRows"),
                                     ("AXColumn", "AXVisibleColumns"), ("AXCell", "AXVisibleCells")] {
                    if let list = try field.attribute(name) {
                        visible[role] = try access.childValues(list, attribute: name)
                    }
                }
                if visible["AXRow"] != nil, actions.contains(where: { $0.hasPrefix("AXScroll") }) {
                    rows = try access.children(element, "AXRows").count
                }
            }
            return (DSHNode(element: element, parent: parent, text: text, canFocus: focusable == true,
                            visible: visible, rows: rows, insideWebArea: insideWeb), children)
        }
    }

    // Keep even transparent containers for the existing scoped refs and scroll actions.
    // AXTreeProjection owns CFEqual deduplication, traversal order, limits and incomplete lists.
    static func traverse(_ root: AXUIElement, access: AXAccess, limit: Int = 2000, depth: Int = 50,
                         read: (AXUIElement, Int?, Bool) throws -> (DSHNode, AXObservedChildren)) throws -> DSHObservation {
        var result = DSHObservation()
        var parents: [ObjectIdentifier: Int] = [:]
        var remaining = limit * 2
        do {
            let projection = try AXTreeProjection.project(roots: AXObservedChildren(entries: [root]),
                focusedWindowID: nil, windowScoped: true, maxElements: limit, maxDepth: depth,
                includeMenus: true, details: false, checkCancellation: {
                    try access.cancellation.check()
                    _ = try access.remainingTimeout(access.timeout)
                }, read: { element in
                    let parent = parents.removeValue(forKey: ObjectIdentifier(element))
                    let insideWeb = parent.map { result.nodes[$0].insideWebArea || result.nodes[$0].text.role == "AXWebArea" } ?? false
                    let (node, entries) = try read(element, parent, insideWeb)
                    var children = entries
                    if children.entries.count > remaining {
                        children.entries = Array(children.entries.prefix(remaining))
                        children.elementLimitReached = true
                    }
                    remaining -= children.entries.count
                    for child in children.entries.compactMap({ $0 }) { parents[ObjectIdentifier(child)] = result.nodes.count }
                    result.nodes.append(node)
                    return AXReadNode(text: node.text, children: children)
                })
            if projection.truncated { result.reason = "limit" }
            else if projection.hasUnreadableElements || result.nodes.isEmpty { result.reason = "unreadable" }
        } catch let failure as NativeFailure {
            switch failure.code {
            case "PERMISSION_DENIED", "NATIVE_CANCELLED": throw failure
            case "READ_DEADLINE": result.reason = "deadline"
            default: result.reason = failure.accessibilityError == AXError.cannotComplete.rawValue ? "slow" : "unreadable"
            }
        }
        return result
    }
}

// Legacy window pairing and Chromium's AX hit test are synchronous on the socket worker.
// Bound them to the same monotonic deadline as the tree, without changing input timeouts.
final class DSHReadScope {
    private static let key = "tangu.observation.deadline"
    static var current: DSHReadScope? { Thread.current.threadDictionary[key] as? DSHReadScope }
    private let previous: DSHReadScope?
    let until: ContinuousClock.Instant
    var exhausted: Bool { ContinuousClock.now >= until }

    init(until: ContinuousClock.Instant) {
        previous = Self.current
        self.until = min(previous?.until ?? until, until)
        Thread.current.threadDictionary[Self.key] = self
    }

    func end() { Thread.current.threadDictionary[Self.key] = previous }

    func prepare(_ element: AXUIElement) -> Bool {
        guard !exhausted else { return false }
        return AXUIElementSetMessagingTimeout(element, 0.12) == .success
    }
}
