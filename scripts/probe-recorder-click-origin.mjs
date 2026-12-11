import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(process.env.GITHUB_WORKFLOW, "windows-recorder-probe");
assert.equal(process.env.GITHUB_JOB, "click-origin");

const root = path.resolve(process.argv[3]);
const helper = path.resolve(process.argv[2]);
const fixture = path.join(root, "ForsionRecorderFixture.exe");
const receiptFile = path.join(root, "fixture-events.txt");
const output = { pass: false, modelPass: false, events: [] };
const title = "Forsion Recorder QA " + randomUUID();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(test, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await test();
    if (result) return result;
    await pause(200);
  }
  throw new Error(label);
}

function ps(command) {
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
  return execFileSync("powershell.exe", args, { encoding: "utf8", timeout: 30_000, windowsHide: true }).trim();
}

function compileFixture() {
  const target = fixture.replaceAll("'", "''");
  ps(`$ErrorActionPreference='Stop'
Add-Type -ReferencedAssemblies System,System.Drawing,System.Windows.Forms -OutputType WindowsApplication -OutputAssembly '${target}' -TypeDefinition @'
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
public static class ForsionRecorderFixture {
  [STAThread]
  public static void Main(string[] args) {
    Application.EnableVisualStyles();
    using(var form = new Form { Text=args[0], ClientSize=new Size(600,400), StartPosition=FormStartPosition.CenterScreen }) {
      var baseline = new Button { Text="Recorder baseline", Bounds=new Rectangle(180,85,235,64), Font=new Font("Segoe UI",16) };
      var model = new Button { Text="Model attribution", Bounds=new Rectangle(180,235,235,64), Font=new Font("Segoe UI",16) };
      baseline.Click += (s,e) => File.AppendAllText(args[1],"baseline"+Environment.NewLine);
      model.Click += (s,e) => File.AppendAllText(args[1],"model"+Environment.NewLine);
      form.Controls.Add(baseline);
      form.Controls.Add(model);
      form.Shown += (s,e) => form.Activate();
      Application.Run(form);
    }
  }
}
'@
`);
}

function connectActor(bridge) {
  const pending = new Map();
  readline.createInterface({ input: bridge.stdout }).on("line", (line) => {
    const packet = JSON.parse(line);
    pending.set(packet.id, packet);
  });
  return async (cmd, args = {}) => {
    const id = randomUUID();
    bridge.stdin.write(JSON.stringify({ protocolVersion: 4, id, cmd, args }) + "\n");
    const reply = await until(() => pending.get(id), "Bridge timed out: " + cmd);
    pending.delete(id);
    assert.ok(reply.ok, cmd + ": " + JSON.stringify(reply.error));
    return reply.result;
  };
}

async function connectRecorder(pipe) {
  const socket = await until(() => new Promise((resolve) => {
    const attempt = net.createConnection(pipe);
    attempt.once("connect", () => resolve(attempt));
    attempt.on("error", () => { attempt.destroy(); resolve(null); });
  }), "Recorder did not open a private pipe");
  let handshake;
  readline.createInterface({ input: socket }).on("line", (line) => {
    const packet = JSON.parse(line);
    if (packet.id === "qa-origin") handshake = packet;
    const event = packet.ev;
    if (event?.app?.bundleId?.toLowerCase() === "forsionrecorderfixture.exe") {
      output.events.push({ kind: event.kind, t: event.t, origin: event.origin ?? null, el: event.el });
    }
  });
  const excludes = JSON.parse(ps('ConvertTo-Json -Compress -InputObject @(Get-Process | Where-Object { $_.ProcessName -ne "ForsionRecorderFixture" } | ForEach-Object { $_.ProcessName.ToLowerInvariant() + ".exe" } | Sort-Object -Unique)'));
  socket.write(JSON.stringify({ id: "qa-origin", cmd: "recordSubscribe", policy: { excludeBundleIds: excludes, text: false, keys: false, clicks: true } }) + "\n");
  const reply = await until(() => handshake, "Recorder did not acknowledge the subscription");
  assert.equal(reply.result?.protocolVersion, 13);
  output.recorderProtocol = reply.result.protocolVersion;
  return socket;
}

function nativeForeground() {
  return Number(ps(`Add-Type -Name Foreground -Namespace Probe -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();';
[Probe.Foreground]::GetForegroundWindow().ToInt64()`));
}

