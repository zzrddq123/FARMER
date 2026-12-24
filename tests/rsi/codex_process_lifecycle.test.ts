import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runCodexJson } from "../../src/codex_runtime.js";

const linux = { skip: process.platform !== "linux" };
const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

async function waitFor(check: () => boolean, timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for process state");
    await delay(20);
  }
}

function running(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch { return false; }
}

// The local CLI stands in for a launcher whose child inherits its pipes.
async function fixture(t: TestContext, mode: "success" | "hang") {
  const root = await mkdtemp(join(tmpdir(), "farmer-cli-test-"));
  const cli = join(root, "codex");
  const pids = join(root, "pids");
  await writeFile(cli, `#!${process.execPath}
const fs = require("node:fs");
if (!fs.readFileSync(0, "utf8").endsWith("\\ntest")) process.exit(2);
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid]));
if ("${mode}" === "success") {
  fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify({ok:true}));
  fs.writeSync(1, JSON.stringify({type:"turn.completed", usage:{input_tokens:2,output_tokens:3}}) + "\\n");
  process.exit(0);
}
`, { mode: 0o700 });
  const prior = { ...process.env };
  process.env.FARMER_CODEX_LAUNCHER = cli;
  process.env.FARMER_CODEX_HARD_TIMEOUT_MS = "4000";
  process.env.PI_AUTONOMOUS_RSI_STAGE = "diagnose";
  const launched = (): number[] => JSON.parse(readFileSync(pids, "utf8"));
  t.after(async () => {
    for (const key of ["FARMER_CODEX_LAUNCHER", "FARMER_CODEX_HARD_TIMEOUT_MS", "PI_AUTONOMOUS_RSI_STAGE"]) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    if (existsSync(pids)) for (const pid of launched()) if (running(pid)) process.kill(pid, "SIGKILL");
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    started: () => waitFor(() => existsSync(pids), 15000),
    stopped: () => waitFor(() => launched().every(pid => !running(pid))),
  };
}

test("a successful stage launcher can exit before its child closes the pipes", linux, async t => {
  const cli = await fixture(t, "success");
  const result = await runCodexJson("test", schema);
  assert.deepEqual(result.value, { ok: true });
  assert.equal(result.usage.totalTokens, 5);
  await cli.stopped();
});

test("abort stops only the active CLI group and its descendants", linux, async t => {
  const cli = await fixture(t, "hang");
  const controller = new AbortController();
  const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"]);
  t.after(() => { sibling.kill(); });
  const result = assert.rejects(runCodexJson("test", schema, controller.signal), /Codex request aborted/);
  await cli.started();
  controller.abort();
  await result;
  await cli.stopped();
  assert.ok(running(sibling.pid!));
});

test("a hard timeout reaps a direct CLI and its child", linux, async t => {
  const cli = await fixture(t, "hang");
  delete process.env.PI_AUTONOMOUS_RSI_STAGE;
  process.env.FARMER_CODEX_HARD_TIMEOUT_MS = "1000";
  await assert.rejects(runCodexJson("test", schema), /Codex hard timeout exceeded/);
  await cli.stopped();
});

test("the stage watchdog can terminate a worker and its active CLI group", linux, async t => {
  const cli = await fixture(t, "hang");
  const runtime = new URL("../../src/codex_runtime.ts", import.meta.url);
  const worker = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import {runCodexJson} from "${runtime}"; await runCodexJson("test", { type: "object" });`],
    { detached: true, stdio: "ignore", env: { ...process.env, TMPDIR: cli.root } });
  t.after(() => { worker.kill("SIGKILL"); });
  await cli.started();
  process.kill(-worker.pid!, "SIGKILL");
  await cli.stopped();
});
