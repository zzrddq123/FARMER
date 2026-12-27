import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { hashCanonical } from "../../src/hash.js";
import { withAutonomousCanonicalHash, type AutonomousRsiSpec } from "../../src/outer/autonomous/contracts.js";
import { assertContextEvaluationCounts, prepareContextBaselineImport } from "../../src/outer/autonomous/context_baseline.js";
import { initializeAutonomousRsiCampaign, seedAutonomousRsiCampaignBaseline } from "../../src/outer/autonomous/orchestrator.js";

const DATA_HASH = "a".repeat(64);
const SOURCE_COMMIT = "b".repeat(40);
const EFFECTIVE_COMMIT = "c".repeat(40);

async function json(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function worker(stage: string) {
  return {
    command: `/bin/${stage}`,
    args: [],
    workingDirectory: "project" as const,
    timeoutSeconds: 30,
    inheritEnv: ["HOME"],
    networkAccess: "disabled" as const,
  };
}

async function baselineFixture(t: TestContext, trainingCount: number, validationCount: number, numbered = false) {
  const root = await mkdtemp(join(tmpdir(), "context-baseline-seed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository");
  const sourceCampaign = join(root, "source-campaign");
  const runtime = join(root, "source-runtime");
  const data = join(root, "data");
  const campaign = join(root, "new-campaign");
  await mkdir(repositoryRoot, { recursive: true });
  const trainingRows = Array.from({ length: trainingCount }, (_, index) => ({ proteinId: `train-${String(index).padStart(3, "0")}` }));
  const validationRows = Array.from({ length: validationCount }, (_, index) => ({ proteinId: `val-${String(index).padStart(3, "0")}` }));
  const trainingProteins = join(data, "training.json");
  const validationProteins = join(data, "validation.json");
  await json(trainingProteins, trainingRows);
  await json(validationProteins, validationRows);

  const diagnosticRows = trainingRows.map(({ proteinId }) => ({ sampleId: proteinId, status: "partial" }));
  const diagnosticBody = {
    schemaVersion: "pi-farmer-training-diagnostic.v1",
    split: "training",
    candidateCommit: SOURCE_COMMIT,
    dataSplitManifestHash: DATA_HASH,
    trainingGoldInventoryHash: "d".repeat(64),
    targetCount: trainingRows.length,
    predictionSha256: { all: "e".repeat(64) },
    statusCounts: {},
    rows: diagnosticRows,
  };
  const diagnostic = withAutonomousCanonicalHash(diagnosticBody);
  const diagnosticPath = join(sourceCampaign, "iterations", "0001", "evaluate", "attempts", "001", "training-diagnostic.json");
  await json(diagnosticPath, diagnostic);

  const runtimeBody = {
    schemaVersion: "pi-farmer-parallel-evaluator-runtime.v1",
    candidateCommit: SOURCE_COMMIT,
    dataSplitManifestHash: DATA_HASH,
    workerCount: 2,
    checkpointPolicy: "per_target_prediction_and_hash_bound_runtime",
  };
  await json(join(runtime, "runtime-binding.json"), withAutonomousCanonicalHash(runtimeBody));
  const splits = [
    [numbered ? `train_${trainingRows.length}` : "training", trainingRows, 100],
    [numbered ? `val_${validationRows.length}` : "validation", validationRows, 200],
  ] as const;
  for (const [split, rows, baseTokens] of splits) {
    for (const [index, row] of rows.entries()) {
      const requestHashes = { molecular_function_full: "f".repeat(64), cellular_component_full: "a".repeat(64) };
      await json(join(runtime, "prediction-runtime", split, "runs", row.proteinId, "run_manifest.json"), {
        schemaVersion: "farmer-jev-go-level-run.v1",
        status: "complete",
        requestHashes,
        audits: {
          molecular_function_full: { requestHash: requestHashes.molecular_function_full, inputTokens: baseTokens - 10 },
          cellular_component_full: { requestHash: requestHashes.cellular_component_full, inputTokens: 10 + index },
        },
      });
    }
  }
  const sourceEvaluateBody = {
    schemaVersion: "pi-autonomous-rsi-stage-output.v1",
    campaignId: "fixture-source",
    iteration: 1,
    stage: "evaluate",
    status: "completed",
    summary: "Synthetic baseline",
    payload: {
      candidate: { candidateId: "test-candidate", artifactHash: "1".repeat(64), sourceCommit: SOURCE_COMMIT },
      metric: { metricId: "validation_macro_fmax", value: 0.7 },
      decision: "continue",
      feedback: {
        metricOnly: { training_macro_fmax: 0.6, validation_macro_fmax: 0.7 },
      },
      trainingDiagnosticRef: {
        schemaVersion: "pi-farmer-training-diagnostic.v1",
        relativePath: "iterations/0001/evaluate/attempts/001/training-diagnostic.json",
        canonicalHash: diagnostic.canonicalHash,
        candidateCommit: SOURCE_COMMIT,
        dataSplitManifestHash: DATA_HASH,
        targetCount: trainingRows.length,
        rowCount: diagnosticRows.length,
      },
    },
  };
  const sourceEvaluate = withAutonomousCanonicalHash(sourceEvaluateBody);
  const evaluatePath = join(sourceCampaign, "iterations", "0001", "evaluate", "result.json");
  await json(evaluatePath, sourceEvaluate);

  const initialCandidate = {
    candidateId: "test-candidate",
    artifactHash: hashCanonical({ baseline: "test", commit: EFFECTIVE_COMMIT }),
    sourceCommit: EFFECTIVE_COMMIT,
  };
  const input = {
    binding: { evaluateResult: evaluatePath, campaignRoot: sourceCampaign, runtimeRoot: runtime },
    campaignId: "context-compression-test",
    repositoryRoot,
    effectiveCandidate: initialCandidate,
    dataSplitManifestHash: DATA_HASH,
    trainingProteinsFile: trainingProteins,
    validationProteinsFile: validationProteins,
  };
  return { campaign, input, diagnosticPath, diagnosticBody, trainingRows, sourceEvaluateBody };
}

for (const [trainingCount, validationCount, numbered] of [[3, 2, false], [1, 4, false], [2, 3, true]] as const) {
  const layout = numbered ? "numbered" : "named";
  test(`imports ${trainingCount} training and ${validationCount} validation targets from ${layout} directories`, async (t) => {
    const { input } = await baselineFixture(t, trainingCount, validationCount, numbered);
    const prepared = await prepareContextBaselineImport(input);
    for (const record of [prepared.seed, prepared.importArtifact]) {
      assert.equal(record.trainingTargetCount, trainingCount);
      assert.equal(record.validationTargetCount, validationCount);
      assert.equal(record.trainingMeanInputTokens, 100 + (trainingCount - 1) / 2);
      assert.equal(record.validationMeanInputTokens, 200 + (validationCount - 1) / 2);
    }
    assert.equal(prepared.trainingDiagnosticDocument.targetCount, trainingCount);
    assert.equal(prepared.seed.trainingMacroFmax, 0.6);
    assert.equal(prepared.seed.validationMacroFmax, 0.7);
    const compression = prepared.output.payload.contextCompression as Record<string, unknown>;
    assert.equal(compression.candidateFmax, 0.7);
    assert.equal(compression.candidateTrainingFmax, 0.6);
    assert.equal(compression.targetCount, trainingCount);
    assert.equal(compression.validationTargetCount, validationCount);
    assert.equal(compression.sourceValidationTargetCount, validationCount);
    const { metricOnly } = prepared.output.payload.feedback as { metricOnly: Record<string, unknown> };
    assert.equal(metricOnly.submittedTrainTargets, trainingCount);
    assert.equal(metricOnly.submittedValidationTargets, validationCount);
  });
}

test("counts no-candidate proteins as zero and rejects incomplete Jev usage", async (t) => {
  const { input, trainingRows } = await baselineFixture(t, 2, 1);
  const path = join(input.binding.runtimeRoot, "prediction-runtime", "training", "runs", trainingRows[0]!.proteinId, "run_manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const audit = manifest.audits.molecular_function_full;
  await json(path, { ...manifest, status: "no_candidates", requestHashes: {}, audits: {} });
  assert.equal((await prepareContextBaselineImport(input)).seed.trainingMeanInputTokens, 101 / 2);
  await json(path, { ...manifest, audits: {} });
  await assert.rejects(prepareContextBaselineImport(input), /inconsistent Jev request records/);
  audit.inputTokens = null;
  await json(path, manifest);
  await assert.rejects(prepareContextBaselineImport(input), /inputTokens/);
  audit.inputTokens = 1;
  audit.requestHash = "e".repeat(64);
  await json(path, manifest);
  await assert.rejects(prepareContextBaselineImport(input), /mismatched Jev request/);
});

test("starts at Diagnose without rerunning prediction after importing a baseline", async (t) => {
  const { campaign, input } = await baselineFixture(t, 3, 2);
  const prepared = await prepareContextBaselineImport(input);
  const spec = withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-spec.v1" as const,
    campaignId: "context-compression-test",
    mode: "development_only" as const,
    objective: { metricId: "context_compression_mean_input_tokens", direction: "minimize" as const, minimumImprovement: 0.000001, plateauPatience: 999 },
    budget: { maxIterations: 2, maxStageAttempts: 2 },
    initialCandidate: input.effectiveCandidate,
    evaluatorContractHash: "2".repeat(64),
    dataSplitManifestHash: DATA_HASH,
    baselineSeed: prepared.seed,
    workers: { evaluate: worker("evaluate"), diagnose: worker("diagnose"), research: worker("research"), plan: worker("plan"), develop: worker("develop"), verify: worker("verify") },
    formalGovernance: { mode: "handoff_only" as const, terminalStopEventSequence: null, terminalStopEventHash: null, resumeContract: "explicit_append_only_new_epoch_required" as const },
  }) as AutonomousRsiSpec;
  await initializeAutonomousRsiCampaign({ campaignDir: campaign, spec });
  const state = await seedAutonomousRsiCampaignBaseline({
    campaignDir: campaign,
    output: prepared.output,
    seed: prepared.seed,
    trainingDiagnosticDocument: prepared.trainingDiagnosticDocument,
    importArtifact: prepared.importArtifact,
  });
  assert.equal(state.nextStage, "diagnose");
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0]?.stage, "evaluate");
  assert.equal(state.bestMetric?.value, prepared.seed.trainingMeanInputTokens);
  const stored = JSON.parse(await readFile(join(campaign, "iterations", "0001", "evaluate", "result.json"), "utf8")) as Record<string, unknown>;
  assert.equal(stored.summary, prepared.output.summary);
  assert.match(prepared.output.summary, /not rerun/);
});

