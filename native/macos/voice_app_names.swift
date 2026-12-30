import AppKit
import os

/// A running window title may also be the localized name of another installed app.
/// Read the files on every request. Launch Services alone only knows some locales.
enum VoiceAppNames {
	static func identifiers(_ name: String) throws -> [String] {
		let ws = NSWorkspace.shared
		return try matches(name, direct: ws.fullPath(forApplication: name),
			running: ws.runningApplications.compactMap { $0.bundleURL?.path },
			roots: ["/Applications", "/Applications/Utilities", "/System/Applications",
				"/System/Applications/Utilities", NSHomeDirectory() + "/Applications"])
	}

	private static func entries(_ path: String) throws -> [String] {
		do { return try FileManager.default.contentsOfDirectory(atPath: path) }
		catch CocoaError.fileReadNoSuchFile { return [] }
	}

	private static func dictionary(_ path: String) throws -> NSDictionary {
		guard let value = NSDictionary(contentsOfFile: path) else { throw CocoaError(.fileReadCorruptFile) }
		return value
	}

	static func matches(_ name: String, direct: String?, running: [String], roots: [String]) throws -> [String] {
		var paths = Set(running)
		for root in roots {
			for file in try entries(root) where file.lowercased().hasSuffix(".app") { paths.insert(root + "/" + file) }
		}
		if let direct { paths.insert(direct) }
		// A few readers keep a bundle with many locales from holding up window discovery.
		// Join before using any result. A failed read invalidates the entire lookup.
		let bundles = Array(paths), wanted = name.lowercased()
		let count = min(bundles.count, 4)
		let results = OSAllocatedUnfairLock(initialState: [Result<Set<String>, Error>]())
		DispatchQueue.concurrentPerform(iterations: count) { lane in
			let result = Result {
				var found = Set<String>()
				for i in stride(from: lane, to: bundles.count, by: count) {
					let path = bundles[i]
					if let id = try identifier(path, wanted: wanted, direct: path == direct) { found.insert(id) }
				}
				return found
			}
			results.withLock { $0.append(result) }
		}
		var ids = Set<String>()
		for result in results.withLock({ $0 }) { ids.formUnion(try result.get()) }
		return ids.sorted()
	}

	private static func identifier(_ path: String, wanted: String, direct: Bool) throws -> String? {
		func matchesName(_ fields: NSDictionary) -> Bool {
			for key in ["CFBundleName", "CFBundleDisplayName"] {
				guard let value = (fields[key] as? String)?.lowercased() else { continue }
				if value == wanted || value == wanted + ".app" { return true }
			}
			return false
		}
		let resources = path + "/Contents/Resources"
		var matched = direct
		if !matched {
			let files = try entries(resources)
			for tableName in files where tableName.lowercased() == "infoplist.loctable" {
				let table = try dictionary(resources + "/" + tableName)
				matched = matched || table.allValues.contains { ($0 as? NSDictionary).map(matchesName) == true }
			}
			for locale in files where !matched && locale.lowercased().hasSuffix(".lproj") {
				let file = resources + "/" + locale + "/InfoPlist.strings"
				var info = stat()
				if stat(file, &info) != 0 {
					if errno == ENOENT || errno == ENOTDIR { continue }
					throw CocoaError(.fileReadUnknown)
				}
				// Some bundles ship empty localization files.
				if info.st_size == 0, try Data(contentsOf: URL(fileURLWithPath: file)).isEmpty { continue }
				matched = try matchesName(dictionary(file))
			}
		}
		guard matched else { return nil }
		guard let id = try dictionary(path + "/Contents/Info.plist")["CFBundleIdentifier"] as? String,
			!id.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
		return id
	}
}
