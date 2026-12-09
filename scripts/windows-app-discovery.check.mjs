import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = mkdtempSync(path.join(tmpdir(), 'cu-windows-discovery-'));
try {
  const outfile = path.join(dir, 'test.mjs');
  await build({
    stdin: { contents: "export { runWindowsEnsureApp } from './src/tools.ts'; export { windowsAppCatalog, windowsInstalledMatches } from './src/windowsApp.ts';", resolveDir: process.cwd() },
    outfile, platform: 'node', bundle: true, format: 'esm',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    alias: { '@earendil-works/pi-coding-agent': path.resolve('src/pi-compat.ts') },
  });
  const { runWindowsEnsureApp, windowsAppCatalog, windowsInstalledMatches } = await import(pathToFileURL(outfile).href);
  const entry = { id: 'Example.Start.App', name: '网易云音乐', target: 'C:\\Fixture\\cloudmusic.exe', packageRoot: '' };
  const win = { pid: 19, windowId: 27, windowRef: '@r4', nativeWindowRef: '@w8' };
  const expectNoActivation = async () => assert.fail('discovery must not activate or launch a running app');
  const item = { pid: 19, appName: 'cloudmusic.exe', isFrontmost: false };
  const find = async (_id, query) => {
    assert.deepEqual(query, { pid: 19 });
    return { details: { windows: [win] }, content: [{ type: 'text', text: 'Found @r4' }] };
  };
  const context = { cwd: dir, foregroundAllowed: false };
  const observed = [];
  const base = {
    listApps: async () => [item],
    find,
    focus: expectNoActivation,
    getFrontmost: expectNoActivation,
    observe: async (_id, request) => {
      observed.push(request);
      return { details: { target: { pid: 19, windowId: 27 } }, content: [{ type: 'text', text: 'State s1' }] };
    },
    catalog: { installed: expectNoActivation, paths: expectNoActivation, launch: expectNoActivation },
  };
  for (const [app, mode] of [['网易云音乐', 'visual'], ['cloudmusic', 'pixels'], ['网易云音乐', 'roots']]) {
    const result = await runWindowsEnsureApp({ app, mode }, {}, context, base);
    assert.match(result, /without requesting activation/);
    assert.match(result, /Found @r4/);
    assert.equal(result.includes('State s1'), mode !== 'roots');
  }
  assert.deepEqual(observed, [{ root: '@r4', mode: 'visual' }, { root: '@r4', mode: 'pixels' }]);
  const cold = {
    ...base,
    listApps: async () => [],
    catalog: { installed: async () => [entry], paths: async () => new Map(), launch: expectNoActivation },
  };
  assert.match(await runWindowsEnsureApp({ app: 'cloudmusic' }, {}, context, cold), /may take focus/);
  assert.match(await runWindowsEnsureApp({ app: 'cloudmusic', launch: false }, {}, { ...context, foregroundAllowed: true }, cold), /No launch was requested/);
  assert.match(await runWindowsEnsureApp({ app: 'C:\\Temp\\unknown.exe' }, {}, { ...context, foregroundAllowed: true }, cold), /not found/);
  assert.match(await runWindowsEnsureApp({ app: 'cloudmusic; calc' }, {}, { ...context, foregroundAllowed: true }, cold), /not found/);
  assert.match(await runWindowsEnsureApp({ bundleId: entry.id }, {}, context, {
    ...cold, catalog: { ...cold.catalog, paths: async () => new Map([[19, entry.target]]) },
  }), /running but has no observable window/);
  const sharedPackage = { id: 'Fixture!One', name: 'One', target: '', packageRoot: 'C:\\Package' };
  assert.match(await runWindowsEnsureApp({ bundleId: sharedPackage.id }, {}, { ...context, foregroundAllowed: true }, {
    ...cold, catalog: { ...cold.catalog, installed: async () => [sharedPackage, { ...sharedPackage, id: 'Fixture!Two', name: 'Two' }] },
  }), /shares its installed package/);
  let launchCount = 0;
  assert.match(await runWindowsEnsureApp({ bundleId: entry.id, mode: 'pixels' }, {}, { ...context, foregroundAllowed: true }, {
    ...cold,
    listApps: async () => launchCount ? [item] : [],
    catalog: {
      ...cold.catalog,
      paths: async () => launchCount ? new Map([[19, entry.target], [21, 'C:\\Other\\cloudmusic.exe']]) : new Map(),
      launch: async selected => { assert.equal(selected, entry); launchCount++; },
    },
  }), /Launched 网易云音乐 with foreground access permitted/);
  assert.equal(launchCount, 1);
  const wrongImage = { ...base, observe: async () => ({ details: { target: { pid: 19, windowId: 99 } }, content: [] }) };
  await assert.rejects(runWindowsEnsureApp({ app: 'cloudmusic' }, {}, context, wrongImage), /window changed during capture/i);
  const manyWindows = { ...base, find: async () => ({ details: { windows: [win, { ...win, windowRef: '@r5', windowId: 28 }] }, content: [{ type: 'text', text: 'Found @r4 and @r5' }] }), observe: expectNoActivation };
  assert.match(await runWindowsEnsureApp({ app: 'cloudmusic' }, {}, context, manyWindows), /Found @r4 and @r5/);
  await assert.rejects(runWindowsEnsureApp({ app: 'cloudmusic', foregroundRoot: '@r4' }, { runId: 'fixture' }, context, base), /Foreground access is unavailable/);
  assert.match(await runWindowsEnsureApp({ app: 'cloudmusic', foregroundRoot: '@r4', mode: 'roots' }, { runId: 'fixture' }, {
    ...context, foregroundAllowed: true,
  }, {
    ...base,
    focus: async target => { assert.deepEqual(target, { pid: 19, windowId: 27, rootRef: '@w8' }); return { focused: true }; },
    getFrontmost: async () => ({ pid: 19, windowId: 27 }),
  }), /Brought cloudmusic @r4 forward/);
  console.log('PASS running localized aliases, three observation modes, multiple roots, exact focus, cold-launch permission, and verified PID/path');

  if (process.platform === 'win32') {
    const catalog = await windowsAppCatalog.installed();
    assert.ok(catalog.length, 'AppsFolder should return installed items on Windows');
    assert.ok(catalog.every(row => typeof row.id === 'string' && typeof row.name === 'string'));
    assert.equal((await windowsAppCatalog.paths([process.pid])).get(process.pid)?.toLowerCase(), process.execPath.toLowerCase());
    const music = catalog.some(row => windowsInstalledMatches(row, '网易云音乐', ''));
    console.log(`PASS Windows installed catalogue and current PID path (Cloud Music catalogue match: ${music})`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