test("candidate evaluation uses the verified split counts and the same baseline", () => {
  const counts = { training: 2, validation: 5 };
  const seed = { trainingTargetCount: 2, validationTargetCount: 5 };
  const result = { targetCount: 2, validationTargetCount: 5 };
  assertContextEvaluationCounts(counts, seed, result);
  assertContextEvaluationCounts(counts, seed, { targetCount: 2 });
  assert.throws(() => assertContextEvaluationCounts(undefined, seed, result), /baseline counts/);
  assert.throws(() => assertContextEvaluationCounts(counts, { ...seed, validationTargetCount: 3 }, result), /baseline counts/);
  assert.throws(() => assertContextEvaluationCounts(counts, seed, { ...result, targetCount: 5 }), /training split/);
  assert.throws(() => assertContextEvaluationCounts(counts, seed, { ...result, validationTargetCount: 2 }), /validation split/);
});

test("rejects an empty split", async (t) => {
  const { input } = await baselineFixture(t, 2, 1);
  await json(input.validationProteinsFile, []);
  await assert.rejects(prepareContextBaselineImport(input), /non-empty/i);
});

test("rejects a training split with fewer targets than the diagnostic", async (t) => {
  const { input, trainingRows } = await baselineFixture(t, 3, 2);
  await json(input.trainingProteinsFile, trainingRows.slice(1));
  await assert.rejects(prepareContextBaselineImport(input), /target count/i);
});

