#!/usr/bin/env node
// 窗口目录复用规则(window_catalog.swift)的单测:临时编一个 @main 可执行文件跑一遍。
// 只用编出来的窗口表,不截屏、不列真窗口,不需要授权。非 macOS 直接跳过。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.platform !== 'darwin') {
  console.log('window catalog check skipped (not macOS)');
  process.exit(0);
}

const triple = process.arch === 'x64' ? 'x86_64-apple-macosx14.0' : 'arm64-apple-macosx14.0';
const temp = mkdtempSync(path.join(os.tmpdir(), 'cu-window-catalog-'));
try {
  execFileSync('xcrun', [
    'swiftc', '-target', triple, '-parse-as-library',
    '-module-cache-path', path.join(os.tmpdir(), `tangu-cu-window-catalog-test-cache-${process.arch}`),
    '-framework', 'CoreGraphics',
    path.join(root, 'native/macos/window_catalog.swift'),
    path.join(root, 'native/macos/window_catalog_tests.swift'),
    '-o', path.join(temp, 'test'),
  ], { stdio: 'inherit' });
  execFileSync(path.join(temp, 'test'), [], { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
