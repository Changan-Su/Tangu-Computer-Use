import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const scratch = mkdtempSync(join(tmpdir(), 'dsh-upstream-'));
const windows = process.platform === 'win32';
const source = join(scratch, 'source');
const script = join(scratch, 'scripts/dsh-upstream.mjs');
const mock = join(scratch, 'mock-fetch.mjs');
const responses = join(scratch, 'responses.json');
const target = join(scratch, 'native/macos/dsh');
const native = 'packages/computer-use/cua-macos/native';
const repo = 'https://github.com/deepseek-ai/deepseek-harness';
const driver = '1b50c02e2d34734f64d2d22f54eb76cc97b4a663';
const files = [
  'AXAccess', 'AXObservedChildren', 'AXTreeProjection', 'AXTextFormatter', 'AXTreeDifference',
  'Protocol', 'Runtime', 'AXWorker', 'NativePlatform', 'WindowCapture', 'ScreenshotTrace',
  'WindowGeometry', 'WindowSpaces',
  'DesktopInputActivity', 'HeldInputs', 'KeyChord', 'KeyboardInput', 'PIDEventPoster',
  'PointerObstruction', 'RequestAdmission', 'SystemKeyboardInput', 'SystemPointerInput', 'WindowPointerInput',
].map(name => `${name}.swift`);

function git(...args) {
  return execFileSync('git', ['-C', source, '-c', 'core.autocrlf=false', ...args], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
}

function commit(message) {
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').toString().trim();
}

function write(path, contents) {
  const file = join(source, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function invoke(args) {
  return spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, script, ...args], { encoding: 'utf8' });
}

function run(args, error) {
  const result = invoke(args);
  if (error) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, error);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
  return result.stdout.replaceAll('\r\n', '\n');
}

function update(sha, error) {
  return run(['--source', source, '--update', sha], error);
}

function contents() {
  return new Map(readdirSync(target).map(name => [name, readFileSync(join(target, name))]));
}

