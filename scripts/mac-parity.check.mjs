#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeProtocolVersion } from './helper-protocol.mjs';

if (process.platform !== 'darwin') throw new Error('The parity baseline requires macOS.');
if (!process.argv[2]) throw new Error('Pass an output directory for the macOS baseline evidence.');

const root = fileURLToPath(new URL('..', import.meta.url));
const evidence = path.resolve(process.argv[2]);
mkdirSync(evidence, { recursive: true });
const directory = mkdtempSync(path.join(tmpdir(), 'cu-parity-mac-'));
const socket = path.join(directory, 'bridge.sock');
const helper = path.join(directory, 'tangu-computer-use.app');
const protocolVersion = runtimeProtocolVersion();
const cases = {
  'window-capture-and-input': 'not-run',
  'different-space': 'not-run',
};
const report = { macOS: null, cpu: process.arch, prerequisites: {}, cases };

function request(cmd, extra = {}) {
  return new Promise((resolve, reject) => {
    const stream = connect(socket);
    stream.setEncoding('utf8');
    stream.setTimeout(12_000, () => stream.destroy(new Error(`Timed out calling ${cmd}`)));
    stream.on('error', reject);
    stream.on('end', () => reject(new Error(`No reply from ${cmd}`)));
    let buffer = '';
    stream.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (!response.ok) throw new Error(response.error?.message ?? `Failed calling ${cmd}`);
        resolve(response.result);
      } catch (error) {
        reject(error);
      } finally {
        stream.destroy();
      }
    });
    stream.on('connect', () => stream.write(`${JSON.stringify({
      id: `mac-parity-${cmd}`, cmd, protocolVersion, ...extra,
    })}\n`));
  });
}

async function passiveStatus() {
  const deadline = Date.now() + 12_000;
  for (;;) {
    try {
      return await request('permissionStatus');
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || Date.now() >= deadline) throw error;
      await delay(200);
    }
  }
}

function run(name, script, args = []) {
  const result = spawnSync(process.execPath, [`scripts/${script}`, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PI_COMPUTER_USE_HELPER_APP_PATH: helper,
      PI_CU_SOCKET_PATH: socket,
    },
  });
  const log = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
  writeFileSync(path.join(evidence, `${name}.log`), log);
  if (log) console.log(log);
  if (result.status === 0) return 'passed';
  if (name === 'different-space' && log.includes('Fixture must actually occupy a different Space.')) {
    return 'blocked: requires two existing ordinary Spaces on the main display';
  }
  return 'failed';
}

function block(reason) {
  for (const name of Object.keys(cases)) cases[name] = `blocked: ${reason}`;
}

let launchedHelper = false;
try {
  report.macOS = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
  const consoleUid = Number(execFileSync('stat', ['-f', '%u', '/dev/console'], { encoding: 'utf8' }));
  report.prerequisites.interactiveConsole = consoleUid > 0 && consoleUid === process.getuid();
  if (!report.prerequisites.interactiveConsole) {
    block('runner has no logged-in console session for this account');
  } else {
    const archive = path.join(root, 'prebuilt', 'macos', process.arch, 'tangu-computer-use.app.zip');
    execFileSync('ditto', ['-x', '-k', archive, directory], { stdio: 'inherit' });
    execFileSync('open', ['-n', '-g', helper, '--args', 'serve', '--socket', socket]);
    launchedHelper = true;
    const status = await passiveStatus();
    report.prerequisites.accessibility = status.accessibility;
    report.prerequisites.screenRecordingPreflight = status.screenRecordingPreflight;
    if (status.accessibility !== true || status.screenRecordingPreflight !== true) {
      block('the bundled helper lacks existing Accessibility or Screen Recording permission');
    } else {
      const live = await request('checkPermissions', { fresh: true });
      report.prerequisites.screenRecordingCapturable = live.screenRecordingCapturable;
      if (live.accessibility !== true || live.screenRecordingCapturable !== true) {
        block('the helper failed the live display and permission probe');
      } else {
        cases['window-capture-and-input'] = run('window-capture-and-input', 'vision-only.check.mjs');
        cases['different-space'] = run('different-space', 'mac-spaces.check.mjs', ['--recover']);
      }
    }
  }
} catch (error) {
  report.error = String(error);
} finally {
  if (launchedHelper) await request('shutdown').catch(() => {});
  rmSync(directory, { recursive: true, force: true });
  writeFileSync(path.join(evidence, 'baseline.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      '## macOS real-window baseline',
      '',
      ...Object.entries(cases).map(([scenario, outcome]) => `- ${scenario} — ${outcome}`),
      ...(report.error ? ['', `Setup error — ${report.error}`] : []),
      '',
    ].join('\n'));
  }
}

if (report.error || Object.values(cases).includes('failed')) process.exitCode = 1;
else if (Object.values(cases).some(outcome => outcome !== 'passed')) process.exitCode = 2;
