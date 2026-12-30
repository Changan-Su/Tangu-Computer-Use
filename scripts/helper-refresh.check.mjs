// Exercise the production onboarding flow with isolated installer/daemon boundaries.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const temp = mkdtempSync(path.join(os.tmpdir(), 'cu-refresh-'));
try {
  for (const scenario of ['stale', 'missing', 'current', 'install-failure', 'restart-failure',
    'external-stale', 'external-missing', 'windows-missing', 'linux-missing']) {
    const external = scenario.startsWith('external-');
    const missing = scenario.endsWith('missing');
    const platform = scenario.startsWith('windows-') ? 'win32' : scenario.startsWith('linux-') ? 'linux' : 'darwin';
    const root = path.join(temp, scenario), events = path.join(root, 'events');
    const executable = path.join(root, 'installed/Contents/MacOS/bridge');
    const stamp = path.join(root, 'installed/Contents/Resources/source.sha256');
    const bundled = path.join(root, `prebuilt/macos/${process.arch}/tangu-computer-use.app.zip`);
    const output = path.join(root, 'tangu-plugins/computer-use/dist/probe.mjs');
    for (const file of [executable, stamp, bundled, output, path.join(root, 'scripts/setup-helper.mjs')]) mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(path.join(root, 'manifest.json'), '{}');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '0.5.3' }));
    writeFileSync(bundled, 'new helper image');
    if (!missing) writeFileSync(executable, 'locally signed image');
    writeFileSync(stamp, scenario === 'current' ? createHash('sha256').update(readFileSync(bundled)).digest('hex') : 'old image');
    const sealed = ['Contents/MacOS/bridge', 'Contents/Info.plist', 'Contents/_CodeSignature/CodeResources'];
    const files = {};
    for (const file of sealed) {
      const target = path.join(root, 'installed', file);
      mkdirSync(path.dirname(target), { recursive: true });
      files[file] = createHash('sha256').update('new helper image').digest('hex');
      if (!missing) writeFileSync(target, scenario === 'current' ? 'new helper image' : 'old helper image');
    }
    writeFileSync(bundled.replace(/\.zip$/, '.json'), JSON.stringify({ version: '0.5.3', bundleId: 'com.forsion.tangu-computer-use', archiveSha256: files[sealed[0]], files }));
    writeFileSync(path.join(root, 'scripts/setup-helper.mjs'), `import {appendFileSync} from 'node:fs';
      appendFileSync(${JSON.stringify(events)}, 'install\\n');
      ${scenario === 'install-failure' ? "console.error('fixture install failure'); process.exitCode = 1;" : ''}`);
    await build({
      stdin: { resolveDir: process.cwd(), contents: `
        export * from './src/onboarding.ts';
        export { macosHelper } from './src/vendor/platform/macos/helper.ts';
      ` },
      outfile: output, bundle: true, platform: 'node', format: 'esm',
      define: {
        'process.platform': JSON.stringify(platform),
        'process.env.PI_CU_SOCKET_PATH': external || platform !== 'darwin' ? JSON.stringify(path.join(root, 'external.sock')) : 'undefined',
      },
      plugins: [{ name: 'isolated-helper', setup(b) {
        b.onResolve({ filter: /^node:child_process$/ }, args => args.namespace !== 'process-fixture' ? { path: args.path, namespace: 'process-fixture' } : undefined);
        b.onLoad({ filter: /.*/, namespace: 'process-fixture' }, () => ({ contents: `export {spawn} from 'node:child_process'; export const execFileSync = () => Buffer.alloc(0);` }));
        b.onResolve({ filter: /helperState\.ts$|helper-path\.mjs$|^node:net$/ }, args => ({ path: args.path, namespace: 'fixture' }));
        b.onLoad({ filter: /helperState\.ts$/, namespace: 'fixture' }, () => ({ contents: `
          import { existsSync } from 'node:fs';
          export const helperInstalled = () => existsSync(${JSON.stringify(executable)});
          export const helperExecutablePath = () => ${JSON.stringify(executable)};
          export const isSupportedPlatform = () => true;
        ` }));
        b.onLoad({ filter: /helper-path\.mjs$/, namespace: 'fixture' }, () => ({
          contents: `export const resolveMacosHelperAppPath = () => ${JSON.stringify(path.join(root, 'installed'))};`,
        }));
        b.onLoad({ filter: /^node:net$/, namespace: 'fixture' }, () => ({
          contents: "export default { createConnection() { throw Error('Unexpected helper connection'); } };",
        }));
      } }], logLevel: 'silent' });
    const mod = await import(pathToFileURL(output).href);
    mod.macosHelper.restart = async () => {
      if (readFileSync(events, 'utf8') !== 'install\n') throw Error('restarted before installer finished');
      writeFileSync(events, 'install\nrestart\n');
      if (scenario === 'restart-failure') throw Error('fixture restart failure');
    };
    const [note, duplicate] = await Promise.all([mod.ensureHelperCurrent(), mod.ensureHelperCurrent()]);
    const lines = existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [];
    assert.deepEqual(lines, external || scenario === 'current' ? [] : ['install', ...(['stale', 'restart-failure'].includes(scenario) ? ['restart'] : [])], scenario);
    assert.equal(duplicate, undefined, 'concurrent callers share one installation and one notification');
    assert.equal(mod.autoInstallFailed(), scenario.endsWith('failure'));
    if (scenario.endsWith('failure')) assert.match(note, /Could not install.*fixture (install|restart) failure/);
    else if (scenario === 'stale') assert.match(note, /^Updated/);
    else if (missing && !external) assert.match(note, /^Installed/);
    else assert.equal(note, undefined);
    console.log(`PASS ${scenario}`);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
