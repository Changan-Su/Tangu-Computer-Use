import Foundation

@main
struct VoiceAppNamesTests {
	static func main() throws {
		let fm = FileManager.default
		let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
		defer { try? fm.removeItem(atPath: root) }
		let apps = root + "/Apps"
		let running = root + "/Running.app"
		let installed = apps + "/Other.app"
		func write(_ path: String, _ data: Data) throws {
			try fm.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
			try data.write(to: URL(fileURLWithPath: path), options: .atomic)
		}
		func plist(_ path: String, _ fields: [String: Any]) throws {
			try write(path, PropertyListSerialization.data(fromPropertyList: fields, format: .binary, options: 0))
		}
		func ids() throws -> [String] {
			try VoiceAppNames.matches("Paper", direct: running, running: [running], roots: [apps])
		}
		try plist(running + "/Contents/Info.plist", ["CFBundleIdentifier": "test.running"])
		let strings = running + "/Contents/Resources/en.LPROJ/InfoPlist.strings"
		try write(strings, Data("\"CFBundleDisplayName\" = \"PAPER.app\";".utf8))
		var found = try VoiceAppNames.matches("Paper", direct: nil, running: [running], roots: [apps])
		precondition(found == ["test.running"])
		try plist(installed + "/Contents/Info.plist", ["CFBundleIdentifier": "test.other"])
		let table = installed + "/Contents/Resources/InfoPlist.LOCTABLE"
		try plist(table, ["zh-Hans": ["CFBundleName": "Paperclip"]])
		found = try ids()
		precondition(found == ["test.running"])
		try plist(table, ["zh-Hans": ["CFBundleName": "Paper"]])
		found = try ids()
		precondition(found == ["test.other", "test.running"])
		try fm.removeItem(atPath: installed)
		found = try ids()
		precondition(found == ["test.running"])
		try fm.removeItem(atPath: strings)
		found = try VoiceAppNames.matches("Paper", direct: nil, running: [running], roots: [apps])
		precondition(found.isEmpty)
		try write(strings, Data([255, 0, 1]))
		do {
			_ = try VoiceAppNames.matches("Paper", direct: nil, running: [running], roots: [apps])
			fatalError("Unreadable aliases cannot rule out a second app")
		} catch {}
		print("PASS live app lookup refreshes installed and running aliases and rejects partial reads")
	}
}