test("rejects an evaluation referencing the wrong training target count", async (t) => {
  const { input, sourceEvaluateBody } = await baselineFixture(t, 3, 2);
  sourceEvaluateBody.payload.trainingDiagnosticRef.targetCount -= 1;
  await json(input.binding.evaluateResult, withAutonomousCanonicalHash(sourceEvaluateBody));
  await assert.rejects(prepareContextBaselineImport(input), /target count/i);
});

for (const field of ["metricOnly", "aggregateMetrics"] as const) {
  test(`rejects a conflicting validation target count in ${field}`, async (t) => {
    const { input, sourceEvaluateBody } = await baselineFixture(t, 2, 3);
    const { feedback } = sourceEvaluateBody.payload;
    Object.assign(feedback, { [field]: { ...feedback.metricOnly, submittedValidationTargets: 2 } });
    await json(input.binding.evaluateResult, withAutonomousCanonicalHash(sourceEvaluateBody));
    await assert.rejects(prepareContextBaselineImport(input), /feedback target counts/i);
  });
}

test("rejects a changed diagnostic even if its own hash is recomputed", async (t) => {
  const { input, diagnosticPath, diagnosticBody } = await baselineFixture(t, 2, 3);
  diagnosticBody.rows[0]!.status = "changed";
  await json(diagnosticPath, withAutonomousCanonicalHash(diagnosticBody));
  await assert.rejects(prepareContextBaselineImport(input), /diagnostic.*hash/i);
});

test("does not mix named and numbered runtime directories", async (t) => {
  const { input, trainingRows } = await baselineFixture(t, 2, 3, true);
  const runtime = join(input.binding.runtimeRoot, "prediction-runtime");
  await rename(join(runtime, `train_${trainingRows.length}`), join(runtime, "training"));
  await assert.rejects(prepareContextBaselineImport(input), /matching training and validation split directories/i);
});
