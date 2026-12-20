#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp native/macos/duplex_tests.swift "$work/main.swift"
xcrun swiftc -D FREEFALL_TEST "$work/main.swift" native/macos/duplex.swift -target "$(uname -m)-apple-macosx14.0" -o "$work/socket"
node scripts/check-duplex.mjs "$work/socket"
