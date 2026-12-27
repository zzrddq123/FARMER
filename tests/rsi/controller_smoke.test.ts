import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { withAutonomousCanonicalHash } from "../../src/outer/autonomous/contracts.js";
import { formatCampaignOutput } from "../../src/outer/autonomous/command.js";
import {
  autonomousRsiCampaignStatus,
  initializeAutonomousRsiCampaign,
  runAutonomousRsiWorker,
  verifyAutonomousRsiCampaign,
} from "../../src/outer/autonomous/orchestrator.js";

const hash = "a".repeat(64);
const commit = "1".repeat(40);

function worker(stage: string) {
  return {
    command: "/usr/bin/true",
    args: [stage],
    workingDirectory: "project" as const,
    timeoutSeconds: 30,
    inheritEnv: [] as string[],
    networkAccess: "disabled" as const,
  };
}

test("interactive campaign summaries keep progress and the best commit while pipes retain JSON", () => {
  const state = {
    campaignId: "study", status: "running", nextIteration: 3, nextStage: "plan", eventCount: 12,
    bestMetric: { metricId: "validation_mean_fmax", value: 0.63, iteration: 2,
      candidate: { sourceCommit: commit, artifactHash: hash } },
    eventHeadHash: hash, lastError: "Worker timed out",
  };
  const verification = { campaignId: "study", status: "running", valid: true, eventCount: 12, eventHeadHash: hash };
  const start = { ok: true, initialized: false, status: state, verification };
  for (const output of [state, verification, start]) {
    assert.deepEqual(JSON.parse(formatCampaignOutput(output, false)), output);
    assert.doesNotMatch(formatCampaignOutput(output, true), /[a-f0-9]{40}/);
  }
  const summary = formatCampaignOutput(start, true);
  assert.match(summary, /Iteration 3 · plan/);
  assert.match(summary, /Best validation mean Fmax 0.630000 · iteration 2 · commit 111111111111/);
  assert.match(summary, /Worker timed out/);
  assert.match(formatCampaignOutput(verification, true), /verified · 12 events/);
});

test("a named Jev key reaches evaluation only", async t => {
  const root = await mkdtemp(join(tmpdir(), "farmer-key-"));
  const original = process.env;
  t.after(async () => {
    process.env = original;
    await rm(root, { recursive: true, force: true });
  });
  process.env = { ...original, JEV_API_KEY_ENV: "SERVICE_TOKEN", SERVICE_TOKEN: "test-key",
    AI_GATEWAY_API_KEY: "other", JEV_API_KEY: "overridden" };
  for (const stage of ["evaluate", "diagnose"] as const) {
    const check = stage === "evaluate"
      ? 'test "$JEV_API_KEY" = test-key && test -z "$AI_GATEWAY_API_KEY$SERVICE_TOKEN"'
      : 'test -z "$JEV_API_KEY$AI_GATEWAY_API_KEY$SERVICE_TOKEN"';
    const code = await runAutonomousRsiWorker({
      campaignDir: join(root, "run", "campaign"), projectRoot: root,
      iteration: 1, stage, attempt: 1, inputPath: join(root, "input"), outputPath: join(root, "output"),
      stdoutPath: join(root, stage + ".out"), stderrPath: join(root, stage + ".err"),
      worker: { ...worker(stage), command: "/bin/sh", args: ["-c", check],
        inheritEnv: stage === "evaluate" ? ["JEV_API_KEY", "AI_GATEWAY_API_KEY"] : [] },
    });
    assert.equal(code, 0);
  }
});

test("sealed workers prefer their snapshot and can resume after a launcher rename", async () => {
  const root = await mkdtemp(join(tmpdir(), "farmer-launcher-"));
  try {
    const snapshot = join(root, "workspaces", basename(root), "framework-runtime");
    const stdoutPath = join(root, "stdout");
    async function run(launcher: string) {
      const exitCode = await runAutonomousRsiWorker({
        campaignDir: join(root, "run", "campaign"), projectRoot: root,
        iteration: 1, stage: "diagnose", attempt: 1,
        inputPath: join(root, "input"), outputPath: join(root, "output"),
        stdoutPath, stderrPath: join(root, "stderr"),
        worker: { ...worker("diagnose"), command: join(root, launcher), args: ["rsi", "autonomous-rsi-production-worker"] },
      });
      assert.equal(exitCode, 0);
      return (await readFile(stdoutPath, "utf8")).trim();
    }
    await writeFile(join(root, "farmer-agent"), "#!/bin/sh\necho checkout\n", { mode: 0o755 });
    assert.equal(await run("farmer-agent"), "checkout");
    assert.equal(await run("pi-agent"), "checkout");
    await mkdir(snapshot, { recursive: true });
    for (const launcher of ["pi-agent", "farmer-agent"]) {
      await writeFile(join(snapshot, launcher), "#!/bin/sh\necho snapshot\n", { mode: 0o755 });
      assert.equal(await run(launcher), "snapshot");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fresh FARMER RSI campaign seals a generation-0 candidate and verifies", async () => {
  const root = await mkdtemp(join(tmpdir(), "farmer-latest-rsi-"));
  try {
    const spec = withAutonomousCanonicalHash({
      schemaVersion: "pi-autonomous-rsi-spec.v1" as const,
      campaignId: "smoke",
      mode: "development_only" as const,
      objective: { metricId: "overall_fmax", direction: "maximize" as const, minimumImprovement: 0.001, plateauPatience: 2 },
      budget: { maxIterations: 2, maxStageAttempts: 2 },
      initialCandidate: { candidateId: "farmer-baseline", artifactHash: hash, sourceCommit: commit },
      evaluatorContractHash: hash,
      historicalSeeds: [],
      workers: {
        evaluate: worker("evaluate"), diagnose: worker("diagnose"), research: worker("research"),
        plan: worker("plan"), develop: worker("develop"), verify: worker("verify"),
      },
      formalGovernance: {
        mode: "handoff_only" as const,
        terminalStopEventSequence: null,
        terminalStopEventHash: null,
        resumeContract: "explicit_append_only_new_epoch_required" as const,
      },
    });
    await initializeAutonomousRsiCampaign({ campaignDir: root, spec });
    const status = await autonomousRsiCampaignStatus(root);
    assert.equal(status.status, "initialized");
    assert.equal(status.candidateGraph.rootCandidateId, "farmer-baseline");
    assert.equal((await verifyAutonomousRsiCampaign(root)).valid, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
