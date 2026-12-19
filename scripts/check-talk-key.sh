#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sed '/^private func keyEvent/,$d' native/macos/talk_key.swift > "$work/main.swift"
cat native/macos/talk_key_tests.swift >> "$work/main.swift"
xcrun swiftc -D FREEFALL_TEST "$work/main.swift" native/macos/duplex.swift -target "$(uname -m)-apple-macosx14.0" -o "$work/test"
export TANGU_HARNESS_QUIET=1
"$work/test" "${1:-$work}/hud.png"
"$work/test" "${1:-$work}/hud-zh.png" --zh
