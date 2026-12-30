import Foundation

// Protocol 23 clients sent no version. Select the wire protocol for each
// request so old and new clients can share both the bundle and daemon.
enum MacosWireProtocol: Int {
	case legacy = 23
	case windowBoundInput = 24
	case literalWindowText = 25
	case committedWindowText = 26
	case dshObservation = 27
	case dshInput = 28

	init(request: [String: Any]) {
		self = (request["protocolVersion"] as? Int).flatMap(Self.init(rawValue:)) ?? .legacy
	}

	var windowBoundKeys: Bool { self != .legacy }
	var literalWindowKeys: Bool { rawValue >= Self.literalWindowText.rawValue }
	var supportsCommittedWindowText: Bool { rawValue >= Self.committedWindowText.rawValue }
	var usesDSHObservation: Bool { self == .dshObservation || self == .dshInput }
	var usesDSHInput: Bool { self == .dshInput }
}