async function dispatch(actor, snapshot, target, actionName, expectedLabel) {
  assert.equal(nativeForeground(), snapshot.window.windowId, "The disposable fixture lost foreground");
  const start = Date.now();
  const result = await actor("act", {
    lookId: snapshot.lookId, action: "click", policy: "foreground", target,
    params: { preserveFocus: true }, deferRootDelta: true,
  });
  assert.equal(result.performed?.delivery, "hid");
  const click = await until(() => output.events.find((event) =>
    event.t >= start && event.kind === "click" && event.origin === "agent" && event.el?.label === expectedLabel),
  "The recorder did not emit the agent-origin click for " + expectedLabel);
  assert.ok(existsSync(receiptFile));
  assert.equal(readFileSync(receiptFile, "utf8").trim().split(/\r?\n/).at(-1), actionName);
  assert.equal(output.events.filter((event) => event.t >= start && event.kind === "click").length, 1);
  return { start, target, delivery: result.performed.delivery, click };
}

function save() {
  writeFileSync(path.join(root, "report.json"), JSON.stringify(output, null, 2));
}

async function main() {
  mkdirSync(root, { recursive: false });
  let actorProcess, recordingProcess, app, recorder;
  try {
    compileFixture();
    const pipe = "\\\\.\\pipe\\forsion-recorder-origin-" + randomUUID();
    recordingProcess = spawn(helper, ["serve", "--pipe", pipe], { stdio: "ignore", windowsHide: true });
    recorder = await connectRecorder(pipe);
    actorProcess = spawn(helper, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const actor = connectActor(actorProcess);
    app = spawn(fixture, [title, receiptFile], { stdio: "ignore" });
    const window = await until(async () => {
      const result = await actor("listRoots", { pid: app.pid });
      return result.roots?.find((candidate) => candidate.title === title && candidate.pid === app.pid);
    }, "The bridge did not find the owned fixture");
    await until(() => nativeForeground() === window.windowId, "The native fixture did not acquire foreground");
    output.positiveControl = await until(() => output.events.find((event) => event.kind === "app" && event.origin === null),
      "Missing unmarked fixture activation");
    const takeLook = () => actor("look", { windowId: window.windowId, includeImage: true, readText: "never" });
    const baseline = await takeLook();
    assert.equal(baseline.window.windowId, window.windowId);
    const { width, height } = baseline.image;
    assert.ok(width >= 600 && height >= 400);
    output.baseline = await dispatch(actor, baseline, { x: Math.round(width / 2), y: Math.round(height * 0.35) }, "baseline", "Recorder baseline");
    output.pass = true;
    save();
    const look = await takeLook();
    const image = Buffer.from(look.image.jpegBase64, "base64");
    const imageSha256 = createHash("sha256").update(image).digest("hex");
    const runId = process.env.GITHUB_RUN_ID;
    writeFileSync(path.join(root, "frame.png"), image);
    writeFileSync(path.join(root, "frame.json"), JSON.stringify({ runId, imageSha256, width, height }));
    await until(() => existsSync(path.join(root, "model-action.json")), "The live model action did not arrive", 240_000);
    const action = JSON.parse(readFileSync(path.join(root, "model-action.json"), "utf8"));
    assert.equal(action.runId, runId);
    assert.equal(action.imageSha256, imageSha256);
    assert.equal(action.model, "codex/gpt-6-luna");
    assert.equal(action.action, "click");
    const { x, y } = action;
    assert.ok(Number.isInteger(x) && Number.isInteger(y) && x >= width * 0.31 && x <= width * 0.65
      && y >= height * 0.61 && y <= height * 0.74, "Live action must be inside the owned lower test button");
    const freshLook = await takeLook();
    assert.equal(freshLook.window.windowId, look.window.windowId);
    assert.equal(createHash("sha256").update(Buffer.from(freshLook.image.jpegBase64, "base64")).digest("hex"), imageSha256,
      "The actual foreground fixture pixels changed after the model was shown the frame");
    output.model = action.model;
    output.imageSha256 = imageSha256;
    output.modelClick = await dispatch(actor, freshLook, { x, y }, "model", "Model attribution");
    output.modelPass = true;
  } catch (error) {
    output.error = error.message;
    throw error;
  } finally {
    recorder?.destroy();
    actorProcess?.kill();
    recordingProcess?.kill();
    app?.kill();
    save();
  }
}

main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
