import Foundation
import ApplicationServices

@main enum DSHObservationTest {
    static func main() throws {
        let fields = Set(AXAccess.observationAttributes)
        precondition(fields.isSuperset(of: ["AXRole", "AXSubrole", "AXProtectedContent", "AXChildren"]))
        precondition(fields.isDisjoint(with: ["AXValue", "AXSelectedText", "AXSelectedTextRange"]))
        var valueReads = 0
        for (role, subrole, protected) in [
            ("AXSecureTextField", "", false), ("AXTextField", "AXSecureTextField", false),
            ("AXTextField", "", true), ("AXUnknown", "", false), ("", "", false)
        ] {
            let value = AXAccess.allowedValue(role: role, subrole: subrole, protected: { protected }) {
                valueReads += 1
                return "not for display"
            }
            precondition(value == nil && valueReads == 0)
        }
        let ordinary = AXAccess.allowedValue(role: "AXTextField", subrole: "", protected: { nil }) {
            valueReads += 1
            return "plain"
        }
        precondition(ordinary == "plain" && valueReads == 1)
        let owner = AXUIElementCreateApplication(getpid())
        do {
            _ = try DSHObservation.read(owner, until: .now + .seconds(1), connected: { false })
            preconditionFailure("Disconnected reads must stop before the first AX call")
        } catch let failure as NativeFailure { precondition(failure.code == "NATIVE_CANCELLED") }
        let same = AXUIElementCreateApplication(getpid())
        let child = AXUIElementCreateSystemWide()
        precondition(CFEqual(owner, same) && !CFEqual(owner, child))
        let access = AXAccess(deadline: .now + .seconds(5), timeout: 0.2, cancellation: CancellationLatch())
        for scope in [DSHAttributeScope.sheet, .window] {
            let attrs = scope.names
            precondition(Set(attrs).count == attrs.count)
            precondition(Set(attrs).isDisjoint(with: ["AXValue", "AXSelectedText", "AXSelectedTextRange", "AXDescription"]))
        }
        let declared = AXUIElementCreateApplication(100)
        let sibling = AXUIElementCreateApplication(101)
        var verified = 0
        let sheets = try DSHWindowCatalog.attached(to: owner, declared: [declared],
            children: [declared, sibling, child, child], verifyOwner: { verified += 1 }) { element in
            CFEqual(element, sibling) ? "AXGroup" : "AXSheet"
        }
        precondition(verified == 1 && sheets.count == 2 && CFEqual(sheets[0], declared) && CFEqual(sheets[1], child))
        for error in [AXError.invalidUIElement, .cannotComplete] {
            do {
                _ = try DSHWindowCatalog.attached(to: owner, declared: [declared], children: [child], verifyOwner: {}) { _ in
                    throw access.failure(error, "missing sheet")
                }
                preconditionFailure("An incomplete child list cannot prove the number of windows")
            } catch let failure as NativeFailure { precondition(failure.accessibilityError == error.rawValue) }
        }
        do {
            _ = try DSHWindowCatalog.attached(to: owner, declared: [], children: [], verifyOwner: {
                throw NativeFailure(code: "STALE_APP", message: "")
            }, role: { _ in nil })
            preconditionFailure("A changed process must invalidate the catalog")
        } catch let failure as NativeFailure { precondition(failure.code == "STALE_APP") }
        let catalog = DSHWindowCatalog(owner: try NativePlatform.identity(getpid()), connected: { false })
        do {
            _ = try catalog.read(owner)
            preconditionFailure("Cancelled requests must stop before listing windows")
        } catch let failure as NativeFailure { precondition(failure.code == "NATIVE_CANCELLED") }
        print("PASS DSH window fields, sheet identity, failed discovery, process replacement and cancellation")
        let attributed = try access.nodeObservation(attributes: ["AXRole": "AXWebArea" as CFString]) { _ in
            preconditionFailure("A valid batch must not call the fallback")
        }
        precondition(attributed.role == "AXWebArea")
        var error = AXError.cannotComplete
        do {
            _ = try AXAccess.batchAttribute(AXValueCreate(.axError, &error)!, name: "AXChildren")
            preconditionFailure("Cannot complete was read as an empty child list")
        } catch let failure as NativeFailure { precondition(failure.accessibilityError == error.rawValue) }
        func walk(children: [AXUIElement?], limit: Int = 20, depth: Int = 10,
                  using source: AXAccess? = nil, fault: NativeFailure? = nil) throws -> DSHObservation {
            try DSHObservation.traverse(owner, access: source ?? access, limit: limit, depth: depth) { element, parent, web in
                let first = parent == nil
                if !first, let fault { throw fault }
                let text = AXTextNode(role: first ? "AXWebArea" : "AXButton", title: "test", actions: [])
                return (DSHNode(element: element, parent: parent, text: text, canFocus: false, visible: [:],
                                rows: nil, insideWebArea: web),
                        AXObservedChildren(entries: first ? children : [same]))
            }
        }
        let complete = try walk(children: [same, child, child])
        precondition(complete.nodes.count == 2 && complete.nodes[1].parent == 0 && complete.nodes[1].insideWebArea)
        precondition(complete.complete && complete.confirmedGone(matched: false) && !complete.confirmedGone(matched: true))
        for partial in [
            try walk(children: [nil, child]), try walk(children: [child], limit: 1),
            try walk(children: [child], depth: 0), try walk(children: [child], fault: NativeFailure(code: "READ_DEADLINE", message: "")),
            try walk(children: [child], fault: access.failure(.cannotComplete, "slow")),
            try walk(children: [child], fault: access.failure(.invalidUIElement, "stale"))
        ] {
            precondition(!partial.confirmedGone(matched: false) && partial.status["outline"] == "partial")
            precondition(partial.nodes.first?.text.role == "AXWebArea")
        }
        let expired = AXAccess(deadline: .now - .milliseconds(10), timeout: 0.2, cancellation: CancellationLatch())
        let skipped = try walk(children: [child], using: expired)
        precondition(skipped.nodes.isEmpty && skipped.reason == "deadline" && skipped.status["outline"] == "skipped")
        let scope = DSHReadScope(until: .now - .milliseconds(5))
        let nested = DSHReadScope(until: .now + .seconds(10))
        precondition(nested.exhausted && DSHReadScope.current === nested)
        nested.end()
        precondition(DSHReadScope.current === scope)
        scope.end()
        precondition(DSHReadScope.current == nil)
        do {
            _ = try walk(children: [child], fault: access.failure(.apiDisabled, "disabled"))
            preconditionFailure("Permission denial must be an error")
        } catch let failure as NativeFailure { precondition(failure.code == "PERMISSION_DENIED") }
        access.cancellation.cancel()
        do {
            _ = try walk(children: [child])
            preconditionFailure("Cancellation must stop traversal")
        } catch let failure as NativeFailure { precondition(failure.code == "NATIVE_CANCELLED") }
        print("PASS DSH observation coverage, deduplication, protected fields, deadlines and cancellation")
        try runDSHCaptureTests()
        let done = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            do { try DSHInputTest.run() }
            catch { fatalError("DSH input probe failed \(error)") }
            done.signal()
        }
        precondition(done.wait(timeout: .now() + 6) == .success, "Input probe timed out")
    }
}
