import Foundation

// Protocol 23 clients sent no version. Select the wire protocol for each
// request so old and new clients can share both the bundle and daemon.
enum MacosWireProtocol: Int {
	case legacy = 23
	case windowBoundInput = 24
	case literalWindowText = 25

	init(request: [String: Any]) {
		self = (request["protocolVersion"] as? Int).flatMap(Self.init(rawValue:)) ?? .legacy
	}

	var windowBoundKeys: Bool { self != .legacy }
}
