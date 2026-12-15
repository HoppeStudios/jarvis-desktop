import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const script = fileURLToPath(new URL("../../../integrations/jarvis/native/speech-adapter.ps1", import.meta.url));
const pwsh = process.env.PI_JARVIS_PWSH || "pwsh";
const skip = process.platform !== "win32" ? "Windows-only child adapter" : !process.env.PI_SCRATCH_DIR ? "PI_SCRATCH_DIR is required" : false;
const settings = {
  minimumConfidence: 0.7, pollIntervalSeconds: 2, notificationRate: 0,
  notificationVolume: 85, announcementMaxChars: 900, announcementTimeoutSeconds: 90,
  endSilenceMilliseconds: 350, ambiguousSilenceMilliseconds: 600,
  activationBehavior: "toggle", wakePhrases: ["Hey Jarvis"], recognizerCulture: "en-GB", commandOverrides: {},
};
const mutexName = () => `Local\\JarvisWakeWord.Fixture-${randomUUID().replaceAll("-", "")}`;
const options = { skip, timeout: 30000 };
function deadline(promise, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 12000);
  })]).finally(() => clearTimeout(timer));
}
function connect(t, child) {
  const events = [], waiting = [];
  let stderr = "", closed = false;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  // A fatal command may close the pipe before a test's pending write completes.
  child.stdin.on("error", error => { if (error.code !== "EPIPE" && error.code !== "EOF") throw error; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    assert.ok(Buffer.byteLength(line) <= 4096, "bounded stdout frame");
    const value = JSON.parse(line);
    events.push(value);
    waiting.shift()?.resolve(value);
  });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      closed = true;
      for (const waiter of waiting.splice(0)) waiter.reject(new Error(`Child exited: ${code}; stderr=${stderr}`));
      resolve({ code, signal });
    });
  });
  let cursor = 0;
  const h = {
    child, events, exited,
    send: value => child.stdin.write(`${JSON.stringify(value)}\n`),
    raw: value => child.stdin.write(value),
    async next() {
      if (cursor < events.length) return events[cursor++];
      assert.ok(!closed, `Child already closed: ${stderr}`);
      const value = await deadline(new Promise((resolve, reject) => waiting.push({ resolve, reject })), "child event");
      cursor++;
      return value;
    },
    async ready() {
      const ready = await h.next();
      assert.equal(ready.event, "ready");
      assert.ok(Number.isInteger(ready.pid) && ready.pid > 0);
      return ready;
    },
    async finish(code = 0) {
      child.stdin.end();
      const result = await deadline(exited, "child exit");
      assert.equal(result.code, code);
      assert.equal(stderr, "", "stderr must not expose exception/settings/transcript content");
      return result;
    },
  };
  t.after(async () => {
    if (!closed) {
      child.stdin.end();
      try { await deadline(exited, "fixture cleanup"); } catch { child.kill(); }
    }
    lines.close();
  });
  return h;
}
function launch(t, name = mutexName(), extra = []) {
  return connect(t, spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", script,
    "-Fixture", "-FixtureMutexName", name, "-ParentPid", String(process.pid), ...extra], { windowsHide: true }));
}
async function listening(h, operation = "start", value = settings) {
  h.send({ operation, settings: value });
  assert.deepEqual(await h.next(), { event: "listening", listening: true });
}

test("child starts inert, observes, starts/stops idempotently, resumes fresh settings, and exits on EOF", options, async t => {
  const h = launch(t);
  await h.ready();
  h.send({ operation: "observe" });
  assert.deepEqual(await h.next(), { event: "presence", unlocked: true, idleSeconds: 12, capturePids: [4242] });
  assert.equal(h.events.some(e => e.event === "listening"), false);
  await listening(h);
  h.send({ operation: "fixture", kind: "resources" });
  assert.deepEqual(await h.next(), { event: "fixture-resources", speechAssemblyAdded: false, speechInitializationAttempted: false, presenceLoaded: false, recognizerCreated: false });
  for (let i = 0; i < 2; i++) {
    h.send({ operation: "stop" });
    assert.deepEqual(await h.next(), { event: "listening", listening: false });
  }
  await listening(h, "resume", { ...settings, minimumConfidence: 0.9, wakePhrases: ["Hello helper"] });
  h.send({ operation: "fixture", kind: "recognition", action: "wake", confidence: 0.8 });
  h.send({ operation: "observe" });
  assert.equal((await h.next()).event, "presence", "fresh confidence suppresses the old threshold");
  await h.finish();
  assert.deepEqual(h.events.at(-1), { event: "listening", listening: false });
});

