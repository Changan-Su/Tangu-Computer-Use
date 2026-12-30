// Each catalog belongs to one request for one running application. Never cache its input flags.
import Foundation
import ApplicationServices

enum DSHAttributeScope {
    case outline, window, sheet

    var names: [String] {
        switch self {
        case .outline: return AXAccess.observationAttributes
        case .sheet: return ["AXRole", "AXTitle", "AXSubrole", "AXPosition", "AXSize"]
        case .window: return Self.sheet.names + [
            "AXMinimized", "AXMain", "AXFocused", "AXModal", "AXSheets", "AXChildren"
        ]
        }
    }
}

struct DSHWindowFields {
    let title: String?
    let role: String
    let subrole: String
    let frame: CGRect
    var minimized = false
    var main = false
    var focused = false
    var modal = false
    var sheets: [AXUIElement] = []
}

struct DSHWindowCatalog {
    let owner: ProcessIdentity
    let connected: () -> Bool
    let access = AXAccess(deadline: .now + .milliseconds(1500), timeout: 0.25, cancellation: CancellationLatch())

    func check() throws {
        if !connected() { access.cancellation.cancel() }
        try access.cancellation.check()
        _ = try access.remainingTimeout(access.timeout)
    }

    static func unavailable() -> NativeFailure {
        NativeFailure(code: "READ_FAILED", message: "Could not verify the complete window list. Stop before choosing a window.")
    }

    // AXSheets is absent on some systems. DSH discovers AXSheet children and deduplicates
    // identical elements. Preserve sheets explicitly reported by older applications too.
    static func attached(to window: AXUIElement, declared: [AXUIElement], children: [AXUIElement],
                         verifyOwner: () throws -> Void, role: (AXUIElement) throws -> String?) throws -> [AXUIElement] {
        let count = declared.count + children.count
        guard count <= 4096 else { throw unavailable() }
        let reported = Set(declared)
        let discovery = try AXRootDiscovery.discover(roots: [window], maxElements: count + 1,
            role: { item in
                if CFEqual(item, window) { return "AXWindow" }
                if reported.contains(item) { return "AXSheet" }
                return try role(item)
            }, children: { CFEqual($0, window) ? declared + children : [] })
        // Listing asserts there are no additional sheets. An invalid child precludes that claim.
        try discovery.validateWindowSelection(hasMatch: false, verifyOwnership: verifyOwner)
        return Array(discovery.roots.dropFirst())
    }

    func fields(_ element: AXUIElement, sheet: Bool) throws -> DSHWindowFields {
        try check()
        defer { AXUIElementSetMessagingTimeout(element, 0) }
        let values = try access.metadata(element, scope: sheet ? .sheet : .window)
        let node = try access.nodeObservation(attributes: values) { try access.attribute(element, $0) }
        guard node.role != "AXApplication" else { throw Self.unavailable() }
        let rect = try access.bounds(position: node.attribute("AXPosition"), size: node.attribute("AXSize"))
        var record = try DSHWindowFields(title: node.attribute("AXTitle") as? String, role: node.role,
            subrole: node.attribute("AXSubrole") as? String ?? "",
            frame: rect.map { CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height) } ?? .zero)
        if sheet { return record }
        record.minimized = try node.boolean("AXMinimized") ?? false
        record.main = try node.boolean("AXMain") ?? false
        record.focused = try node.boolean("AXFocused") ?? false
        record.modal = try node.boolean("AXModal") ?? false
        let reported = try access.childValues(node.attribute("AXSheets"), attribute: "AXSheets")
        let children = try access.childValues(node.attribute("AXChildren"), attribute: "AXChildren")
        record.sheets = try Self.attached(to: element, declared: reported, children: children,
                                         verifyOwner: { try NativePlatform.verify(owner) }) { child in
            try check()
            defer { AXUIElementSetMessagingTimeout(child, 0) }
            return try access.string(child, "AXRole")
        }
        return record
    }

    func read(_ app: AXUIElement) throws -> (windows: [AXUIElement], fields: [AXUIElement: DSHWindowFields]) {
        try check()
        defer { AXUIElementSetMessagingTimeout(app, 0) }
        let windows = try access.children(app, "AXWindows")
        guard windows.count <= 128 else { throw Self.unavailable() }
        var snapshot: [AXUIElement: DSHWindowFields] = [:]
        for window in windows {
            guard !CFEqual(window, app) else { throw Self.unavailable() }
            let record = try fields(window, sheet: false)
            snapshot[window] = record
            for sheet in record.sheets where snapshot[sheet] == nil {
                snapshot[sheet] = try fields(sheet, sheet: true)
            }
        }
        try check()
        return (windows, snapshot)
    }
}
