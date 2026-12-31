// node scripts/dsh-upstream.mjs [--check] [--source <checkout> [--ref <ref>]]
// node scripts/dsh-upstream.mjs --source <checkout> --update <full commit SHA>
// node scripts/dsh-upstream.mjs --status [--source <checkout> [--ref <ref>]]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { officialTip } from './dsh-status.mjs';

const repo = 'https://github.com/deepseek-ai/deepseek-harness';
const computerUse = 'packages/computer-use';
const native = `${computerUse}/cua-macos/native`;
const target = fileURLToPath(new URL('../native/macos/dsh', import.meta.url));
const shaPattern = /^[a-f0-9]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const swift = [
  'AXAccess', 'AXObservedChildren', 'AXTreeProjection', 'AXTextFormatter', 'AXTreeDifference',
  'Protocol', 'Runtime', 'AXWorker', 'NativePlatform', 'WindowCapture', 'ScreenshotTrace',
  'WindowGeometry', 'WindowSpaces',
  'DesktopInputActivity', 'HeldInputs', 'KeyChord', 'KeyboardInput', 'PIDEventPoster',
  'PointerObstruction', 'RequestAdmission', 'SystemKeyboardInput', 'SystemPointerInput', 'WindowPointerInput',
];
const sources = new Map([
  ...swift.map(name => [`${name}.swift`, `${native}/Sources/CuaNative/${name}.swift`]),
  ['cua-driver.json', `${native}/upstream.json`],
  ['LICENSE', 'LICENSE'],
  ['LICENSE.cua-driver', `${native}/LICENSE.cua-driver`],
]);
const packages = ['computer-use', 'cua', 'tool-cua', 'cua-macos'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function git(checkout, ...args) {
  // A sparse or partial checkout must fail locally if an object is missing.
  return execFileSync('git', ['-C', checkout, ...args], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCommit(checkout, ref) {
  requireThat(/^[\w./-]+(?:[~^]\d*)*$/.test(ref) && !ref.startsWith('-'), 'Invalid Git ref');
  const sha = git(checkout, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim();
  requireThat(shaPattern.test(sha), 'Expected a SHA-1 Git commit');
  return sha;
}

function hasObject(checkout, sha) {
  try {
    git(checkout, 'cat-file', '-e', sha);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function makeManifest(metadata, files) {
  const { sha, tree, version, computerUse: subtree, packages: modules } = metadata;
  requireThat(shaPattern.test(sha) && shaPattern.test(tree) && versionPattern.test(version), 'Invalid DSH revision or version');
  requireThat(subtree.path === computerUse && shaPattern.test(subtree.tree), 'Invalid computer-use tree');
  for (const name of packages) {
    const entry = modules[name];
    requireThat(shaPattern.test(entry.tree) && versionPattern.test(entry.version), `Invalid package ${name}`);
  }
  const driver = JSON.parse(files.get('cua-driver.json'));
  requireThat(driver.repository === 'https://github.com/trycua/cua' && shaPattern.test(driver.commit)
    && typeof driver.tag === 'string' && driver.tag && driver.license === 'MIT', 'Invalid Cua Driver provenance');
  const manifest = {
    repo, sha, tree, version, computerUse: subtree, packages: modules,
    cuaDriver: { repository: driver.repository, tag: driver.tag, commit: driver.commit, license: driver.license },
    files: [...files].map(([path, bytes]) => ({ path, source: sources.get(path), sha256: digest(bytes) })),
  };
  // Bind the revision and package versions to the file list for offline checks.
  return Buffer.from(JSON.stringify({ ...manifest, snapshotSha256: digest(JSON.stringify(manifest)) }, null, 2) + '\n');
}

function inventory(checkout, sha) {
  const entries = new Map();
  const listing = git(checkout, 'ls-tree', '-r', '-t', '-z', '--full-tree', sha, '--', 'LICENSE', 'package.json', computerUse);
  for (const record of listing.toString().split('\0')) {
    if (!record) continue;
    const [mode, type, id, path] = record.match(/^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/).slice(1);
    entries.set(path, { mode, type, id });
  }
  const tree = git(checkout, 'rev-parse', `${sha}^{tree}`).toString().trim();
  return { sha, tree, entries };
}

function snapshot(checkout, sha, paths = [...sources.keys()]) {
  const { tree, entries } = inventory(checkout, sha);
  function blob(path) {
    const item = entries.get(path);
    requireThat(item?.type === 'blob' && /^100(644|755)$/.test(item.mode), `Expected a regular Git file at ${path}`);
    return git(checkout, 'cat-file', 'blob', item.id);
  }
  const root = JSON.parse(blob('package.json'));
  requireThat(root.name === '@deepseek-ai/dsh-root', 'Expected the DeepSeek Harness root package');
  const modules = {};
  for (const name of packages) {
    const path = `${computerUse}/${name}`;
    const pkg = JSON.parse(blob(`${path}/package.json`));
    requireThat(pkg.name === `@deepseek-ai/dsh-${name}` && pkg.repository?.url === `git+${repo}.git`
      && pkg.repository.directory === path, `Unexpected upstream package at ${path}`);
    modules[name] = { version: pkg.version, tree: entries.get(path).id };
  }
  const metadata = {
    sha, tree, version: root.version,
    computerUse: { path: computerUse, tree: entries.get(computerUse).id }, packages: modules,
  };
  const files = new Map(paths.map(path => [path, blob(sources.get(path))]));
  files.set('upstream.json', makeManifest(metadata, files));
  return { metadata, files, entries };
}

function directory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  requireThat(stat.isDirectory(), `Expected a directory without links at ${path}`);
  return true;
}

function readSnapshot(path, allowOlder = false) {
  if (!directory(path)) return;
  const names = readdirSync(path);
  if (!names.length) return;
  for (const name of names) {
    requireThat(name === 'upstream.json' || sources.has(name), `Unexpected file ${name}`);
    const stat = lstatSync(join(path, name));
    requireThat(stat.isFile() && stat.nlink === 1, `Expected a regular unlinked file at ${name}`);
  }
  requireThat(names.includes('upstream.json'), 'Missing upstream.json');
  const bytes = readFileSync(join(path, 'upstream.json'));
  const metadata = JSON.parse(bytes);
  const listed = new Set(metadata.files.map(file => file.path));
  const files = new Map();
  for (const name of sources.keys()) {
    // A new Swift module can be added to the allowlist after the last import.
    if (allowOlder && !listed.has(name) && !names.includes(name) && name.endsWith('.swift')) continue;
    requireThat(names.includes(name), `Missing ${name}`);
    files.set(name, readFileSync(join(path, name)));
  }
  for (const item of metadata.files) {
    requireThat(files.has(item.path) && digest(files.get(item.path)) === item.sha256, `SHA-256 mismatch for ${item.path}`);
  }
  const expected = makeManifest(metadata, files);
  requireThat(expected.equals(bytes), 'upstream.json differs from the recorded revision or file list');
  files.set('upstream.json', bytes);
  return { metadata, files };
}

function verify(actual, expected) {
  requireThat(Boolean(actual) === Boolean(expected), 'The DSH directory changed during verification');
  if (!actual) return;
  for (const [name, bytes] of expected.files) {
    requireThat(actual.files.get(name)?.equals(bytes), `Upstream mismatch for ${name}`);
  }
  requireThat(actual.files.size === expected.files.size, 'Unexpected DSH files');
}

function changesBetween(oldEntries, newEntries) {
  const groups = { shared: [], native: [], other: [] };
  const paths = new Set([...oldEntries.keys(), ...newEntries.keys()]);
  for (const path of [...paths].sort()) {
    const a = oldEntries.get(path);
    const b = newEntries.get(path);
    if (a?.type === 'tree' || b?.type === 'tree' || (a?.id === b?.id && a?.mode === b?.mode)) continue;
    const name = path.slice(computerUse.length + 1).split('/')[0];
    const shared = path.startsWith(computerUse + '/') && packages.includes(name) && name !== 'cua-macos';
    const group = path.startsWith(native + '/') ? 'native' : shared ? 'shared' : 'other';
    const change = !a ? 'A' : !b ? 'D' : 'M';
    groups[group].push(`${change} ${path}`);
  }
  return groups;
}

function statusReport(previous, candidate, source) {
  const { sha, tree, computerUse: subtree } = previous.metadata;
  const pinned = { sha, tree, computerUseTree: subtree.tree };
  const baseline = previous.entries ? 'verified-git' : 'manifest-only';
  const selected = [];
  const next = { ...pinned, sha: candidate.sha };
  requireThat(shaPattern.test(next.sha) && (candidate.entries || next.sha === sha), 'Missing candidate metadata');
  if (candidate.entries) {
    const scope = candidate.entries.get(computerUse);
    requireThat(scope?.type === 'tree' && scope.mode === '040000' && shaPattern.test(scope.id)
      && shaPattern.test(candidate.tree), 'Missing Computer Use tree');
    next.tree = candidate.tree;
    next.computerUseTree = scope.id;
    for (const [name, path] of sources) {
      const entry = candidate.entries.get(path);
      requireThat(entry?.type === 'blob' && /^100(644|755)$/.test(entry.mode) && shaPattern.test(entry.id),
        `Expected a regular Git file at ${path}`);
      // Git blob IDs signal changes. The importer still verifies the original bytes and SHA-256.
      const bytes = previous.files.get(name);
      const id = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (entry.id !== id) selected.push(path);
    }
  }
  const computerUseChanged = next.computerUseTree !== pinned.computerUseTree;
  const treeChanged = next.tree !== pinned.tree;
  requireThat(next.sha !== sha || !treeChanged, 'Commit and tree disagree');
  requireThat(treeChanged || (!computerUseChanged && !selected.length), 'Inconsistent root tree');
  requireThat(computerUseChanged || !selected.some(path => path.startsWith(computerUse + '/')),
    'Inconsistent Computer Use tree');
  let status = 'same-commit';
  if (next.sha !== sha) status = treeChanged ? 'other-changes' : 'same-tree';
  if (computerUseChanged) status = 'computer-use-changed';
  if (selected.length) status = 'selected-changed';
  const result = { status, source, baseline, pinned, candidate: next, computerUseChanged, selected };
  if (previous.entries) {
    const groups = changesBetween(previous.entries, candidate.entries);
    result.changes = Object.fromEntries(Object.entries(groups).map(([group, paths]) => [group, paths.length]));
  }
  console.log(JSON.stringify(result));
}

function report(head, previous, candidate) {
  console.log(`HEAD ${head}`);
  for (const [label, state] of [['Current', previous], ['Candidate', candidate]]) {
    if (!state) continue;
    const m = state.metadata;
    const driver = JSON.parse(state.files.get('cua-driver.json'));
    console.log(`${label} ${m.sha} tree ${m.tree} DSH ${m.version}`);
    console.log(`  ${computerUse} tree ${m.computerUse.tree}`);
    for (const [name, module] of Object.entries(m.packages)) {
      console.log(`  ${name} ${module.version} tree ${module.tree}`);
    }
    console.log(`  Cua Driver ${driver.tag} ${driver.commit}`);
  }
  const selected = [...sources.keys()].filter(name => !previous?.files.get(name)?.equals(candidate.files.get(name)));
  console.log(`Selected files changed (${selected.length}) ${selected.join(', ')}`);
  if (!previous) return;
  if (!previous.entries) {
    console.log('Pinned commit unavailable locally. Only the selected files were compared.');
    return;
  }
  const groups = changesBetween(previous.entries, candidate.entries);
  for (const [label, changes] of Object.entries(groups)) {
    console.log(`${label} (${changes.length})`);
    for (const change of changes) console.log(`  ${change}`);
  }
}

function install(previous, candidate) {
  const lock = resolve(target, '../.dsh-update');
  const stage = join(lock, 'stage');
  const backup = join(lock, 'previous');
  mkdirSync(lock, { mode: 0o700 });
  try {
    mkdirSync(stage);
    for (const [name, bytes] of candidate.files) writeFileSync(join(stage, name), bytes, { flag: 'wx' });
    verify(readSnapshot(stage), candidate);
    verify(readSnapshot(target, true), previous);
    const hadTarget = directory(target);
    if (hadTarget) renameSync(target, backup);
    try {
      if (hadTarget) verify(readSnapshot(backup, true), previous);
      renameSync(stage, target);
    } catch (error) {
      if (hadTarget) renameSync(backup, target);
      throw error;
    }
    if (hadTarget) {
      for (const name of previous?.files.keys() ?? []) unlinkSync(join(backup, name));
      rmdirSync(backup);
    }
  } finally {
    // Retain the old directory if recovery fails. Only remove files created by this run.
    if (directory(stage)) {
      for (const name of candidate.files.keys()) {
        const path = join(stage, name);
        if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
      }
      rmdirSync(stage);
    }
    if (!directory(backup)) rmdirSync(lock);
  }
}

async function main() {
  const { values, tokens } = parseArgs({
    options: {
      check: { type: 'boolean' }, status: { type: 'boolean' }, source: { type: 'string' },
      ref: { type: 'string' }, update: { type: 'string' },
    },
    tokens: true,
  });
  requireThat(new Set(tokens.map(t => t.name)).size === tokens.length, 'Duplicate arguments');
  const { source, ref, update, check, status } = values;
  requireThat(!status || (!check && update === undefined), '--status cannot be combined with --check or --update');
  requireThat(update === undefined || (source && ref === undefined && !check), 'Use --source <checkout> --update <full SHA>');
  requireThat(ref === undefined || (ref && source), '--ref requires --source');
  requireThat(update === undefined || shaPattern.test(update), '--update requires a full 40-character SHA');
  requireThat(source === undefined || source, '--source requires a local checkout');
  for (const parent of ['../..', '..']) requireThat(directory(resolve(target, parent)), 'Missing native directory');
  const previous = readSnapshot(target, Boolean(source && !check && !status));
  if (status || !source) requireThat(previous, 'Missing native/macos/dsh snapshot');
  if (!source) {
    if (status) {
      const tip = await officialTip(previous.metadata.sha, sources.values());
      return statusReport(previous, tip, 'github');
    }
    console.log(`Verified ${previous.metadata.sha} (${sources.size} files)`);
    return;
  }
  const checkout = realpathSync(source);
  // Git prints Windows paths with forward slashes. An empty prefix also works for linked worktrees.
  const location = git(checkout, 'rev-parse', '--is-inside-work-tree', '--show-prefix').toString().trimEnd();
  requireThat(location === 'true', 'Expected a local checkout root');
  const head = resolveCommit(checkout, 'HEAD');
  const sha = resolveCommit(checkout, update ?? ref ?? head);
  requireThat(!update || update === sha, '--update must name the commit itself');
  const candidate = status ? inventory(checkout, sha) : snapshot(checkout, sha);
  if (previous && hasObject(checkout, previous.metadata.sha)) {
    const paths = [...previous.files.keys()].filter(name => name !== 'upstream.json');
    const pinned = snapshot(checkout, resolveCommit(checkout, previous.metadata.sha), paths);
    verify(previous, pinned);
    previous.entries = pinned.entries;
  } else if (previous && update) {
    throw new Error(`Pinned commit ${previous.metadata.sha} is missing from the local checkout`);
  }
  if (status) return statusReport(previous, candidate, 'local');
  report(head, previous, candidate);
  if (check) verify(previous, candidate);
  if (update && !previous?.files.get('upstream.json').equals(candidate.files.get('upstream.json'))) {
    install(previous, candidate);
    console.log(`Installed ${sha}`);
  }
}

try {
  await main();
} catch (error) {
  if (process.argv.includes('--status')) console.log(JSON.stringify({ status: 'unknown', reason: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
