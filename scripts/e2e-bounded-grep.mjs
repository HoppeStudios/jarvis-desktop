import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

const scratch = await mkdtemp(join(tmpdir(), "pi-grep-"));
const workspace = join(scratch, "workspace");
const host = new Host(resolveHostBinary(), join(scratch, "data"), { quiet: true });
try {
  await mkdir(workspace);
  const source = "allowed_score_dates = []\n";
  await writeFile(join(workspace, "config.py"), source);
  await writeFile(join(workspace, "ticks.csv"), "123456789012345\n".repeat(4 * 1024 * 1024));
  await host.start();
  const session = await createSession(host, workspace, "Bounded content search");
  await configureSession(host, session, "agent", "auto");
  const turnId = await beginTurn(host, session.id);
  for (const [i, pattern] of ["allowed_score_dates", "nothing_here", "allowed_score_dates"].entries()) {
    const start = performance.now();
    const res = await host.call("tools.execute", {
      sessionId: session.id, turnId, toolCallId: "grep-" + i, toolName: "Grep",
      args: { path: ".", pattern, outputMode: "filesWithMatches", headLimit: 10 },
      mode: "agent", timeoutMs: 10000,
    });
    const v = res.content;
    console.log(JSON.stringify({ms: Math.round(performance.now()-start), result:v}));
    assert(res.ok);
    assert.deepEqual(v.files, i === 1 ? [] : ["config.py"]);
    if (!process.env.PI_BENCH_BASELINE) {
      assert.equal(v.bytesRead, Buffer.byteLength(source));
      assert.equal(v.truncated, true);
      assert.match(v.notice, /Contents not searched.*ticks\.csv/);
    }
  }
  await endTurn(host, turnId, "completed");
} finally {
  await host.stop();
  await rm(scratch, {recursive:true, force:true});
}