function status(args, replies = {}, failure) {
  writeFileSync(responses, JSON.stringify(replies));
  const result = invoke(['--status', ...args]);
  assert.equal(result.status, failure ? 1 : 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  if (failure) {
    assert.equal(report.status, 'unknown');
    assert.match(report.reason, failure);
  }
  return report;
}

function remote(sha) {
  const replies = { '/ref/heads/master': { ref: 'refs/heads/master', object: { sha, type: 'commit' } } };
  const root = git('rev-parse', `${sha}^{tree}`).toString().trim();
  replies[`/commits/${sha}`] = { sha, tree: { sha: root } };
  for (const path of ['', 'packages', 'packages/computer-use', 'packages/computer-use/cua-macos',
    native, `${native}/Sources`, `${native}/Sources/CuaNative`]) {
    const id = path ? git('rev-parse', `${sha}:${path}`).toString().trim() : root;
    const tree = git('ls-tree', '-z', id).toString().split('\0').filter(Boolean).map(line => {
      const [mode, type, sha, path] = line.split(/\s+/);
      return { mode, type, sha, path };
    });
    replies[`/trees/${id}`] = { sha: id, tree, truncated: false };
  }
  return replies;
}

try {
  mkdirSync(source);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(dirname(script));
  copyFileSync(new URL('./dsh-upstream.mjs', import.meta.url), script);
  copyFileSync(new URL('./dsh-status.mjs', import.meta.url), join(dirname(script), 'dsh-status.mjs'));
  // Every child runs with a closed set of responses, including the offline and import commands.
  writeFileSync(responses, '{}');
  writeFileSync(mock, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const replies = JSON.parse(readFileSync(new URL('responses.json', import.meta.url)));
    globalThis.fetch = async (url, options) => {
      const prefix = 'https://api.github.com/repos/deepseek-ai/deepseek-harness/git';
      assert.ok(url.startsWith(prefix));
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'User-Agent']);
      assert.equal(options.body, undefined);
      const path = url.slice(prefix.length);
      assert.ok(path in replies, 'Unexpected request ' + path);
      const data = replies[path];
      delete replies[path];
      if (data === 'network') throw new Error('Network failure');
      if (data === 'oversize') return new Response('x'.repeat(262145));
      if (data === 'invalid') return new Response('bad response');
      if (typeof data === 'number') return new Response(null, { status: data });
      return Response.json(data);
    };
  `);
  git('init', '--quiet', '--template=');
  write('package.json', JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.4.1-alpha.1' }));
  for (const name of ['computer-use', 'cua', 'tool-cua', 'cua-macos']) {
    const directory = `packages/computer-use/${name}`;
    write(`${directory}/package.json`, JSON.stringify({
      name: `@deepseek-ai/dsh-${name}`, version: '0.4.1-alpha.1',
      repository: { url: `git+${repo}.git`, directory },
    }));
  }
  write('LICENSE', 'DSH license\n');
  write(`${native}/LICENSE.cua-driver`, 'Cua Driver license\n');
  write(`${native}/upstream.json`, JSON.stringify({
    repository: 'https://github.com/trycua/cua', tag: 'cua-driver-rs-v0.28.0', commit: driver, license: 'MIT',
  }));
  for (const name of files) write(`${native}/Sources/CuaNative/${name}`, `// ${name}\r\n`);
  write(`${native}/Sources/CuaNative/Unselected.swift`, 'excluded');
  git('add', '--all');
  const first = commit('Initial upstream');
  git('commit', '-q', '--allow-empty', '-m', 'Same tree');
  const sameTree = git('rev-parse', 'HEAD').toString().trim();
  write('README.md', 'outside Computer Use');
  git('add', '--all');
  const outside = commit('Change elsewhere');
  write('LICENSE', 'new license');
  git('add', '--all');
  const license = commit('Change root license');
  write('LICENSE', 'DSH license\n');
  write('packages/computer-use/cua/src/api.ts', 'shared');
  git('add', '--all');
  const shared = commit('Change shared code');
  write(`${native}/Sources/CuaNative/AXAccess.swift`, 'changed');
  write('packages/computer-use/cua-windows/src/app.ts', 'other');
  git('add', '--all');
  const second = commit('Second upstream');
  write(`${native}/Sources/CuaNative/AXAccess.swift`, 'dirty worktree');

  run([], /Missing native\/macos\/dsh/);
  run(['--update', first], /--source/);
  update('HEAD', /full 40-character SHA/);
  update(first.slice(0, 12), /full 40-character SHA/);
  run(['--source', source, '--ref', 'HEAD', '--update', first], /--source/);
  run(['--source', join(source, 'packages')], /Expected a local checkout root/);
  run(['--source', source, '--ref', first]);
  assert.equal(existsSync(target), false);
  mkdirSync(target);
  update(first);
  const firstFiles = contents();
  const manifest = JSON.parse(firstFiles.get('upstream.json'));
  assert.equal(manifest.repo, repo);
  assert.equal(manifest.sha, first);
  assert.equal(manifest.version, '0.4.1-alpha.1');
  assert.equal(manifest.tree, git('rev-parse', `${first}^{tree}`).toString().trim());
  assert.equal(manifest.computerUse.tree, git('rev-parse', `${first}:packages/computer-use`).toString().trim());
  assert.equal(manifest.cuaDriver.commit, driver);
  assert.deepEqual([...firstFiles.keys()].sort(), [...files, 'LICENSE', 'LICENSE.cua-driver', 'cua-driver.json', 'upstream.json'].sort());
  for (const entry of manifest.files) {
    const bytes = git('cat-file', 'blob', `${first}:${entry.source}`);
    assert.deepEqual(firstFiles.get(entry.path), bytes);
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'));
  }
  run([]);
  run(['--check', '--source', source, '--ref', first]);
  if (windows) {
    const gitPath = source.replaceAll('\\', '/').replace(/^[A-Z]:/, drive => drive.toLowerCase());
    run(['--check', '--source', gitPath, '--ref', first]);
  }
  const preview = run(['--source', source]);
  assert.match(preview, new RegExp(`HEAD ${second}`));
  assert.match(preview, /shared \(1\)\n  A packages\/computer-use\/cua\/src\/api.ts/);
  assert.match(preview, /native \(1\)\n  M .*AXAccess.swift/);
  assert.match(preview, /other \(1\)\n  A packages\/computer-use\/cua-windows\/src\/app.ts/);
  const ref = '/ref/heads/master';
  const same = status([], { [ref]: remote(first)[ref] });
  assert.equal(same.status, 'same-commit');
  assert.equal(same.candidate.sha, first);
  assert.deepEqual(same.selected, []);
  assert.equal(status([], remote(sameTree)).status, 'same-tree');
  assert.equal(status([], remote(outside)).status, 'other-changes');
  const licenseReport = status([], remote(license));
  assert.equal(licenseReport.status, 'selected-changed');
  assert.equal(licenseReport.computerUseChanged, false);
  assert.deepEqual(licenseReport.selected, ['LICENSE']);
  const sharedReport = status([], remote(shared));
  assert.equal(sharedReport.status, 'computer-use-changed');
  assert.equal(sharedReport.computerUseChanged, true);
  assert.deepEqual(sharedReport.selected, []);
  const changedReport = status([], remote(second));
  assert.equal(changedReport.status, 'selected-changed');
  assert.deepEqual(changedReport.selected, [`${native}/Sources/CuaNative/AXAccess.swift`]);
  assert.equal(changedReport.baseline, 'manifest-only');
  assert.equal(changedReport.candidate.tree, git('rev-parse', `${second}^{tree}`).toString().trim());
  const local = status(['--source', source, '--ref', second]);
  assert.deepEqual(local.candidate, changedReport.candidate);
  assert.deepEqual(local.selected, changedReport.selected);
  assert.equal(local.baseline, 'verified-git');
  assert.deepEqual(local.changes, { shared: 1, native: 1, other: 1 });
  assert.equal(status(['--source', source, '--ref', first]).status, 'same-commit');
  const shallow = join(scratch, 'shallow');
  git('clone', '-q', '--depth=1', '--no-checkout', pathToFileURL(source).href, shallow);
  const partial = status(['--source', shallow, '--ref', second]);
  assert.equal(partial.baseline, 'manifest-only');
  assert.deepEqual(partial.selected, changedReport.selected);
  assert.equal(partial.changes, undefined);
  run(['--source', shallow, '--update', second], /Pinned commit .* missing/);
  status(['--source', source, '--update', second], {}, /cannot be combined/);
  status(['--check'], {}, /cannot be combined/);
  status(['--ref', second], {}, /requires --source/);
  for (const [data, reason] of [
    [429, /HTTP 429/], [302, /HTTP 302/], ['network', /Network failure/],
    ['oversize', /too large/], ['invalid', /Invalid GitHub metadata/],
    [{ ref: 'refs/heads/master', object: { type: 'commit', sha: 'bad' } }, /Invalid GitHub master ref/],
  ]) status([], { [ref]: data }, reason);
  const incomplete = remote(second);
  const root = incomplete[`/commits/${second}`].tree.sha;
  const rootTree = incomplete[`/trees/${root}`];
  rootTree.truncated = true;
  status([], incomplete, /truncated/);
  rootTree.truncated = false;
  const original = rootTree.tree;
  rootTree.tree = [...original, original[0]];
  status([], incomplete, /Invalid GitHub tree entry/);
  rootTree.tree = original;
  rootTree.sha = first;
  status([], incomplete, /mismatched/);
  rootTree.sha = root;
  rootTree.tree = rootTree.tree.filter(entry => entry.path !== 'LICENSE');
  status([], incomplete, /Missing GitHub path LICENSE/);
  const badCommit = remote(second);
  badCommit[`/commits/${second}`].sha = first;
  status([], badCommit, /Invalid GitHub commit tree/);
  assert.deepEqual(contents(), firstFiles);
  update(second);
  assert.equal(readFileSync(join(target, 'AXAccess.swift'), 'utf8'), 'changed');
  const clean = contents();
  update(second);
  assert.deepEqual(contents(), clean);

  const changed = join(target, 'AXAccess.swift');
  const manifestFile = join(target, 'upstream.json');
  function rejected(error) {
    run([], error);
    update(first, error);
  }
  writeFileSync(changed, 'local edits');
  rejected(/SHA-256 mismatch for AXAccess.swift/);
  status([], {}, /SHA-256 mismatch for AXAccess.swift/);
  assert.equal(readFileSync(changed, 'utf8'), 'local edits');
  unlinkSync(changed);
  rejected(/Missing AXAccess.swift/);
  writeFileSync(changed, clean.get('AXAccess.swift'));
  const renamed = join(target, 'axaccess.swift');
  const temporary = join(target, 'rename.tmp');
  renameSync(changed, temporary);
  renameSync(temporary, renamed);
  rejected(/Unexpected file axaccess.swift/);
  renameSync(renamed, temporary);
  renameSync(temporary, changed);
  writeFileSync(join(target, 'extra'), 'unowned');
  rejected(/Unexpected file extra/);
  unlinkSync(join(target, 'extra'));
  unlinkSync(changed);
  const external = join(scratch, 'external');
  writeFileSync(external, clean.get('AXAccess.swift'));
  // Windows can create a junction even when it cannot create file symlinks.
  if (windows) symlinkSync(source, changed, 'junction');
  else symlinkSync(external, changed, 'file');
  rejected(/regular unlinked file/);
  if (windows) rmdirSync(changed);
  else unlinkSync(changed);
  linkSync(external, changed);
  rejected(/regular unlinked file/);
  unlinkSync(changed);
  writeFileSync(changed, clean.get('AXAccess.swift'));
  for (const [before, after] of [[second, first], ['0.4.1-alpha.1', '0.4.2'], [driver, first]]) {
    writeFileSync(manifestFile, clean.get('upstream.json').toString().replace(before, after));
    rejected(/upstream.json differs/);
  }
  writeFileSync(manifestFile, clean.get('upstream.json'));
  const lock = join(dirname(target), '.dsh-update');
  mkdirSync(lock);
  update(first, /EEXIST/);
  rmSync(lock, { recursive: true });
  assert.deepEqual(contents(), clean);

  const moved = join(scratch, 'moved');
  renameSync(target, moved);
  symlinkSync(moved, target, windows ? 'junction' : 'dir');
  rejected(/directory without links/);
  if (windows) rmdirSync(target);
  else unlinkSync(target);
  renameSync(moved, target);
  // Store the link in Git even when the checkout has core.symlinks=false.
  const unsafe = `${native}/Sources/CuaNative/AXAccess.swift`;
  write('link-target', 'AXObservedChildren.swift');
  const link = git('hash-object', '-w', 'link-target').toString().trim();
  git('update-index', '--cacheinfo', '120000', link, unsafe);
  const linked = commit('Reject linked Git object');
  update(linked, /regular Git file/);
  status([], remote(linked), /regular Git file/);
  assert.deepEqual(contents(), clean);
  git('update-index', '--force-remove', unsafe);
  update(commit('Reject missing Git object'), /regular Git file/);
  assert.deepEqual(contents(), clean);
  assert.equal(existsSync(lock), false);
  run([]);
  console.log('DSH upstream checks passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