test("actual legacy action selection preserves rapid toggles, ignores negation/unknown/low confidence, and bounds unique IDs", options, async t => {
  const h = launch(t); await h.ready(); await listening(h);
  const ids = new Set();
  for (const action of ["toggle", "toggle-2", "toggle-3", "toggle-4", "wake", "new-chat", "end", "disable", "toggle"]) {
    h.send({ operation: "fixture", kind: "recognition", action, confidence: 0.7 });
    const recognized = await h.next();
    assert.equal(recognized.event, "recognized"); assert.equal(recognized.action, action);
    assert.equal(recognized.confidence, 0.7);
    assert.match(recognized.eventId, /^[a-f0-9]{32}$/); assert.ok(!ids.has(recognized.eventId)); ids.add(recognized.eventId);
    assert.deepEqual(Object.keys(recognized).sort(), ["action", "confidence", "event", "eventId"]);
  }
  for (const [action, confidence] of [["ignore", 1], ["unknown", 1], ["toggle-5", 1], ["wake", 0.69], ["wake", -1], ["wake", 1.1]]) {
    h.send({ operation: "fixture", kind: "recognition", action, confidence });
  }
  h.send({ operation: "fixture", kind: "speech" });
  assert.deepEqual(await h.next(), { event: "speech" });
  await h.finish();
});

test("unknown capture emits explicit failure, never an empty ownership observation", options, async t => {
  const h = launch(t); await h.ready();
  h.send({ operation: "fixture", kind: "presence-error" }); h.send({ operation: "observe" });
  assert.deepEqual(await h.next(), { event: "error", code: "presence-unavailable" });
  assert.equal(h.events.some(e => e.event === "presence"), false);
  await h.finish();
});

test("nonblocking mutex excludes a second child even while stopped, releases on EOF and fatal command", options, async t => {
  const name = mutexName(); const first = launch(t, name); await first.ready();
  await listening(first); first.send({ operation: "stop" }); await first.next();
  const conflict = launch(t, name);
  assert.deepEqual(await conflict.next(), { event: "error", code: "ownership-conflict" });
  await conflict.finish(1); assert.equal(conflict.events.some(e => e.event === "ready"), false);
  await first.finish();
  const second = launch(t, name); await second.ready(); await listening(second);
  second.send({ operation: "bad", secret: "NEVER_ECHO_THIS" });
  assert.deepEqual(await second.next(), { event: "error", code: "invalid-command" });
  await second.finish(1);
  assert.deepEqual(second.events.at(-1), { event: "listening", listening: false });
  const third = launch(t, name); await third.ready(); await third.finish();
});

