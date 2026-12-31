import Foundation

@main
struct VoiceAppNamesTests {
	static func main() throws {
		let fm = FileManager.default
		let temp = ProcessInfo.processInfo.environment["TMPDIR"] ?? fm.temporaryDirectory.path
		guard let directory = realpath(temp, nil) else { throw CocoaError(.fileReadUnknown) }
		defer { free(directory) }
		let root = String(cString: directory) + "/" + UUID().uuidString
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
		let sample = root + "/Example.app"
		let resources = sample + "/Contents/Resources"
		let metadata = sample + "/Contents/Info.plist"
		func aliases(_ path: String = sample, id: String = "test.sample") -> [String] {
			VoiceAppNames.runningNames(at: URL(fileURLWithPath: path), bundleId: id)
		}
		try plist(metadata, ["CFBundleIdentifier": "test.sample", "CFBundleName": "Mail",
			"CFBundleDisplayName": "Example Mail", "CFBundleExecutable": "unrelated"])
		try write(resources + "/zh.lproj/InfoPlist.strings", "\"CFBundleDisplayName\" = \"邮件\";".data(using: .utf16)!)
		try plist(resources + "/zh-Hans.lproj/InfoPlist.strings", ["CFBundleName": "Mail", "CFBundleDisplayName": "邮箱"])
		try write(resources + "/en.lproj/InfoPlist.strings", Data("\"CFBundleName\" = \"Letters\";".utf8))
		try plist(resources + "/other.lproj/InfoPlist.strings", ["CFBundleName": "unrelated"])
		let declared = ["Example Mail", "Letters", "Mail", "邮件", "邮箱"].sorted()
		precondition(aliases() == declared)
		precondition(aliases(id: "test.mismatch").isEmpty)
		precondition(aliases(id: "").isEmpty)
		let external = root + "/outside/InfoPlist.strings"
		try plist(external, ["CFBundleIdentifier": "test.sample", "CFBundleName": "outside"])
		try fm.createDirectory(atPath: resources + "/English.lproj", withIntermediateDirectories: true)
		try fm.createSymbolicLink(atPath: resources + "/English.lproj/InfoPlist.strings", withDestinationPath: external)
		try fm.createSymbolicLink(atPath: resources + "/zh-Hant.lproj", withDestinationPath: root + "/outside")
		try fm.createSymbolicLink(atPath: root + "/Alias.app", withDestinationPath: sample)
		precondition(aliases(root + "/Alias.app").isEmpty)
		precondition(aliases() == declared)
		try fm.removeItem(atPath: metadata)
		try fm.createSymbolicLink(atPath: metadata, withDestinationPath: external)
		precondition(aliases().isEmpty)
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