for (const [label, input, code] of [
  ["unknown operation", '{"operation":"NEVER_ECHO_THIS"}\n', "invalid-command"],
  ["extra property", '{"operation":"stop","secret":"NEVER_ECHO_THIS"}\n', "invalid-command"],
  ["operation case", '{"operation":"STOP"}\n', "invalid-command"],
  ["property case", '{"Operation":"stop"}\n', "invalid-command"],
  ["duplicate property", '{"operation":"stop","operation":"start"}\n', "invalid-command"],
  ["case-insensitive duplicate", '{"operation":"stop","Operation":"start"}\n', "invalid-command"],
  ["array", '[]\n', "invalid-command"],
  ["malformed JSON", '{NEVER_ECHO_THIS}\n', "invalid-command"],
  ["trailing JSON", '{"operation":"stop"}{}\n', "invalid-command"],
  ["empty frame", '\n', "invalid-command"],
  ["missing settings", '{"operation":"start"}\n', "invalid-command"],
  ["excessive depth", '{"operation":"stop","data":' + '['.repeat(9) + '0' + ']'.repeat(9) + '}\n', "invalid-command"],
  ["UTF-8 byte limit", 'é'.repeat(16385), "command-too-large"],
  ["oversized unterminated frame", 'x'.repeat(32769), "command-too-large"],
  ["invalid UTF-8", Buffer.from([0xff, 10]), "invalid-command"],
  ["partial EOF", '{"operation":', "invalid-command"],
]) {
  test(`protocol fails closed without echo: ${label}`, options, async t => {
    const h = launch(t); await h.ready(); h.raw(input);
    if (label === "partial EOF") h.child.stdin.end();
    assert.deepEqual(await h.next(), { event: "error", code });
    await h.finish(1);
    assert.equal(JSON.stringify(h.events).includes("NEVER_ECHO_THIS"), false);
  });
}

test("invalid legacy settings reject before activation", options, async t => {
  for (const invalid of [
    { ...settings, minimumConfidence: "NaN" },
    { ...settings, minimumConfidence: 0.1 },
    { ...settings, wakePhrases: ["secret\nphrase"] },
    { ...settings, commandOverrides: { end: ["same"], wake: ["same"] } },
  ]) {
    const h = launch(t); await h.ready(); h.send({ operation: "start", settings: invalid });
    assert.deepEqual(await h.next(), { event: "error", code: "invalid-command" });
    await h.finish(1); assert.equal(h.events.some(e => e.event === "listening"), false);
  }
});

test("parent death exits and releases ownership even when the ancestor keeps stdin open", options, async t => {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "jarvis-adapter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const wrapper = join(directory, "parent.cjs");
  const name = mutexName();
  await writeFile(wrapper, `const {spawn}=require('node:child_process');
const child=spawn(${JSON.stringify(pwsh)},${JSON.stringify(["-NoProfile", "-NonInteractive", "-File", script, "-Fixture", "-FixtureMutexName", name, "-ParentPid"])}.concat(String(process.pid)),{stdio:'inherit',windowsHide:true});
child.on('exit',code=>process.exit(code??1));\n`);
  const h = connect(t, spawn(process.execPath, [wrapper], { windowsHide: true }));
  const ready = await h.ready(); await listening(h);
  // Wrapper close is not a child-exit barrier on Windows. Hold the actual
  // process handle before killing its parent; never rediscover/kill a reused PID.
  const watcher = join(directory, "watcher.ps1");
  await writeFile(watcher, `$p=[Diagnostics.Process]::GetProcessById(${ready.pid})
$exitCode=1
try {
 $null=$p.Handle
 [Console]::WriteLine('{"event":"bound"}')
 if($p.WaitForExit(8000)){
  [Console]::WriteLine('{"event":"gone","exited":true}')
  $exitCode=0
 }else{
  $p.Kill();$p.WaitForExit()
  [Console]::WriteLine('{"event":"gone","exited":false}')
 }
}finally{$p.Dispose()}
exit $exitCode
`);
  const witness = connect(t, spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", watcher], { windowsHide: true }));
  assert.deepEqual(await witness.next(), { event: "bound" });
  h.child.kill(); // Inherited stdin deliberately remains open in this ancestor.
  const exited = await deadline(h.exited, "parent pipe close");
  assert.ok(exited.signal || exited.code !== 0);
  assert.deepEqual(await witness.next(), { event: "gone", exited: true });
  await witness.finish();
  const replacement = launch(t, name); await replacement.ready(); await replacement.finish();
});

test("own capture fixture preserves array schema and names only the child", options, async t => {
 const h=launch(t,mutexName(),["-FixtureOwnCapture"]);const ready=await h.ready();h.send({operation:"observe"});
 assert.deepEqual(await h.next(),{event:"presence",unlocked:true,idleSeconds:12,capturePids:[ready.pid]});await h.finish();
});