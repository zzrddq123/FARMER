import { spawn } from "node:child_process";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { canonicalJson, hashCanonical } from "../../hash.js";
import { initializeExperimentStore, readExperimentRecords, verifyExperimentStore } from "../../experiment/store.js";
import { freezeLoopExperiment, recordLoopEvaluation, recordLoopPrecommit, recordLoopResource } from "../../experiment/loop_adapter.js";
import {
  applyAutonomousCandidateGraphStage,
  assertAutonomousCandidateGraph,
  autonomousCandidateFromGraph,
  initialAutonomousCandidateGraph,
  type AutonomousRsiCandidateGraph,
} from "./candidate_graph.js";
import {
  assertAutonomousHistoryContext,
  createAutonomousHistoryContext,
  resetAutonomousHistoryContext,
  shuffledAutonomousHistoryContext,
  type AutonomousRsiHistoryContext,
  type AutonomousRsiHistoryRecord,
} from "./history_context.js";
import {
  AUTONOMOUS_RSI_STAGES,
  assertAutonomousCandidate,
  assertAutonomousRsiSpec,
  assertAutonomousStageOutput,
  autonomousStageRole,
  metricImproved,
  projectAutonomousRsiCandidateLifecycle,
  withAutonomousCanonicalHash,
  type AutonomousRsiCandidate,
  type AutonomousRsiBaselineSeed,
  type AutonomousRsiEvent,
  type AutonomousRsiFailureClass,
  type AutonomousRsiFormalHandoff,
  type AutonomousRsiKnowledgeEntry,
  type AutonomousRsiKnowledgeIndex,
  type AutonomousRsiRecoveryReceipt,
  type AutonomousRsiHistoricalSeed,
  type AutonomousRsiSpec,
  type AutonomousRsiStage,
  type AutonomousRsiStageInput,
  type AutonomousRsiStageOutput,
  type AutonomousRsiState,
  type AutonomousRsiWorkerSpec,
} from "./contracts.js";


export interface AutonomousRsiWorkerRequest {
  campaignDir: string;
  projectRoot: string;
  iteration: number;
  stage: AutonomousRsiStage;
  attempt: number;
  inputPath: string;
  outputPath: string;
  stdoutPath: string;
  stderrPath: string;
  worker: AutonomousRsiWorkerSpec;
}

export type AutonomousRsiWorkerRunner = (request: AutonomousRsiWorkerRequest) => Promise<number>;

export interface AutonomousRsiRunResult {
  state: AutonomousRsiState;
  transitions: number;
}

function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

async function writeJsonAtomic(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
  await rename(temporary, path);
}

async function writeOrVerifyJson(path: string, value: unknown, label: string): Promise<void> {
  if (await exists(path)) {
    const stored = await readJson(path);
    if (canonicalJson(stored) !== canonicalJson(value)) throw new Error(`existing ${label} conflicts with this run`);
    return;
  }
  await writeJsonAtomic(path, value);
}

/**
 * A resumed operator run may have a terminal handoff from the prior epoch
 * while the live state is already running with a null handoffHash. Preserve
 * that immutable record under an epoch-specific name before a later terminal
 * transition writes the live handoff path again.
 */
async function archiveStaleFormalHandoff(campaignDir: string): Promise<void> {
  const path = handoffPath(campaignDir);
  if (!(await exists(path))) return;
  const stored = canonicalRecord(await readJson(path), "stale formal RSI handoff");
  const hash = String(stored.canonicalHash ?? "");
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("stale formal RSI handoff has an invalid canonical hash");
  const archivePath = join(campaignDir, "handoffs", `${hash}.json`);
  await writeOrVerifyJson(archivePath, stored, "archived formal RSI handoff");
  await rm(path, { force: true });
}

/**
 * Copy a completed stage result into a fresh append-only storage epoch while
 * rebinding only its storage iteration.  This is used after an evaluator
 * repair: the repaired Evaluate result is the input to the next logical
 * round, but its original repair epoch must remain immutable.
 */
async function materializeStageResultEpoch(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  sourceIteration: number;
  targetIteration: number;
  stage: AutonomousRsiStage;
  candidate: AutonomousRsiCandidate;
}): Promise<void> {
  const sourcePath = stageResultPath(input.campaignDir, input.sourceIteration, input.stage);
  const source = assertAutonomousStageOutput(await readJson(sourcePath), {
    campaignId: input.spec.campaignId,
    iteration: input.sourceIteration,
    stage: input.stage,
    spec: input.spec,
    candidate: input.candidate,
  });
  const { canonicalHash: _sourceHash, ...sourceContent } = source;
  const target = withAutonomousCanonicalHash({
    ...sourceContent,
    iteration: input.targetIteration,
  });
  await writeOrVerifyJson(
    stageResultPath(input.campaignDir, input.targetIteration, input.stage),
    target,
    `${input.stage} storage-epoch alias`,
  );
}

function canonicalRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const item = value as Record<string, unknown>;
  const { canonicalHash, ...content } = item;
  if (typeof canonicalHash !== "string" || canonicalHash !== hashCanonical(content)) throw new Error(`${label} canonical hash mismatch`);
  return item;
}

function statePath(campaignDir: string): string {
  return join(campaignDir, "state.json");
}

function specPath(campaignDir: string): string {
  return join(campaignDir, "spec.json");
}

function knowledgeIndexPath(campaignDir: string): string {
  return join(campaignDir, "knowledge", "index.json");
}

function handoffPath(campaignDir: string): string {
  return join(campaignDir, "formal_handoff.json");
}

function candidateGraphPath(campaignDir: string): string {
  return join(campaignDir, "exploration", "candidate_graph.json");
}

function historyContextPath(campaignDir: string, iteration: number, stage: AutonomousRsiStage): string {
  return join(campaignDir, "history", "contexts", `${String(iteration).padStart(4, "0")}-${stage}.json`);
}

function iterationName(iteration: number): string {
  return String(iteration).padStart(4, "0");
}

function stageRoot(campaignDir: string, iteration: number, stage: AutonomousRsiStage): string {
  return join(campaignDir, "iterations", iterationName(iteration), stage);
}

function stageInputPath(campaignDir: string, iteration: number, stage: AutonomousRsiStage): string {
  return join(stageRoot(campaignDir, iteration, stage), "input.json");
}

function stageResultPath(campaignDir: string, iteration: number, stage: AutonomousRsiStage): string {
  return join(stageRoot(campaignDir, iteration, stage), "result.json");
}

function attemptRoot(campaignDir: string, iteration: number, stage: AutonomousRsiStage, attempt: number): string {
  return join(stageRoot(campaignDir, iteration, stage), "attempts", String(attempt).padStart(3, "0"));
}

function recoveryRoot(campaignDir: string): string {
  return join(campaignDir, "recoveries");
}

function recoveryReceiptPath(campaignDir: string, iteration: number, stage: AutonomousRsiStage, attempt: number): string {
  return join(recoveryRoot(campaignDir), `${iterationName(iteration)}-${stage}-attempt-${String(attempt).padStart(3, "0")}.json`);
}

function relativeCampaignPath(campaignDir: string, path: string): string {
  const output = relative(campaignDir, path);
  if (!output || output.startsWith("..") || resolve(campaignDir, output) !== resolve(path)) throw new Error("autonomous artifact escapes the campaign directory");
  return output.split(sep).join("/");
}

function assertState(value: unknown, spec: AutonomousRsiSpec): AutonomousRsiState {
  const item = canonicalRecord(value, "autonomous RSI state") as unknown as AutonomousRsiState;
  if (item.schemaVersion !== "pi-autonomous-rsi-state.v1" || item.campaignId !== spec.campaignId || item.specHash !== spec.canonicalHash) {
    throw new Error("autonomous RSI state does not bind the stored spec");
  }
  if (!["initialized", "running", "stopped", "completed", "failed"].includes(item.status)) {
    throw new Error("autonomous RSI state status is invalid");
  }
  if (!Number.isInteger(item.nextIteration) || item.nextIteration < 1 || !AUTONOMOUS_RSI_STAGES.includes(item.nextStage)) {
    throw new Error("autonomous RSI state cursor is invalid");
  }
  if (item.executionIteration !== undefined
    && (!Number.isInteger(item.executionIteration) || item.executionIteration < 1)) {
    throw new Error("state executionIteration is invalid");
  }
  assertAutonomousCandidate(item.currentCandidate, "state.currentCandidate");
  if (!Number.isInteger(item.plateauRounds) || item.plateauRounds < 0) throw new Error("state plateauRounds is invalid");
  if (!item.attempts || typeof item.attempts !== "object" || Array.isArray(item.attempts)) throw new Error("state attempts are invalid");
  // Persisted attempt IDs identify append-only directories across restarts.
  for (const [stage, count] of Object.entries(item.attempts)) {
    if (!AUTONOMOUS_RSI_STAGES.includes(stage as AutonomousRsiStage)
      || !Number.isSafeInteger(count) || Number(count) < 1) {
      throw new Error("state attempts contain an invalid stage or count");
    }
  }
  if (item.bestMetric !== null) {
    if (item.bestMetric.metricId !== spec.objective.metricId
      || !Number.isFinite(item.bestMetric.value)
      || !Number.isInteger(item.bestMetric.iteration)
      || item.bestMetric.iteration < 1) {
      throw new Error("state bestMetric is invalid");
    }
    assertAutonomousCandidate(item.bestMetric.candidate, "state.bestMetric.candidate");
  }
  for (const [label, candidate] of [["lastError", item.lastError], ["stopReason", item.stopReason]] as const) {
    if (candidate !== null && (typeof candidate !== "string" || candidate.length < 1 || candidate.length > 4000)) {
      throw new Error(`state ${label} is invalid`);
    }
  }
  if (item.lastFailureClass !== undefined
    && item.lastFailureClass !== null
    && !["candidate", "framework", "policy"].includes(item.lastFailureClass)) {
    throw new Error("state lastFailureClass is invalid");
  }
  if (item.repairAttempts !== undefined
    && (!Number.isInteger(item.repairAttempts) || item.repairAttempts < 0)) {
    throw new Error("state repairAttempts is invalid");
  }
  if (item.repairOf !== undefined) {
    const repair = item.repairOf;
    if (!repair || typeof repair !== "object" || Array.isArray(repair)
      || !Number.isInteger(repair.failedIteration) || repair.failedIteration < 1
      || (repair.planIteration !== undefined
        && (!Number.isInteger(repair.planIteration) || repair.planIteration < 1))
      || (repair.repairIteration !== undefined
        && (!Number.isInteger(repair.repairIteration) || repair.repairIteration < 1))
      || !repair.failedCandidate || typeof repair.failedCandidate !== "object"
      || Array.isArray(repair.failedCandidate)
      || (repair.failureStage !== "verify" && repair.failureStage !== "evaluate")
      || !repair.failureArtifact || typeof repair.failureArtifact !== "object"
      || Array.isArray(repair.failureArtifact)) {
      throw new Error("state repairOf is invalid");
    }
    assertAutonomousCandidate(repair.failedCandidate, "state repairOf.failedCandidate");
    const failureArtifact = repair.failureArtifact as unknown as Record<string, unknown>;
    if (typeof failureArtifact.relativePath !== "string"
      || failureArtifact.relativePath.startsWith("/")
      || failureArtifact.relativePath.split("/").includes("..")
      || !/^[a-f0-9]{64}$/.test(String(failureArtifact.canonicalHash))) {
      throw new Error("state repairOf.failureArtifact is invalid");
    }
    if (item.nextStage !== "develop"
      && item.nextStage !== "verify"
      && !(item.nextStage === "evaluate" && repair.failureStage === "evaluate")) {
      throw new Error("state repairOf must resume at develop, verify, or bound evaluate");
    }
  }
  if (item.recoveryReceipts !== undefined) {
    if (!Array.isArray(item.recoveryReceipts) || item.recoveryReceipts.length > 256) {
      throw new Error("state recoveryReceipts are invalid");
    }
    item.recoveryReceipts.forEach((receipt, index) => {
      const { canonicalHash, ...content } = receipt;
      if (receipt.schemaVersion !== "pi-autonomous-rsi-recovery.v1"
        || !Number.isInteger(receipt.iteration) || receipt.iteration < 1
        || !AUTONOMOUS_RSI_STAGES.includes(receipt.stage)
        || !Number.isInteger(receipt.attempt) || receipt.attempt < 1
        || typeof receipt.inputPath !== "string" || receipt.inputPath.startsWith("/")
        || typeof receipt.sourceAttemptPath !== "string" || receipt.sourceAttemptPath.startsWith("/")
        || typeof receipt.resultPath !== "string" || receipt.resultPath.startsWith("/")
        || receipt.inputPath.split("/").includes("..")
        || receipt.sourceAttemptPath.split("/").includes("..")
        || receipt.resultPath.split("/").includes("..")
        || !/^[a-f0-9]{64}$/.test(receipt.inputHash)
        || !/^[a-f0-9]{64}$/.test(receipt.sourceOutputHash)
        || !/^[a-f0-9]{64}$/.test(receipt.resultHash)
        || !["candidate", "framework", "policy"].includes(receipt.classification)
        || receipt.reason !== "worker_output_promoted_after_controller_interruption"
        || typeof receipt.recoveredAt !== "string"
        || canonicalHash !== hashCanonical(content)) {
        throw new Error(`state recovery receipt ${index + 1} is invalid`);
      }
    });
  }
  if (item.handoffHash !== null && !/^[a-f0-9]{64}$/.test(item.handoffHash)) throw new Error("state handoffHash is invalid");
  if (!Array.isArray(item.events)) throw new Error("autonomous RSI state events are invalid");
  let previous: string | null = null;
  item.events.forEach((event, index) => {
    const { eventHash, ...content } = event;
    if (event.schemaVersion !== "pi-autonomous-rsi-event.v1"
      || event.sequence !== index + 1
      || !Number.isInteger(event.iteration) || event.iteration < 1
      || !AUTONOMOUS_RSI_STAGES.includes(event.stage)
      || !Number.isInteger(event.attempt) || event.attempt < 1
      || typeof event.inputPath !== "string" || typeof event.outputPath !== "string"
      || event.inputPath.startsWith("/") || event.outputPath.startsWith("/")
      || event.inputPath.split("/").includes("..") || event.outputPath.split("/").includes("..")
      || !/^[a-f0-9]{64}$/.test(event.inputHash) || !/^[a-f0-9]{64}$/.test(event.outputHash)
      || event.previousEventHash !== previous || eventHash !== hashCanonical(content)) {
      throw new Error(`autonomous RSI event ${index + 1} chain is invalid`);
    }
    previous = eventHash;
  });
  if (item.eventHeadHash !== previous) throw new Error("state event head does not match the event chain");
  if (item.knowledgeHeadHash !== null && !/^[a-f0-9]{64}$/.test(item.knowledgeHeadHash)) {
    throw new Error("state knowledge head is invalid");
  }
  const terminal = ["stopped", "completed", "failed"].includes(item.status);
  if (terminal !== (item.handoffHash !== null) || terminal !== (item.stopReason !== null)) {
    throw new Error("state terminal status, stop reason, and handoff hash are inconsistent");
  }
  return item;
}

function initialState(spec: AutonomousRsiSpec): AutonomousRsiState {
  const historicalBest = (spec.historicalSeeds ?? []).reduce<AutonomousRsiHistoricalSeed | null>((incumbent, seed) => {
    if (!incumbent) return seed;
    return spec.objective.direction === "maximize"
      ? seed.evaluation.value > incumbent.evaluation.value ? seed : incumbent
      : seed.evaluation.value < incumbent.evaluation.value ? seed : incumbent;
  }, null);
  return withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-state.v1" as const,
    campaignId: spec.campaignId,
    specHash: spec.canonicalHash,
    status: "initialized" as const,
    nextIteration: 1,
    nextStage: "evaluate" as const,
    executionIteration: 1,
    currentCandidate: spec.initialCandidate,
    bestMetric: historicalBest ? {
      metricId: historicalBest.evaluation.metricId,
      value: historicalBest.evaluation.value,
      iteration: historicalBest.evaluation.iteration,
      candidate: { ...historicalBest.candidate, candidateId: historicalBest.seedId },
    } : null,
    plateauRounds: 0,
    attempts: {},
    lastError: null,
    lastFailureClass: null,
    recoveryReceipts: [],
    events: [],
    eventHeadHash: null,
    knowledgeHeadHash: null,
    stopReason: null,
    handoffHash: null,
  });
}

function initialKnowledge(spec: AutonomousRsiSpec): AutonomousRsiKnowledgeIndex {
  return withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-knowledge-index.v1" as const,
    campaignId: spec.campaignId,
    specHash: spec.canonicalHash,
    entries: [],
    headEntryHash: null,
  });
}

export async function initializeAutonomousRsiCampaign(input: {
  campaignDir: string;
  spec: unknown;
}): Promise<AutonomousRsiState> {
  const campaignDir = resolve(input.campaignDir);
  if (!input.spec || typeof input.spec !== "object" || Array.isArray(input.spec)) {
    throw new Error("autonomous RSI spec must be an object");
  }
  const supplied = input.spec as Record<string, unknown>;
  const sealed = supplied.canonicalHash === undefined
    ? withAutonomousCanonicalHash(supplied)
    : supplied;
  const spec = assertAutonomousRsiSpec(sealed);
  if (await exists(statePath(campaignDir))) {
    const storedSpec = assertAutonomousRsiSpec(await readJson(specPath(campaignDir)));
    if (storedSpec.canonicalHash !== spec.canonicalHash) throw new Error("campaign already exists with a different autonomous RSI spec");
    return assertState(await readJson(statePath(campaignDir)), storedSpec);
  }
  if (await exists(campaignDir)) {
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(campaignDir));
    if (entries.length > 0) throw new Error("autonomous RSI campaign directory already exists and is not initialized");
  }
  await mkdir(campaignDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(specPath(campaignDir), spec);
  if (spec.experiment) await initializeExperimentStore(campaignDir, spec.experiment);
  await writeJsonAtomic(knowledgeIndexPath(campaignDir), initialKnowledge(spec));
  await writeJsonAtomic(candidateGraphPath(campaignDir), initialAutonomousCandidateGraph(spec));
  const state = initialState(spec);
  await writeJsonAtomic(statePath(campaignDir), state);
  return state;
}

/**
 * Materialize an imported generation-zero Evaluate result and advance the
 * controller cursor to Diagnose.  The source prediction/evaluator artifacts
 * remain external and read-only; this writes only compact Host-owned binding
 * artifacts into the new campaign.
 */
export async function seedAutonomousRsiCampaignBaseline(input: {
  campaignDir: string;
  output: unknown;
  seed: AutonomousRsiBaselineSeed;
  trainingDiagnosticDocument: Record<string, unknown>;
  importArtifact: Record<string, unknown>;
}): Promise<AutonomousRsiState> {
  const loaded = await loadCampaign(input.campaignDir);
  const { campaignDir, spec } = loaded;
  let state = loaded.state;
  if (spec.objective.metricId !== "context_compression_mean_input_tokens") {
    throw new Error("an imported Context baseline requires the Context-compression objective");
  }
  if (!spec.baselineSeed || canonicalJson(spec.baselineSeed) !== canonicalJson(input.seed)) {
    throw new Error("imported Context baseline does not match the sealed campaign spec");
  }
  if (state.events.length > 0) {
    if (state.nextStage === "diagnose" && state.events[0]?.stage === "evaluate") return state;
    throw new Error("campaign already has a different initial event history");
  }
  if (state.status !== "initialized" || state.nextIteration !== 1 || state.nextStage !== "evaluate") {
    throw new Error("Context baseline can only be seeded into a fresh campaign");
  }
  const output = assertAutonomousStageOutput(input.output, {
    campaignId: spec.campaignId,
    iteration: 1,
    stage: "evaluate",
    spec,
    candidate: spec.initialCandidate,
  });
  if (output.payload.contextCompression === undefined) throw new Error("imported baseline is missing contextCompression metadata");
  const trainingDiagnosticDocument = canonicalRecord(input.trainingDiagnosticDocument, "imported baseline training diagnostic");
  const importArtifact = canonicalRecord(input.importArtifact, "imported baseline provenance");
  await writeOrVerifyJson(join(campaignDir, "baseline", "training-diagnostic.json"), trainingDiagnosticDocument, "imported baseline training diagnostic");
  await writeOrVerifyJson(join(campaignDir, "baseline", "import.json"), importArtifact, "imported baseline provenance");
  const stageInput = withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-stage-input.v1" as const,
    campaignId: spec.campaignId,
    iteration: 1,
    stage: "evaluate" as const,
    currentCandidate: spec.initialCandidate,
    selectedBaseCandidate: null,
    objective: spec.objective,
    knowledgeHeadHash: state.knowledgeHeadHash,
    sourceArtifacts: {},
  }) as AutonomousRsiStageInput;
  const inputPath = stageInputPath(campaignDir, 1, "evaluate");
  const outputPath = stageResultPath(campaignDir, 1, "evaluate");
  await writeOrVerifyJson(inputPath, stageInput, "imported baseline evaluate input");
  await writeOrVerifyJson(outputPath, output, "imported baseline evaluate result");
  let graph = initialAutonomousCandidateGraph(spec);
  graph = applyAutonomousCandidateGraphStage({ graph, output, currentCandidate: spec.initialCandidate, spec });
  await writeJsonAtomic(candidateGraphPath(campaignDir), graph);
  const appended = appendEvent({
    state,
    iteration: 1,
    stage: "evaluate",
    attempt: 1,
    campaignDir,
    inputPath,
    stageInput,
    outputPath,
    output,
  });
  state = withAutonomousCanonicalHash({
    ...state,
    nextIteration: 1,
    nextStage: "diagnose" as const,
    executionIteration: 1,
    currentCandidate: spec.initialCandidate,
    bestMetric: {
      metricId: spec.objective.metricId,
      value: evaluationMetric(output),
      iteration: 1,
      candidate: spec.initialCandidate,
    },
    events: appended.events,
    eventHeadHash: appended.head,
    attempts: {},
    lastError: null,
    lastFailureClass: null,
    canonicalHash: undefined,
  });
  await writeJsonAtomic(statePath(campaignDir), state);
  return state;
}

async function loadCampaign(campaignDirInput: string): Promise<{ campaignDir: string; spec: AutonomousRsiSpec; state: AutonomousRsiState }> {
  const campaignDir = resolve(campaignDirInput);
  const spec = assertAutonomousRsiSpec(await readJson(specPath(campaignDir)));
  const state = assertState(await readJson(statePath(campaignDir)), spec);
  return { campaignDir, spec, state };
}

function priorStages(stage: AutonomousRsiStage): AutonomousRsiStage[] {
  return AUTONOMOUS_RSI_STAGES.slice(0, AUTONOMOUS_RSI_STAGES.indexOf(stage));
}

async function replayCandidateGraph(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
}): Promise<{
  graph: AutonomousRsiCandidateGraph;
  records: AutonomousRsiHistoryRecord[];
}> {
  let graph = initialAutonomousCandidateGraph(input.spec);
  let activeCandidate = input.spec.initialCandidate;
  const records: AutonomousRsiHistoryRecord[] = [];
  for (const event of input.state.events) {
    const decision = graph.baseDecisions.find((item) => item.iteration === event.iteration);
    const baseCandidate = decision
      ? autonomousCandidateFromGraph(graph, decision.baseCandidateId)
      : undefined;
    const output = assertAutonomousStageOutput(
      await readJson(join(input.campaignDir, event.outputPath)),
      {
        campaignId: input.spec.campaignId,
        iteration: event.iteration,
        stage: event.stage,
        spec: input.spec,
        candidate: activeCandidate,
        ...(baseCandidate ? { baseCandidate } : {}),
      },
    );
    graph = applyAutonomousCandidateGraphStage({
      graph,
      output,
      currentCandidate: activeCandidate,
      spec: input.spec,
    });
    records.push({
      iteration: event.iteration,
      stage: event.stage,
      status: output.status,
      summary: output.summary,
      payload: structuredClone(output.payload),
      outputHash: output.canonicalHash,
    });
    if (event.stage === "verify" && output.status === "completed" && output.payload.passed === true) {
      activeCandidate = outputCandidate(output);
    }
  }
  graph = assertAutonomousCandidateGraph(graph, input.spec);
  await writeJsonAtomic(candidateGraphPath(input.campaignDir), graph);
  return { graph, records };
}

async function validateCandidateGraphResult(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  currentCandidate: AutonomousRsiCandidate;
  output: AutonomousRsiStageOutput;
}): Promise<void> {
  const graph = assertAutonomousCandidateGraph(
    await readJson(candidateGraphPath(input.campaignDir)) as AutonomousRsiCandidateGraph,
    input.spec,
  );
  applyAutonomousCandidateGraphStage({
    graph,
    output: input.output,
    currentCandidate: input.currentCandidate,
    spec: input.spec,
  });
}

function selectedBaseForIteration(
  graph: AutonomousRsiCandidateGraph,
  iteration: number,
): AutonomousRsiCandidate | null {
  const decision = graph.baseDecisions.find((item) => item.iteration === iteration);
  return decision ? autonomousCandidateFromGraph(graph, decision.baseCandidateId) : null;
}

async function loadExistingStageInput(
  path: string,
  expected: { campaignId: string; iteration: number; stage: AutonomousRsiStage; candidate: AutonomousRsiCandidate; spec: AutonomousRsiSpec },
): Promise<AutonomousRsiStageInput | undefined> {
  if (!(await exists(path))) return undefined;
  const item = canonicalRecord(await readJson(path), `${expected.stage} input`) as unknown as AutonomousRsiStageInput;
  if (item.schemaVersion !== "pi-autonomous-rsi-stage-input.v1"
    || item.campaignId !== expected.campaignId
    || item.iteration !== expected.iteration
    || item.stage !== expected.stage
    || canonicalJson(item.currentCandidate) !== canonicalJson(expected.candidate)) {
    throw new Error(`existing ${expected.stage} input does not bind the active stage`);
  }
  if (item.historyContext) {
    const historyPath = resolve(dirname(path), "..", "..", "..", item.historyContext.relativePath);
    const history = assertAutonomousHistoryContext(
      await readJson(historyPath) as AutonomousRsiHistoryContext,
      expected.spec,
    );
    if (history.canonicalHash !== item.historyContext.canonicalHash) {
      throw new Error(`existing ${expected.stage} input history binding mismatch`);
    }
  }
  return item;
}

async function buildStageInput(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
}): Promise<AutonomousRsiStageInput> {
  // A repair resumes the same logical round and writes its artifacts to a
  // separate storage epoch to preserve the original result.
  const executionIteration = input.state.executionIteration
    ?? input.state.repairOf?.repairIteration
    ?? input.state.nextIteration;
  const frozenPath = stageInputPath(input.campaignDir, executionIteration, input.state.nextStage);
  const existing = await loadExistingStageInput(frozenPath, {
    campaignId: input.spec.campaignId,
    iteration: executionIteration,
    stage: input.state.nextStage,
    candidate: input.state.currentCandidate,
    spec: input.spec,
  });
  if (existing) return existing;

  const replay = await replayCandidateGraph(input);
  const selectedBaseCandidate = selectedBaseForIteration(replay.graph, executionIteration);
  const sourceArtifacts: AutonomousRsiStageInput["sourceArtifacts"] = {};
  const repairOf = input.state.repairOf;
  const repairFailureStage = repairOf?.failureStage ?? "verify";
  if (repairOf && input.state.nextStage === "verify") {
    const planPath = stageResultPath(input.campaignDir, repairOf.planIteration ?? repairOf.failedIteration, "plan");
    const developPath = stageResultPath(input.campaignDir, executionIteration, "develop");
    const artifacts: Array<[string, string]> = [["plan", planPath], ["develop", developPath]];
    if (repairFailureStage === "verify") {
      artifacts.splice(1, 0, ["verify", repairOf.failureArtifact.relativePath]);
    } else {
      artifacts.push(["repairFailure", repairOf.failureArtifact.relativePath]);
    }
    for (const [stage, rawPath] of artifacts) {
      const path = stage === "repairFailure"
        ? resolve(input.campaignDir, rawPath)
        : stage === "verify" && repairOf.failureArtifact.relativePath
          ? resolve(input.campaignDir, repairOf.failureArtifact.relativePath)
          : stage === "plan" ? planPath : developPath;
      if (!(await exists(path))) throw new Error(`missing repair ${stage} result`);
      const value = await readJson(path) as { canonicalHash: string };
      if (value.canonicalHash !== (stage === "repairFailure" || stage === "verify" ? repairOf.failureArtifact.canonicalHash : value.canonicalHash)) {
        throw new Error(`repair ${stage} artifact hash mismatch`);
      }
      sourceArtifacts[stage] = { relativePath: relativeCampaignPath(input.campaignDir, path), canonicalHash: value.canonicalHash };
    }
  } else if (input.state.nextStage === "develop" && repairOf) {
    sourceArtifacts.plan = {
      relativePath: relativeCampaignPath(input.campaignDir, stageResultPath(input.campaignDir, repairOf.planIteration ?? repairOf.failedIteration, "plan")),
      canonicalHash: (await readJson(stageResultPath(input.campaignDir, repairOf.planIteration ?? repairOf.failedIteration, "plan")) as { canonicalHash: string }).canonicalHash,
    };
    if (repairFailureStage === "verify") {
      const failedVerifyPath = resolve(input.campaignDir, repairOf.failureArtifact.relativePath);
      if (!(await exists(failedVerifyPath))) throw new Error("missing failed verification result for automatic repair");
      const failedVerify = assertAutonomousStageOutput(await readJson(failedVerifyPath), {
        campaignId: input.spec.campaignId,
        iteration: repairOf.failedIteration,
        stage: "verify",
        spec: input.spec,
        candidate: repairOf.failedCandidate,
        baseCandidate: input.state.currentCandidate,
      });
      if (failedVerify.canonicalHash !== repairOf.failureArtifact.canonicalHash) throw new Error("failed verification artifact hash mismatch");
      sourceArtifacts.verify = {
        relativePath: relativeCampaignPath(input.campaignDir, failedVerifyPath),
        canonicalHash: failedVerify.canonicalHash,
      };
    } else {
      const failurePath = resolve(input.campaignDir, repairOf.failureArtifact.relativePath);
      if (!(await exists(failurePath))) throw new Error("missing evaluator failure artifact for automatic repair");
      const failureValue = await readJson(failurePath) as { canonicalHash?: string };
      if (failureValue.canonicalHash !== repairOf.failureArtifact.canonicalHash) throw new Error("evaluator failure artifact hash mismatch");
      sourceArtifacts.repairFailure = {
        relativePath: relativeCampaignPath(input.campaignDir, failurePath),
        canonicalHash: repairOf.failureArtifact.canonicalHash,
      };
    }
  } else {
    for (const stage of priorStages(input.state.nextStage)) {
      const path = stageResultPath(input.campaignDir, executionIteration, stage);
      if (!(await exists(path))) throw new Error(`missing prior ${stage} result for iteration ${executionIteration}`);
      const result = assertAutonomousStageOutput(await readJson(path), {
        campaignId: input.spec.campaignId,
        iteration: executionIteration,
        stage,
        spec: input.spec,
        candidate: input.state.currentCandidate,
        ...(selectedBaseCandidate ? { baseCandidate: selectedBaseCandidate } : {}),
      });
      sourceArtifacts[stage] = {
        relativePath: relativeCampaignPath(input.campaignDir, path),
        canonicalHash: result.canonicalHash,
      };
    }
  }
  let history = createAutonomousHistoryContext({
    spec: input.spec,
    graph: replay.graph,
    iteration: executionIteration,
    stage: input.state.nextStage,
    currentCandidate: input.state.currentCandidate,
    selectedBaseCandidate,
    records: replay.records,
  });
  if (input.spec.experiment?.historyPolicy === "reset") {
    history = resetAutonomousHistoryContext(history, input.spec);
  } else if (input.spec.experiment?.historyPolicy === "shuffled") {
    const artifactPath = join(input.campaignDir, "experiment", "shuffled-history.json");
    if (!(await exists(artifactPath))) throw new Error("shuffled-history condition requires experiment/shuffled-history.json before the first stage");
    history = shuffledAutonomousHistoryContext(history, await readJson(artifactPath), input.spec);
  }
  const historyPath = historyContextPath(input.campaignDir, executionIteration, input.state.nextStage);
  await writeOrVerifyJson(historyPath, history, `${input.state.nextStage} history context`);
  return withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-stage-input.v1" as const,
    campaignId: input.spec.campaignId,
    iteration: executionIteration,
    stage: input.state.nextStage,
    currentCandidate: input.state.currentCandidate,
    selectedBaseCandidate,
    objective: input.spec.objective,
    knowledgeHeadHash: input.state.knowledgeHeadHash,
    historyContext: {
      relativePath: relativeCampaignPath(input.campaignDir, historyPath),
      canonicalHash: history.canonicalHash,
    },
    sourceArtifacts,
    ...(repairOf ? {
      repairContext: {
        failedIteration: repairOf.failedIteration,
        ...(repairOf.planIteration !== undefined ? { planIteration: repairOf.planIteration } : {}),
        failedCandidate: repairOf.failedCandidate,
        failureStage: repairFailureStage,
        failureArtifact: repairOf.failureArtifact,
        instruction: repairFailureStage === "evaluate"
          ? "repair_evaluation_failure_then_reverify" as const
          : "repair_verification_failure_then_reverify" as const,
      },
    } : {}),
    ...(input.spec.experiment ? { experimentContext: {
      manifestHash: input.spec.experiment.canonicalHash,
      experimentId: input.spec.experiment.experimentId,
      conditionId: input.spec.experiment.conditionId,
      replicateId: input.spec.experiment.replicateId,
      blockId: input.spec.experiment.blockId,
      phase: input.spec.experiment.phase,
      feedbackPolicy: input.spec.experiment.feedbackPolicy,
      historyPolicy: input.spec.experiment.historyPolicy as "reset" | "persistent" | "shuffled",
      targetValidUpdates: input.spec.experiment.budget.targetValidUpdates,
      maxPatchAttempts: input.spec.experiment.budget.maxPatchAttempts,
    } } : {}),
  });
}

function replaceTokens(value: string, request: AutonomousRsiWorkerRequest): string {
  const replacements: Record<string, string> = {
    "{{input}}": request.inputPath,
    "{{output}}": request.outputPath,
    "{{campaign}}": request.campaignDir,
    "{{project}}": request.projectRoot,
    "{{iteration}}": String(request.iteration),
    "{{stage}}": request.stage,
    "{{attempt}}": String(request.attempt),
  };
  return Object.entries(replacements).reduce((output, [token, replacement]) => output.replaceAll(token, replacement), value);
}

export async function runAutonomousRsiWorker(request: AutonomousRsiWorkerRequest): Promise<number> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    PI_AUTONOMOUS_RSI_INPUT: request.inputPath,
    PI_AUTONOMOUS_RSI_OUTPUT: request.outputPath,
    PI_AUTONOMOUS_RSI_CAMPAIGN: request.campaignDir,
    PI_AUTONOMOUS_RSI_PROJECT_ROOT: request.projectRoot,
    PI_AUTONOMOUS_RSI_ITERATION: String(request.iteration),
    PI_AUTONOMOUS_RSI_STAGE: request.stage,
    PI_AUTONOMOUS_RSI_ROLE: autonomousStageRole(request.stage),
    PI_AUTONOMOUS_RSI_NETWORK_ACCESS: request.worker.networkAccess,
  };
  for (const name of new Set([
    ...request.worker.inheritEnv,
    // Keep Codex routing consistent across all workers.
    "CODEX_HOME", "CHATGPT_BASE_URL", "OPENAI_CHATGPT_BASE_URL",
    "CODEX_OPENAI_BASE_URL", "CODEX_CHATGPT_BASE_URL", "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
    "PI_AUTONOMOUS_RSI_CANDIDATE_ID_OFFSET",
  ])) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  // Only the evaluation worker may receive a caller-selected Jev credential.
  const keyName = process.env.JEV_API_KEY_ENV?.trim();
  if (request.stage === "evaluate" && keyName && request.worker.inheritEnv.includes("JEV_API_KEY")) {
    env.JEV_API_KEY = process.env[keyName];
    delete env.AI_GATEWAY_API_KEY;
  }
  let command = replaceTokens(request.worker.command, request);
  const args = request.worker.args.map((item) => replaceTokens(item, request));
  let cwd = request.worker.workingDirectory === "project" ? request.projectRoot : request.campaignDir;
  // Prefer the campaign's framework snapshot so changes to the main checkout
  // do not affect workers in a running campaign.
  const campaignRoot = dirname(dirname(resolve(request.campaignDir)));
  const campaignId = basename(campaignRoot);
  const frameworkRoot = join(campaignRoot, "workspaces", campaignId, "framework-runtime");
  // Sealed campaign specs retain the launcher path used at initialisation.
  const legacyWorker = basename(command) === "pi-agent" &&
    args[0] === "rsi" && args[1] === "autonomous-rsi-production-worker";
  if (basename(command) === "farmer-agent" || legacyWorker) {
    const frameworkLauncher = join(frameworkRoot, basename(command));
    if (await exists(frameworkLauncher)) {
      command = frameworkLauncher;
      cwd = frameworkRoot;
      env.PI_AUTONOMOUS_RSI_RUNTIME_ACTIVE = "1";
    } else if (legacyWorker && command === resolve(request.projectRoot, "pi-agent") && !(await exists(command))) {
      command = resolve(request.projectRoot, "farmer-agent");
    }
  }
  const output = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveResult) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const finish = (code: number, suffix = "") => {
      if (finished) return;
      finished = true;
      if (suffix) stderr += `${suffix}\n`;
      resolveResult({ code, stdout, stderr });
    };
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${String(chunk)}`.slice(-8 * 1024 * 1024); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-8 * 1024 * 1024); });
    child.once("error", (error) => finish(1, error.message));
    child.once("close", (code, signal) => finish(typeof code === "number" ? code : 1, signal ? `worker terminated by ${signal}` : ""));
    // The watchdog can shorten a worker's timeout without changing the sealed
    // campaign spec. A timed-out stage can resume from its checkpoint.
    const overrideSeconds = Number(process.env.PI_AUTONOMOUS_RSI_WATCHDOG_SECONDS ?? "");
    const configuredTimeoutMs = Math.max(1_000, request.worker.timeoutSeconds * 1000);
    const timeoutMs = Number.isFinite(overrideSeconds) && overrideSeconds >= 1
      ? Math.min(configuredTimeoutMs, Math.floor(overrideSeconds * 1000))
      : configuredTimeoutMs;
    setTimeout(() => {
      if (finished) return;
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* process already exited */ }
      finish(1, `worker watchdog timed out after ${timeoutMs}ms`);
    }, timeoutMs).unref();
  });
  await Promise.all([
    writeFile(request.stdoutPath, output.stdout, { encoding: "utf8", mode: 0o600 }),
    writeFile(request.stderrPath, output.stderr, { encoding: "utf8", mode: 0o600 }),
  ]);
  return output.code;
}

function appendEvent(input: {
  state: AutonomousRsiState;
  iteration: number;
  stage: AutonomousRsiStage;
  attempt: number;
  campaignDir: string;
  inputPath: string;
  stageInput: AutonomousRsiStageInput;
  outputPath: string;
  output: AutonomousRsiStageOutput;
}): { events: AutonomousRsiEvent[]; head: string } {
  const previousEventHash = input.state.events.at(-1)?.eventHash ?? null;
  const content = {
    schemaVersion: "pi-autonomous-rsi-event.v1" as const,
    sequence: input.state.events.length + 1,
    iteration: input.iteration,
    stage: input.stage,
    attempt: input.attempt,
    inputPath: relativeCampaignPath(input.campaignDir, input.inputPath),
    inputHash: input.stageInput.canonicalHash,
    outputPath: relativeCampaignPath(input.campaignDir, input.outputPath),
    outputHash: input.output.canonicalHash,
    previousEventHash,
  };
  const event: AutonomousRsiEvent = { ...content, eventHash: hashCanonical(content) };
  return { events: [...input.state.events, event], head: event.eventHash };
}

function nextStage(stage: AutonomousRsiStage): AutonomousRsiStage | null {
  const index = AUTONOMOUS_RSI_STAGES.indexOf(stage);
  return index === AUTONOMOUS_RSI_STAGES.length - 1 ? null : AUTONOMOUS_RSI_STAGES[index + 1];
}

async function writeKnowledgeEntry(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  iteration: number;
  evaluatedCandidate: AutonomousRsiCandidate;
  baseCandidate: AutonomousRsiCandidate;
  nextCandidate: AutonomousRsiCandidate;
}): Promise<AutonomousRsiKnowledgeIndex> {
  const indexValue = canonicalRecord(await readJson(knowledgeIndexPath(input.campaignDir)), "autonomous knowledge index") as unknown as AutonomousRsiKnowledgeIndex;
  if (indexValue.campaignId !== input.spec.campaignId || indexValue.specHash !== input.spec.canonicalHash) throw new Error("knowledge index is bound to another campaign");
  const existing = indexValue.entries.find((entry) => entry.iteration === input.iteration);
  if (existing) return indexValue;
  if (indexValue.entries.some((entry) => entry.iteration > input.iteration)) throw new Error("knowledge index iteration order is invalid");
  const stageHashes = {} as Record<AutonomousRsiStage, string>;
  for (const stage of AUTONOMOUS_RSI_STAGES) {
    const output = assertAutonomousStageOutput(await readJson(stageResultPath(input.campaignDir, input.iteration, stage)), {
      campaignId: input.spec.campaignId,
      iteration: input.iteration,
      stage,
      spec: input.spec,
      candidate: input.evaluatedCandidate,
      baseCandidate: input.baseCandidate,
    });
    stageHashes[stage] = output.canonicalHash;
  }
  const entryContent = {
    schemaVersion: "pi-autonomous-rsi-knowledge-entry.v1" as const,
    iteration: input.iteration,
    evaluatedCandidate: input.evaluatedCandidate,
    nextCandidate: input.nextCandidate,
    stageHashes,
    previousEntryHash: indexValue.headEntryHash,
  };
  const entry: AutonomousRsiKnowledgeEntry = { ...entryContent, entryHash: hashCanonical(entryContent) };
  await writeOrVerifyJson(join(input.campaignDir, "knowledge", "iterations", `${iterationName(input.iteration)}.json`), entry, `knowledge entry ${input.iteration}`);
  const nextIndex = withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-knowledge-index.v1" as const,
    campaignId: input.spec.campaignId,
    specHash: input.spec.canonicalHash,
    entries: [...indexValue.entries, entry],
    headEntryHash: entry.entryHash,
  });
  await writeJsonAtomic(knowledgeIndexPath(input.campaignDir), nextIndex);
  return nextIndex;
}

async function writeFormalHandoff(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
  status: "stopped" | "completed" | "failed";
  reason: string;
}): Promise<AutonomousRsiFormalHandoff> {
  const replay = await replayCandidateGraph(input);
  const selectedCandidate = input.state.bestMetric?.candidate ?? input.state.currentCandidate;
  const content = {
    schemaVersion: "pi-autonomous-rsi-formal-handoff.v1" as const,
    campaignId: input.spec.campaignId,
    specHash: input.spec.canonicalHash,
    campaignStatus: input.status,
    stopReason: input.reason,
    bestMetric: input.state.bestMetric,
    currentCandidate: input.state.currentCandidate,
    selectedCandidate,
    candidateGraphHash: replay.graph.canonicalHash,
    eventHeadHash: input.state.eventHeadHash,
    knowledgeHeadHash: input.state.knowledgeHeadHash,
    formalGovernance: input.spec.formalGovernance,
    requiredNextAction: input.spec.formalGovernance.terminalStopEventSequence === null
      ? "review_only" as const
      : "explicit_resume_new_epoch_then_plan_register_open" as const,
    claimBoundary: "development evidence only; not a formal RSI version, evaluation opening, selection, or promotion" as const,
  };
  const handoff = withAutonomousCanonicalHash(content);
  await writeOrVerifyJson(handoffPath(input.campaignDir), handoff, "formal RSI handoff");
  return handoff;
}

function evaluationMetric(output: AutonomousRsiStageOutput): number {
  const metric = output.payload.metric as Record<string, unknown>;
  return Number(metric.value);
}

function experimentValidUpdateCount(graph: AutonomousRsiCandidateGraph, spec: AutonomousRsiSpec): number {
  return graph.nodes.filter((entry) => entry.createdIteration > 0
    && entry.parentCandidateId !== null
    && entry.status === "evaluated"
    && (spec.objective.metricId !== "context_compression_mean_input_tokens" || entry.evaluation?.outcome === "improved")).length;
}

function isPolicyViolation(value: string): boolean {
  return /(?:online\s+(?:database|uniprot)|(?:validation|test)\s+gold|private\s+evaluator|evaluator[-_ ]private|governance\s+(?:violation|changed)|network\s+(?:violation|forbidden)|identity\s+leak|target[-\s]+specific\s+(?:fact|label|answer))/i.test(value);
}

function isCandidateEvaluateFailureText(value: string): boolean {
  // A Jev provider context-window rejection is a candidate-owned serialization
  // failure when the candidate controls the request context. Treat it like the
  // other deterministic candidate artifact failures so Develop can shrink or
  // otherwise repair the context and re-verify instead of retrying forever.
  return /(?:generated\s+run\s+failed\s+artifact\s+validation|artifact\s+validation|go\s+term\s+adjusted\s+score\s+is\s+inconsistent|max[_ -]?tokens[_ -]?exceeded|context(?:\s+window)?\s+(?:is\s+)?too\s+large|maximum\s+context|context\s+budget|request\s+context\s+exceeds)/i.test(value);
}

async function evaluateFailureIsCandidate(input: {
  campaignDir: string;
  stderrPath: string;
  reason?: string;
}): Promise<boolean> {
  if (input.reason && isCandidateEvaluateFailureText(input.reason)) return true;
  if (!(await exists(input.stderrPath))) return false;
  let stderr = "";
  try {
    stderr = (await readFile(input.stderrPath, "utf8")).slice(0, 200_000);
  } catch {
    return false;
  }
  if (isCandidateEvaluateFailureText(stderr)) return true;

  // The dual-split evaluator keeps the prediction-process exception in the
  // referenced per-protein stdout log, while stderr only contains a bounded
  // wrapper message. Read those host-owned logs and classify only the known
  // candidate-artifact failure signatures. Raw logs never enter Develop.
  const root = resolve(input.campaignDir);
  const references = [...stderr.matchAll(/\bsee\s+(\/[^\s)]+)\b/g)].map((match) => match[1]);
  for (const reference of references) {
    const path = resolve(reference);
    const relativePath = relative(root, path);
    if (relativePath.startsWith("..") || resolve(root, relativePath) !== path) continue;
    try {
      const log = (await readFile(path, "utf8")).slice(0, 200_000);
      if (isCandidateEvaluateFailureText(log)) return true;
    } catch {
      // A missing nested log is a framework failure; the normal retry/defer
      // policy remains responsible for it.
    }
  }
  return false;
}

function failureClass(input: {
  stage: AutonomousRsiStage;
  reason: string;
  output?: AutonomousRsiStageOutput;
}): AutonomousRsiFailureClass {
  if (isPolicyViolation(input.reason) || (input.output && isPolicyViolation(input.output.summary))) return "policy";
  if (input.stage === "verify" && input.output?.status === "completed" && input.output.payload.passed === false) return "candidate";
  if (input.stage === "evaluate" && isCandidateEvaluateFailureText(input.reason)) return "candidate";
  return "framework";
}

async function listAttemptNumbers(input: {
  campaignDir: string;
  iteration: number;
  stage: AutonomousRsiStage;
}): Promise<number[]> {
  const attemptsPath = join(stageRoot(input.campaignDir, input.iteration, input.stage), "attempts");
  if (!(await exists(attemptsPath))) return [];
  const entries = await readdir(attemptsPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && /^(?:\d{3}|[1-9]\d{3,})$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .filter((attempt) => Number.isSafeInteger(attempt) && attempt > 0)
    .sort((left, right) => right - left);
}

/**
 * Convert a deterministic evaluator artifact rejection into the same bounded
 * repair loop used by Verify. The failed evaluation remains append-only in its
 * attempt directory; Develop receives only a sanitized, hash-bound summary.
 */
async function scheduleEvaluateCandidateRepair(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
  iteration: number;
}): Promise<AutonomousRsiState> {
  const repairAttempts = input.state.repairAttempts ?? 0;
  const repairBudget = input.spec.experiment?.budget.maxPatchAttempts ?? input.spec.budget.maxStageAttempts;
  if (repairAttempts >= repairBudget) {
    return stopCampaign({
      campaignDir: input.campaignDir,
      spec: input.spec,
      state: input.state,
      status: input.spec.experiment ? "failed" : "stopped",
      reason: "candidate_evaluation_failed_repair_budget_exhausted",
      classification: "candidate",
    });
  }

  const replay = await replayCandidateGraph({ campaignDir: input.campaignDir, spec: input.spec, state: input.state });
  const node = replay.graph.nodes.find((entry) => entry.candidate.candidateId === input.state.currentCandidate.candidateId);
  if (!node) throw new Error("candidate evaluation repair cannot find the active candidate in the replayed graph");
  // Verify repairs create a fresh storage iteration but retain the original
  // plan hash. Resolve its event so a subsequent Evaluate repair can reuse it.
  const planIteration = input.state.repairOf?.planIteration
    ?? input.state.events.find(event => event.stage === "plan" && event.outputHash === node.plan?.outputHash)?.iteration;
  if (!planIteration || !(await exists(stageResultPath(input.campaignDir, planIteration, "plan")))) {
    // The initial baseline has no parent plan to repair. Replaying it would
    // incur the same evaluation cost without changing the rejected request.
    return stopCampaign({
      campaignDir: input.campaignDir, spec: input.spec, state: input.state,
      status: "failed", reason: "candidate_evaluation_failed_without_repair_plan", classification: "candidate",
    });
  }

  const repairIteration = Math.max(
    input.iteration,
    input.state.executionIteration ?? 0,
    input.state.repairOf?.repairIteration ?? 0,
  ) + 1;
  const cursorIteration = input.state.repairOf?.repairIteration ?? planIteration;

  const baseCandidate = node.parentCandidateId
    ? autonomousCandidateFromGraph(replay.graph, node.parentCandidateId)
    : input.state.currentCandidate;
  const failureContent = {
    schemaVersion: "pi-autonomous-rsi-repair-failure.v1" as const,
    campaignId: input.spec.campaignId,
    iteration: input.iteration,
    stage: "evaluate" as const,
    candidate: input.state.currentCandidate,
    failureClass: "candidate" as const,
    repairInstruction: "repair_evaluation_failure_then_reverify" as const,
    summary: "The evaluator rejected this candidate. Inspect the bound evaluator failure and repair the candidate-owned serialization while preserving the complete host-validated board, evidence-derived fields, and all fixed mapping/privacy invariants. In particular, if the provider reports max_tokens_exceeded or a context-window overflow, shrink the Jev request context; if it reports a score inconsistency, keep public audit scores evidence-derived and calibrated ranking scores internal.",
  };
  const failureArtifact = withAutonomousCanonicalHash(failureContent);
  const failurePath = join(stageRoot(input.campaignDir, input.iteration, "evaluate"), "repair-failure.json");
  await writeOrVerifyJson(failurePath, failureArtifact, "evaluate repair failure");
  const failureBinding = {
    relativePath: relativeCampaignPath(input.campaignDir, failurePath),
    canonicalHash: failureArtifact.canonicalHash,
  };
  const next = withAutonomousCanonicalHash({
    ...input.state,
    // Keep the public cursor at the Develop round that produced the failed
    // candidate. `repairIteration` is the separate append-only storage epoch.
    nextIteration: cursorIteration,
    nextStage: "develop" as const,
    executionIteration: repairIteration,
    currentCandidate: baseCandidate,
    repairOf: {
      failedIteration: input.iteration,
      planIteration,
      repairIteration,
      failedCandidate: input.state.currentCandidate,
      failureStage: "evaluate" as const,
      failureArtifact: failureBinding,
    },
    repairAttempts: repairAttempts + 1,
    attempts: {},
    lastError: "candidate evaluation failed artifact validation; automatic Develop repair scheduled",
    lastFailureClass: "candidate" as const,
    canonicalHash: undefined,
  });
  await writeJsonAtomic(statePath(input.campaignDir), next);
  return next;
}

/**
 * A worker can finish and persist its output immediately before the controller
 * is interrupted. Promote only a fully validated completed/stop artifact; this
 * makes resume idempotent and avoids rerunning an expensive protein evaluation.
 */
async function recoverCompletedAttempt(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
  stageInput: AutonomousRsiStageInput;
  iteration: number;
  stage: AutonomousRsiStage;
  attempts: readonly number[];
  resultPath: string;
}): Promise<{ result: AutonomousRsiStageOutput; attempt: number; receipt: AutonomousRsiRecoveryReceipt } | undefined> {
  if (await exists(input.resultPath)) return undefined;
  for (const attempt of input.attempts) {
    const sourceAttemptPath = join(attemptRoot(input.campaignDir, input.iteration, input.stage, attempt), "output.json");
    if (!(await exists(sourceAttemptPath))) continue;
    let result: AutonomousRsiStageOutput;
    try {
      result = assertAutonomousStageOutput(await readJson(sourceAttemptPath), {
        campaignId: input.spec.campaignId,
        iteration: input.iteration,
        stage: input.stage,
        spec: input.spec,
        candidate: input.state.currentCandidate,
        ...(input.stageInput.selectedBaseCandidate ? { baseCandidate: input.stageInput.selectedBaseCandidate } : {}),
      });
      if (result.status !== "completed" && result.status !== "stop") continue;
      await validateCandidateGraphResult({
        campaignDir: input.campaignDir,
        spec: input.spec,
        currentCandidate: input.state.currentCandidate,
        output: result,
      });
    } catch {
      // An incomplete or malformed attempt is not promoted; normal bounded
      // retry handling below remains responsible for it.
      continue;
    }
    await writeOrVerifyJson(input.resultPath, result, `${input.stage} recovered result`);
    const receiptContent = {
      schemaVersion: "pi-autonomous-rsi-recovery.v1" as const,
      iteration: input.iteration,
      stage: input.stage,
      attempt,
      inputPath: relativeCampaignPath(input.campaignDir, stageInputPath(input.campaignDir, input.iteration, input.stage)),
      inputHash: input.stageInput.canonicalHash,
      sourceAttemptPath: relativeCampaignPath(input.campaignDir, sourceAttemptPath),
      sourceOutputHash: result.canonicalHash,
      resultPath: relativeCampaignPath(input.campaignDir, input.resultPath),
      resultHash: result.canonicalHash,
      classification: "framework" as const,
      reason: "worker_output_promoted_after_controller_interruption" as const,
      recoveredAt: new Date().toISOString(),
    };
    const receipt = withAutonomousCanonicalHash(receiptContent) as AutonomousRsiRecoveryReceipt;
    await writeOrVerifyJson(recoveryReceiptPath(input.campaignDir, input.iteration, input.stage, attempt), receipt, `${input.stage} recovery receipt`);
    return { result, attempt, receipt };
  }
  return undefined;
}

/** Infrastructure/worker faults are resumable interruptions, not RSI terminals. */
async function pauseAfterStageFailure(input: {
  campaignDir: string;
  state: AutonomousRsiState;
  reason: string;
  classification: AutonomousRsiFailureClass;
}): Promise<never> {
  // Keep the same cursor and plan. An explicit restart can retry this stage
  // without reopening a terminal failure or changing any prior artifacts.
  const lastError = (`${input.state.nextStage} attempt limit reached. Checkpoint saved. `
    + `Review the failure and repeat the start command to resume. ${input.reason}`).slice(0, 4000);
  const next = withAutonomousCanonicalHash({
    ...input.state,
    lastError,
    lastFailureClass: input.classification,
    canonicalHash: undefined,
  });
  await writeJsonAtomic(statePath(input.campaignDir), next);
  throw new Error(lastError);
}

function outputCandidate(output: AutonomousRsiStageOutput): AutonomousRsiCandidate {
  return assertAutonomousCandidate(output.payload.candidate, `${output.stage}.payload.candidate`);
}

async function stopCampaign(input: {
  campaignDir: string;
  spec: AutonomousRsiSpec;
  state: AutonomousRsiState;
  status: "stopped" | "completed" | "failed";
  reason: string;
  classification?: AutonomousRsiFailureClass;
}): Promise<AutonomousRsiState> {
  const handoff = await writeFormalHandoff(input);
  const next = withAutonomousCanonicalHash({
    ...input.state,
    status: input.status,
    stopReason: input.reason,
    handoffHash: handoff.canonicalHash,
    lastError: input.status === "failed" ? input.reason : null,
    lastFailureClass: input.classification ?? input.state.lastFailureClass ?? null,
    canonicalHash: undefined,
  }) as unknown as AutonomousRsiState;
  await writeJsonAtomic(statePath(input.campaignDir), next);
  if (input.spec.experiment && input.status !== "failed") {
    const replay = await replayCandidateGraph({ campaignDir: input.campaignDir, spec: input.spec, state: next });
    const validUpdateCount = experimentValidUpdateCount(replay.graph, input.spec);
    if (input.spec.experiment.phase === "pilot" || validUpdateCount >= input.spec.experiment.budget.targetValidUpdates) {
      const finalCandidate = next.bestMetric?.candidate ?? next.currentCandidate;
      if (!finalCandidate.sourceCommit || !next.eventHeadHash) throw new Error("instrumented campaign freeze requires commit/event bindings");
      await freezeLoopExperiment({
        campaignDir: input.campaignDir, manifest: input.spec.experiment,
        finalCandidate: finalCandidate as import("../../experiment/contracts.js").CandidateBinding,
        selectionRule: input.spec.objective.metricId === "context_compression_mean_input_tokens"
          ? "promote only when development mean Fmax is unchanged-or-higher than the current promoted candidate and mean semantic-judge context input tokens are strictly lower; rejected candidates remain history-only"
          : "highest development primary metric; deterministic candidate identity tie-break",
        validUpdateCount, patchAttemptCount: next.events.filter((entry) => entry.stage === "verify").length,
        evaluatorCallCount: next.events.filter((entry) => entry.stage === "evaluate").length,
        eventHeadHash: next.eventHeadHash,
      });
    }
  }
  return next;
}

export async function runAutonomousRsiCampaign(input: {
  campaignDir: string;
  projectRoot: string;
  maxTransitions?: number;
  runner?: AutonomousRsiWorkerRunner;
}): Promise<AutonomousRsiRunResult> {
  const projectRoot = resolve(input.projectRoot);
  const loaded = await loadCampaign(input.campaignDir);
  let { state } = loaded;
  const { campaignDir, spec } = loaded;
  const maximum = input.maxTransitions ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(maximum) || maximum < 1) throw new Error("maxTransitions must be a positive integer");
  const runner = input.runner ?? runAutonomousRsiWorker;
  if (state.status === "running" && state.handoffHash === null) {
    await archiveStaleFormalHandoff(campaignDir);
  }
  if (!(await exists(candidateGraphPath(campaignDir)))) {
    await replayCandidateGraph({ campaignDir, spec, state });
  }
  if (["stopped", "completed"].includes(state.status)) return { state, transitions: 0 };
  if (state.status === "failed") {
    if (process.env.PI_AUTONOMOUS_RSI_RESUME_FAILED !== "1") return { state, transitions: 0 };
    // Explicit operator-authorized recovery: the failed stage's append-only
    // receipts remain intact, while the controller reopens the recorded next
    // stage using the already completed evaluation artifacts.
    state = withAutonomousCanonicalHash({ ...state, status: "running" as const, stopReason: null, handoffHash: null, lastError: null, attempts: {}, canonicalHash: undefined });
    await writeJsonAtomic(statePath(campaignDir), state);
  }
  let transitions = 0;
  // A fresh invocation gets a bounded retry allowance for each stage. Existing
  // receipts count towards the next directory number, never this allowance.
  const launches = new Map<string, number>();
  if (state.status === "initialized") {
    state = withAutonomousCanonicalHash({ ...state, status: "running" as const, canonicalHash: undefined });
    await writeJsonAtomic(statePath(campaignDir), state);
  }
  while (transitions < maximum && state.status === "running") {
    const stage = state.nextStage;
    const iteration = state.executionIteration
      ?? state.repairOf?.repairIteration
      ?? state.nextIteration;
    const inputPath = stageInputPath(campaignDir, iteration, stage);
    const stageInput = await buildStageInput({ campaignDir, spec, state });
    await writeOrVerifyJson(inputPath, stageInput, `${stage} input`);
    const frozenEvent = state.events.at(-1);
    const stageEventAlreadyRecorded = frozenEvent?.iteration === iteration && frozenEvent.stage === stage;
    let result: AutonomousRsiStageOutput;
    const attempts = await listAttemptNumbers({ campaignDir, iteration, stage });
    let attempt = Math.max(state.attempts[stage] ?? 0, attempts[0] ?? 0);
    const resultPath = stageResultPath(campaignDir, iteration, stage);
    const recovered = await recoverCompletedAttempt({
      attempts,
      campaignDir,
      spec,
      state,
      stageInput,
      iteration,
      stage,
      resultPath,
    });
    if (recovered) {
      result = recovered.result;
      attempt = recovered.attempt;
      state = withAutonomousCanonicalHash({
        ...state,
        lastError: null,
        lastFailureClass: "framework",
        recoveryReceipts: [...(state.recoveryReceipts ?? []), recovered.receipt],
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
    }
    // An interruption can occur after the worker wrote a rejection but before
    // the controller routed it to Develop. Valid completed outputs take priority.
    if (stage === "evaluate" && attempt > 0 && !(await exists(resultPath))) {
      const previous = attemptRoot(campaignDir, iteration, stage, attempt);
      const outputPath = join(previous, "output.json");
      let reason: string | undefined;
      if (await exists(outputPath)) {
        try {
          const failure = assertAutonomousStageOutput(await readJson(outputPath), {
            campaignId: spec.campaignId, iteration, stage, spec, candidate: state.currentCandidate,
          });
          if (failure.status === "retryable_failure" || failure.status === "fatal_failure") reason = failure.summary;
        } catch {
          // An incomplete or unbound output is not evidence of a candidate defect.
        }
      }
      if (!(reason && isPolicyViolation(reason))
        && await evaluateFailureIsCandidate({ campaignDir, stderrPath: join(previous, "stderr.log"), reason })) {
        state = await scheduleEvaluateCandidateRepair({ campaignDir, spec, state, iteration });
        continue;
      }
    }
    if (await exists(resultPath)) {
      result = assertAutonomousStageOutput(await readJson(resultPath), {
        campaignId: spec.campaignId,
        iteration,
        stage,
        spec,
        candidate: state.currentCandidate,
        ...(stageInput.selectedBaseCandidate ? { baseCandidate: stageInput.selectedBaseCandidate } : {}),
      });
      if (!stageEventAlreadyRecorded) {
        await validateCandidateGraphResult({ campaignDir, spec, currentCandidate: state.currentCandidate, output: result });
      }
    } else {
      if (!Number.isSafeInteger(attempt + 1)) throw new Error("stage attempt number exhausted");
      attempt += 1;
      const launchCount = (launches.get(inputPath) ?? 0) + 1;
      launches.set(inputPath, launchCount);
      state = withAutonomousCanonicalHash({
        ...state,
        attempts: { ...state.attempts, [stage]: attempt },
        lastError: null,
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
      const attemptDir = attemptRoot(campaignDir, iteration, stage, attempt);
      await mkdir(attemptDir, { recursive: true, mode: 0o700 });
      const request: AutonomousRsiWorkerRequest = {
        campaignDir,
        projectRoot,
        iteration,
        stage,
        attempt,
        inputPath,
        outputPath: join(attemptDir, "output.json"),
        stdoutPath: join(attemptDir, "stdout.log"),
        stderrPath: join(attemptDir, "stderr.log"),
        worker: spec.workers[stage],
      };
      const resourceStartedAt = new Date().toISOString();
      const resourceStartedMs = Date.now();
      const exitCode = await runner(request);
      const recordResource = async (status: "completed" | "retryable_failure" | "fatal_failure" | "invalid_candidate", output?: AutonomousRsiStageOutput, errorClass?: string): Promise<void> => {
        if (!spec.experiment) return;
        await recordLoopResource({
          campaignDir, manifest: spec.experiment,
          updateIndex: stage === "evaluate" ? Math.max(0, iteration - 1) : iteration,
          patchAttempt: stage === "evaluate" ? Math.max(0, iteration - 1) : iteration,
          stage, attempt, startedAt: resourceStartedAt, finishedAt: new Date().toISOString(),
          wallClockMs: Date.now() - resourceStartedMs, exitCode, status, output,
          stdoutPath: request.stdoutPath, stderrPath: request.stderrPath, errorClass: errorClass ?? null,
        });
      };
      const handleAttemptFailure = async (
        message: string,
        errorClass: string,
        output?: AutonomousRsiStageOutput,
      ): Promise<AutonomousRsiState> => {
        const classification = failureClass({ stage, reason: message, output });
        const fatal = output?.status === "fatal_failure";
        const candidateFailure = stage === "evaluate" && classification !== "policy"
          && await evaluateFailureIsCandidate({ campaignDir, stderrPath: request.stderrPath, reason: message });
        if (candidateFailure) {
          // A deterministic rejection cannot improve by rescoring the same
          // commit. Reserve the stage retry allowance for transient failures.
          await recordResource("invalid_candidate", output, "candidate_evaluation_artifact_validation");
          return scheduleEvaluateCandidateRepair({ campaignDir, spec, state, iteration });
        }
        await recordResource(fatal ? "fatal_failure" : "retryable_failure", output,
          fatal && classification === "policy" ? "policy_violation" : errorClass);
        if (fatal || classification === "policy") {
          return stopCampaign({ campaignDir, spec, state, status: "failed", reason: `${stage}: ${message}`, classification });
        }
        if (launchCount >= spec.budget.maxStageAttempts) {
          return pauseAfterStageFailure({ campaignDir, state, reason: message, classification });
        }
        const next = withAutonomousCanonicalHash({ ...state, lastError: message.slice(0, 4000), lastFailureClass: classification, canonicalHash: undefined });
        await writeJsonAtomic(statePath(campaignDir), next);
        return next;
      };
      if (exitCode !== 0 || !(await exists(request.outputPath))) {
        let message = `${stage} attempt ${attempt} failed with exit code ${exitCode}${await exists(request.outputPath) ? "" : " and no output"}`;
        // Report only known failure categories. Never copy worker logs to state.
        const stderr = await readFile(request.stderrPath, "utf8").catch(() => "");
        if (stage === "develop" && stderr.includes("candidate produced no changed paths")) {
          message += ". The candidate contained no code changes.";
        } else if (stderr.includes("worker watchdog timed out")) {
          message += ". The worker exceeded its time limit.";
        }
        state = await handleAttemptFailure(message, "worker_process_failure");
        continue;
      }
      try {
        result = assertAutonomousStageOutput(await readJson(request.outputPath), {
          campaignId: spec.campaignId,
          iteration,
          stage,
          spec,
          candidate: state.currentCandidate,
          ...(stageInput.selectedBaseCandidate ? { baseCandidate: stageInput.selectedBaseCandidate } : {}),
        });
        await validateCandidateGraphResult({ campaignDir, spec, currentCandidate: state.currentCandidate, output: result });
      } catch (error) {
        const message = `${stage} attempt ${attempt} returned invalid output: ${error instanceof Error ? error.message : String(error)}`;
        state = await handleAttemptFailure(message, "invalid_stage_output");
        continue;
      }
      if (result.status === "retryable_failure") {
        state = await handleAttemptFailure(`${stage} requested retry: ${result.summary}`, "worker_requested_retry", result);
        continue;
      }
      if (result.status === "fatal_failure") {
        state = await handleAttemptFailure(result.summary, "worker_reported_fatal", result);
        continue;
      }
      await recordResource(stage === "verify" && result.payload.passed !== true ? "invalid_candidate" : "completed", result, stage === "verify" && result.payload.passed !== true ? "candidate_verification_failed" : undefined);
      await writeOrVerifyJson(resultPath, result, `${stage} result`);
    }
    const lastEvent = state.events.at(-1);
    const eventAlreadyRecorded = lastEvent?.iteration === iteration && lastEvent.stage === stage;
    if (eventAlreadyRecorded) {
      if (lastEvent.inputHash !== stageInput.canonicalHash || lastEvent.outputHash !== result.canonicalHash) {
        throw new Error(`recorded ${stage} event does not match the resumable artifacts`);
      }
      attempt = lastEvent.attempt;
    } else {
      if (state.events.some((event) => event.iteration === iteration && event.stage === stage)) {
        throw new Error(`state cursor moved backwards to already-recorded ${stage} stage`);
      }
      const appended = appendEvent({ state, iteration, stage, attempt: Math.max(attempt, 1), campaignDir, inputPath, stageInput, outputPath: resultPath, output: result });
      state = withAutonomousCanonicalHash({
        ...state,
        events: appended.events,
        eventHeadHash: appended.head,
        attempts: {},
        lastError: null,
        lastFailureClass: null,
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
    }
    const replayAfterEvent = await replayCandidateGraph({ campaignDir, spec, state });
    if (spec.experiment && !eventAlreadyRecorded && stage === "evaluate") {
      if (!state.currentCandidate.sourceCommit) throw new Error("instrumented evaluation requires a commit-bound candidate");
      const node = replayAfterEvent.graph.nodes.find((entry) => entry.candidate.candidateId === state.currentCandidate.candidateId);
      if (!node?.evaluation) throw new Error("instrumented evaluation is absent from the replayed candidate graph");
      const parent = node.parentCandidateId ? replayAfterEvent.graph.nodes.find((entry) => entry.candidate.candidateId === node.parentCandidateId) ?? null : null;
      const root = replayAfterEvent.graph.nodes.find((entry) => entry.candidate.candidateId === replayAfterEvent.graph.rootCandidateId) ?? null;
      const initialValue = root?.evaluation?.value ?? node.evaluation.value;
      await recordLoopEvaluation({
        campaignDir, manifest: spec.experiment, repositoryRoot: projectRoot,
        updateIndex: node.parentCandidateId === null ? 0 : experimentValidUpdateCount(replayAfterEvent.graph, spec),
        evaluatorCallIndex: state.events.filter((entry) => entry.stage === "evaluate").length,
        candidate: state.currentCandidate as import("../../experiment/contracts.js").CandidateBinding,
        parentCandidateId: node.parentCandidateId, parentCommit: parent?.candidate.sourceCommit ?? null, output: result,
        deltaFromParent: node.evaluation.deltaFromParent, deltaFromInitial: node.evaluation.value - initialValue,
        deltaFromBestBefore: node.evaluation.deltaFromBestBefore,
        decision: node.evaluation.outcome === "initial" ? "initial" : node.evaluation.outcome === "improved" ? "promote" : "retain_parent",
      });
    }
    if (spec.experiment && !eventAlreadyRecorded && stage === "plan") {
      if (!state.currentCandidate.sourceCommit) throw new Error("instrumented plan requires a commit-bound current candidate");
      const baseCandidate = stageInput.selectedBaseCandidate ?? state.currentCandidate;
      if (!baseCandidate.sourceCommit) throw new Error("instrumented plan requires a commit-bound base candidate");
      const evaluateOutput = assertAutonomousStageOutput(await readJson(stageResultPath(campaignDir, iteration, "evaluate")), { campaignId: spec.campaignId, iteration, stage: "evaluate", spec, candidate: state.currentCandidate, baseCandidate });
      const diagnosisOutput = assertAutonomousStageOutput(await readJson(stageResultPath(campaignDir, iteration, "diagnose")), { campaignId: spec.campaignId, iteration, stage: "diagnose", spec, candidate: state.currentCandidate, baseCandidate });
      let historyRecordCount = 0;
      let matchedHistoryHash: string | null = null;
      if (stageInput.historyContext) {
        const historyValue = assertAutonomousHistoryContext(await readJson(join(campaignDir, stageInput.historyContext.relativePath)) as AutonomousRsiHistoryContext, spec);
        historyRecordCount = historyValue.explorationRecords.length + historyValue.knowledgeCards.length + historyValue.candidateTree.length;
      }
      if (spec.experiment.historyPolicy === "shuffled") {
        const shuffled = canonicalRecord(await readJson(join(campaignDir, "experiment", "shuffled-history.json")), "shuffled history artifact");
        matchedHistoryHash = String(shuffled.canonicalHash);
      }
      await recordLoopPrecommit({
        campaignDir, manifest: spec.experiment,
        updateIndex: experimentValidUpdateCount(replayAfterEvent.graph, spec) + 1,
        patchAttempt: state.events.filter((entry) => entry.stage === "verify").length + 1,
        currentCandidate: state.currentCandidate as import("../../experiment/contracts.js").CandidateBinding,
        baseCandidate: baseCandidate as import("../../experiment/contracts.js").CandidateBinding,
        evaluateOutput, diagnosisOutput, planOutput: result,
        historyContextHash: stageInput.historyContext?.canonicalHash ?? null,
        historyRecordCount, matchedHistoryHash,
      });
    }
    transitions += 1;
    if (result.status === "stop") {
      state = await stopCampaign({ campaignDir, spec, state, status: "stopped", reason: `${stage}: ${result.summary}` });
      break;
    }
    if (stage === "diagnose" && typeof result.payload.stopReason === "string") {
      state = await stopCampaign({ campaignDir, spec, state, status: "stopped", reason: "reflection_stop" });
      break;
    }
    if (stage === "evaluate") {
      const value = evaluationMetric(result);
      const first = state.bestMetric === null;
      const improved = first || metricImproved(spec.objective.direction, state.bestMetric!.value, value, spec.objective.minimumImprovement);
      const bestMetric = improved
        ? { metricId: spec.objective.metricId, value, iteration, candidate: state.currentCandidate }
        : state.bestMetric;
      const plateauRounds = improved ? 0 : state.plateauRounds + 1;
      state = withAutonomousCanonicalHash({ ...state, bestMetric, plateauRounds, canonicalHash: undefined });
      const experimentValidUpdates = experimentValidUpdateCount(replayAfterEvent.graph, spec);
      const evaluatorCalls = state.events.filter((entry) => entry.stage === "evaluate").length;
      if (result.payload.decision === "stop" && (!spec.experiment || spec.experiment.stopping.allowEvaluatorStop)) {
        state = await stopCampaign({ campaignDir, spec, state, status: "stopped", reason: "evaluator_stop" });
        break;
      }
      if (spec.experiment && experimentValidUpdates >= spec.experiment.budget.targetValidUpdates) {
        state = await stopCampaign({ campaignDir, spec, state, status: "completed", reason: "target_valid_updates_complete" });
        break;
      }
      if (spec.experiment && evaluatorCalls >= spec.experiment.budget.maxEvaluatorCalls) {
        state = await stopCampaign({ campaignDir, spec, state, status: "failed", reason: "evaluator_call_budget_exhausted_before_target" });
        break;
      }
      // Count logical rounds against the iteration budget. A single round
      // can span multiple storage epochs when a candidate needs repair.
      if (!spec.experiment && state.nextIteration >= spec.budget.maxIterations) {
        state = await stopCampaign({ campaignDir, spec, state, status: "completed", reason: "iteration_budget_complete" });
        break;
      }
      if ((!spec.experiment || spec.experiment.stopping.allowPlateauStop) && !first && plateauRounds >= spec.objective.plateauPatience) {
        state = await stopCampaign({ campaignDir, spec, state, status: "completed", reason: "objective_plateau" });
        break;
      }
    }
    if (stage === "evaluate"
      && state.repairOf?.failureStage === "evaluate"
      && state.repairOf.repairIteration === iteration) {
      // The repaired candidate has now passed its re-evaluation. Close the
      // repair epoch, return the public cursor to the failed logical round,
      // and allocate a fresh storage epoch for that round's next Develop
      // cycle.  The two numbers must not be conflated: the failed round was
      // logically `failedIteration`, while `iteration` is only the
      // append-only repair storage epoch.
      const repair = state.repairOf;
      const nextExecutionIteration = iteration + 1;
      await materializeStageResultEpoch({
        campaignDir,
        spec,
        sourceIteration: iteration,
        targetIteration: nextExecutionIteration,
        stage: "evaluate",
        candidate: state.currentCandidate,
      });
      state = withAutonomousCanonicalHash({
        ...state,
        nextIteration: repair.failedIteration,
        executionIteration: nextExecutionIteration,
        repairOf: undefined,
        repairAttempts: 0,
        lastError: null,
        lastFailureClass: null,
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
    }
    const following = nextStage(stage);
    if (following) {
      state = withAutonomousCanonicalHash({ ...state, nextStage: following, canonicalHash: undefined });
      await writeJsonAtomic(statePath(campaignDir), state);
      continue;
    }
    const verification = result;
    const baseCandidate = stageInput.selectedBaseCandidate ?? state.currentCandidate;
    const developed = assertAutonomousStageOutput(await readJson(stageResultPath(campaignDir, iteration, "develop")), {
      campaignId: spec.campaignId,
      iteration,
      stage: "develop",
      spec,
      candidate: state.currentCandidate,
      baseCandidate,
    });
    const developedCandidate = outputCandidate(developed);
    const verifiedCandidate = outputCandidate(verification);
    if (developedCandidate.candidateId !== verifiedCandidate.candidateId
      || developedCandidate.artifactHash !== verifiedCandidate.artifactHash) {
      state = await stopCampaign({ campaignDir, spec, state, status: "failed", reason: "verification_candidate_binding_mismatch" });
      break;
    }
    if (verification.payload.passed !== true) {
      // A failed software verification is a candidate defect. Preserve the
      // failed candidate and its verification artifact, then give the same
      // plan back to Develop with an explicit repair context. Every worker
      // type follows this path; a worker implementation must not be able to
      // change whether the controller retries a repair or silently skips it.
      const patchAttempts = state.events.filter((entry) => entry.stage === "verify").length;
      if (spec.experiment && patchAttempts >= spec.experiment.budget.maxPatchAttempts) {
        state = await stopCampaign({ campaignDir, spec, state, status: "failed", reason: "patch_attempt_budget_exhausted_before_target" });
        break;
      }
      const repairAttempts = state.repairAttempts ?? 0;
      const repairBudget = spec.experiment?.budget.maxPatchAttempts ?? spec.budget.maxStageAttempts;
      if (repairAttempts >= repairBudget) {
        state = await stopCampaign({ campaignDir, spec, state, status: spec.experiment ? "failed" : "stopped", reason: "candidate_verification_failed" });
        break;
      }
      const failedCandidate = developedCandidate;
      const failedVerifyPath = stageResultPath(campaignDir, iteration, "verify");
      const failedVerifyBinding = { relativePath: relativeCampaignPath(campaignDir, failedVerifyPath), canonicalHash: verification.canonicalHash };
      const previousRepairIteration = state.repairOf?.repairIteration;
      // A normal round may already have a public logical cursor mapped to a
      // later append-only execution epoch. Keep that logical cursor while
      // routing a failed Verify back to its nearest Develop. Only a first
      // failure without such a mapping needs a fresh public repair label.
      const repairCursorIteration = previousRepairIteration
        ?? (state.executionIteration !== state.nextIteration ? state.nextIteration : iteration + 1);
      state = withAutonomousCanonicalHash({
        ...state,
        nextIteration: repairCursorIteration,
        nextStage: "develop" as const,
        executionIteration: iteration + 1,
        currentCandidate: baseCandidate,
        repairOf: {
          failedIteration: iteration,
          planIteration: state.repairOf?.planIteration ?? (state.repairOf?.failedIteration ?? iteration),
          ...(previousRepairIteration !== undefined ? { repairIteration: iteration + 1 } : {}),
          failedCandidate,
          failureStage: "verify" as const,
          failureArtifact: failedVerifyBinding,
        },
        repairAttempts: repairAttempts + 1,
        lastError: "candidate verification failed; automatic bounded repair scheduled",
        lastFailureClass: "candidate" as const,
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
      continue;
    }
    if (state.repairOf) {
      const repairedCandidate = outputCandidate(verification);
      const repair = state.repairOf;
      if (repair.failureStage === "evaluate") {
        state = withAutonomousCanonicalHash({
          ...state,
          // Re-open the failed logical Evaluate round. The repair epoch stays
          // bound so the re-evaluation is written beside, rather than over,
          // the original failed attempt.
          nextIteration: repair.failedIteration,
          nextStage: "evaluate" as const,
          executionIteration: iteration,
          currentCandidate: repairedCandidate,
          repairOf: repair,
          lastError: null,
          lastFailureClass: null,
          canonicalHash: undefined,
        });
        await writeJsonAtomic(statePath(campaignDir), state);
        continue;
      }
      state = withAutonomousCanonicalHash({
        ...state,
        nextIteration: state.nextIteration + 1,
        nextStage: "evaluate" as const,
        executionIteration: iteration + 1,
        currentCandidate: repairedCandidate,
        repairOf: undefined,
        // A successful repair closes this repair chain. Do not let a prior
        // candidate's failed attempts consume the next candidate's budget.
        repairAttempts: 0,
        lastError: null,
        canonicalHash: undefined,
      });
      await writeJsonAtomic(statePath(campaignDir), state);
      continue;
    }
    const knowledge = await writeKnowledgeEntry({
      campaignDir,
      spec,
      iteration,
      evaluatedCandidate: state.currentCandidate,
      baseCandidate,
      nextCandidate: verifiedCandidate,
    });
    state = withAutonomousCanonicalHash({
      ...state,
      nextIteration: state.nextIteration + 1,
      nextStage: "evaluate" as const,
      executionIteration: iteration + 1,
      currentCandidate: verifiedCandidate,
      knowledgeHeadHash: knowledge.headEntryHash,
      canonicalHash: undefined,
    });
    await writeJsonAtomic(statePath(campaignDir), state);
  }
  return { state, transitions };
}

export async function autonomousRsiCampaignStatus(campaignDir: string): Promise<Record<string, unknown>> {
  const loaded = await loadCampaign(campaignDir);
  const replay = await replayCandidateGraph(loaded);
  const executionIteration = loaded.state.executionIteration
    ?? loaded.state.repairOf?.repairIteration
    ?? loaded.state.nextIteration;
  const selectedBaseCandidate = selectedBaseForIteration(replay.graph, executionIteration);
  let activeCandidate = loaded.state.currentCandidate;
  if (loaded.state.nextStage === "verify") {
    const developed = assertAutonomousStageOutput(
      await readJson(stageResultPath(
        loaded.campaignDir,
        executionIteration,
        "develop",
      )),
      {
        campaignId: loaded.spec.campaignId,
        iteration: executionIteration,
        stage: "develop",
        spec: loaded.spec,
        candidate: loaded.state.currentCandidate,
        ...(selectedBaseCandidate ? { baseCandidate: selectedBaseCandidate } : {}),
      },
    );
    activeCandidate = outputCandidate(developed);
  }
  return {
    schemaVersion: loaded.state.schemaVersion,
    campaignId: loaded.state.campaignId,
    status: loaded.state.status,
    nextIteration: loaded.state.nextIteration,
    nextStage: loaded.state.nextStage,
    executionIteration,
    repairExecutionIteration: loaded.state.repairOf?.repairIteration ?? null,
    lifecycle: projectAutonomousRsiCandidateLifecycle(
      loaded.state,
      activeCandidate,
    ),
    currentCandidate: loaded.state.currentCandidate,
    bestMetric: loaded.state.bestMetric,
    candidateGraph: {
      canonicalHash: replay.graph.canonicalHash,
      nodeCount: replay.graph.nodes.length,
      rootCandidateId: replay.graph.rootCandidateId,
      latestEvaluatedCandidateId: replay.graph.latestEvaluatedCandidateId,
      bestCandidateId: replay.graph.bestCandidateId,
      selectedBaseCandidateId: replay.graph.selectedBaseCandidateId,
      edges: replay.graph.nodes
        .filter((node) => node.parentCandidateId !== null)
        .map((node) => ({ parentCandidateId: node.parentCandidateId, candidateId: node.candidate.candidateId })),
    },
    plateauRounds: loaded.state.plateauRounds,
    eventCount: loaded.state.events.length,
    eventHeadHash: loaded.state.eventHeadHash,
    knowledgeHeadHash: loaded.state.knowledgeHeadHash,
    stopReason: loaded.state.stopReason,
    handoffHash: loaded.state.handoffHash,
    lastError: loaded.state.lastError,
    lastFailureClass: loaded.state.lastFailureClass ?? null,
    recoveryCount: loaded.state.recoveryReceipts?.length ?? 0,
  };
}

export async function verifyAutonomousRsiCampaign(campaignDirInput: string): Promise<{
  valid: true;
  campaignId: string;
  status: string;
  eventCount: number;
  knowledgeEntryCount: number;
  eventHeadHash: string | null;
  knowledgeHeadHash: string | null;
}> {
  const loaded = await loadCampaign(campaignDirInput);
  const { campaignDir, spec, state } = loaded;
  const storedGraph = await exists(candidateGraphPath(campaignDir))
    ? assertAutonomousCandidateGraph(
      await readJson(candidateGraphPath(campaignDir)) as AutonomousRsiCandidateGraph,
      spec,
    )
    : null;
  const replay = await replayCandidateGraph(loaded);
  if (storedGraph !== null && canonicalJson(storedGraph) !== canonicalJson(replay.graph)) {
    throw new Error("stored autonomous candidate graph differs from deterministic event replay");
  }
  for (const event of state.events) {
    const inputValue = canonicalRecord(await readJson(join(campaignDir, event.inputPath)), `event ${event.sequence} input`);
    const outputValue = canonicalRecord(await readJson(join(campaignDir, event.outputPath)), `event ${event.sequence} output`);
    if (inputValue.canonicalHash !== event.inputHash || outputValue.canonicalHash !== event.outputHash) {
      throw new Error(`event ${event.sequence} artifact hash mismatch`);
    }
    const historyBinding = inputValue.historyContext as Record<string, unknown> | undefined;
    if (historyBinding) {
      const history = assertAutonomousHistoryContext(
        await readJson(join(campaignDir, String(historyBinding.relativePath))) as AutonomousRsiHistoryContext,
        spec,
      );
      if (history.canonicalHash !== historyBinding.canonicalHash) {
        throw new Error(`event ${event.sequence} history context binding mismatch`);
      }
    }
  }
  for (const [index, receipt] of (state.recoveryReceipts ?? []).entries()) {
    const storedReceipt = canonicalRecord(
      await readJson(recoveryReceiptPath(campaignDir, receipt.iteration, receipt.stage, receipt.attempt)),
      `recovery receipt ${index + 1}`,
    );
    if (canonicalJson(storedReceipt) !== canonicalJson(receipt)) {
      throw new Error(`recovery receipt ${index + 1} differs from the state ledger`);
    }
    const source = canonicalRecord(await readJson(join(campaignDir, receipt.sourceAttemptPath)), `recovery receipt ${index + 1} source output`);
    const promoted = canonicalRecord(await readJson(join(campaignDir, receipt.resultPath)), `recovery receipt ${index + 1} result`);
    if (source.canonicalHash !== receipt.sourceOutputHash || promoted.canonicalHash !== receipt.resultHash) {
      throw new Error(`recovery receipt ${index + 1} artifact hash mismatch`);
    }
  }
  const index = canonicalRecord(await readJson(knowledgeIndexPath(campaignDir)), "autonomous knowledge index") as unknown as AutonomousRsiKnowledgeIndex;
  if (index.campaignId !== spec.campaignId || index.specHash !== spec.canonicalHash || !Array.isArray(index.entries)) {
    throw new Error("autonomous knowledge index does not bind the campaign");
  }
  let prior: string | null = null;
  let previousIteration = 0;
  for (const [offset, entry] of index.entries.entries()) {
    const { entryHash, ...content } = entry;
    if (entry.schemaVersion !== "pi-autonomous-rsi-knowledge-entry.v1"
      || entry.iteration <= previousIteration
      || entry.previousEntryHash !== prior
      || entryHash !== hashCanonical(content)) {
      throw new Error(`knowledge entry ${offset + 1} chain is invalid`);
    }
    assertAutonomousCandidate(entry.evaluatedCandidate, `knowledge entry ${offset + 1} evaluatedCandidate`);
    assertAutonomousCandidate(entry.nextCandidate, `knowledge entry ${offset + 1} nextCandidate`);
    for (const stage of AUTONOMOUS_RSI_STAGES) {
      if (!/^[a-f0-9]{64}$/.test(entry.stageHashes[stage] ?? "")) {
        throw new Error(`knowledge entry ${offset + 1} has an invalid ${stage} hash`);
      }
      const result = canonicalRecord(
        await readJson(stageResultPath(campaignDir, entry.iteration, stage)),
        `knowledge entry ${offset + 1} ${stage} result`,
      );
      if (result.canonicalHash !== entry.stageHashes[stage]) {
        throw new Error(`knowledge entry ${offset + 1} ${stage} result hash mismatch`);
      }
    }
    const rawFile = await readJson(join(campaignDir, "knowledge", "iterations", `${iterationName(entry.iteration)}.json`));
    if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) {
      throw new Error(`knowledge entry ${offset + 1} file is not an object`);
    }
    const file = rawFile as Record<string, unknown>;
    if (canonicalJson(file) !== canonicalJson(entry)) throw new Error(`knowledge entry ${offset + 1} file/index mismatch`);
    prior = entryHash;
    previousIteration = entry.iteration;
  }
  if (index.headEntryHash !== prior) throw new Error("knowledge index head mismatch");
  if (index.headEntryHash !== state.knowledgeHeadHash) throw new Error("state knowledge head does not match the knowledge index");
  if (["stopped", "completed", "failed"].includes(state.status)) {
    const handoff = canonicalRecord(await readJson(handoffPath(campaignDir)), "formal handoff");
    const requiredNextAction = spec.formalGovernance.terminalStopEventSequence === null
      ? "review_only"
      : "explicit_resume_new_epoch_then_plan_register_open";
    if (handoff.canonicalHash !== state.handoffHash
      || handoff.schemaVersion !== "pi-autonomous-rsi-formal-handoff.v1"
      || handoff.campaignId !== spec.campaignId
      || handoff.specHash !== spec.canonicalHash
      || handoff.campaignStatus !== state.status
      || handoff.stopReason !== state.stopReason
      || handoff.eventHeadHash !== state.eventHeadHash
      || handoff.knowledgeHeadHash !== state.knowledgeHeadHash
      || canonicalJson(handoff.currentCandidate) !== canonicalJson(state.currentCandidate)
      || canonicalJson(handoff.bestMetric) !== canonicalJson(state.bestMetric)
      || (handoff.selectedCandidate !== undefined
        && canonicalJson(handoff.selectedCandidate) !== canonicalJson(state.bestMetric?.candidate ?? state.currentCandidate))
      || (handoff.candidateGraphHash !== undefined && handoff.candidateGraphHash !== replay.graph.canonicalHash)
      || canonicalJson(handoff.formalGovernance) !== canonicalJson(spec.formalGovernance)
      || handoff.requiredNextAction !== requiredNextAction) {
      throw new Error("formal handoff does not bind the terminal campaign state");
    }
  }
  if (spec.experiment) {
    const experimentVerification = await verifyExperimentStore(campaignDir);
    const experimentRecords = (await readExperimentRecords(campaignDir)).records;
    const resourceCount = experimentRecords.filter((record) => record.schemaVersion === "pi-rsi-resource-usage-receipt.v1").length;
    const evaluationCount = experimentRecords.filter((record) => record.schemaVersion === "pi-rsi-evaluation-receipt.v1" && record.split === "development").length;
    const precommitCount = experimentRecords.filter((record) => record.schemaVersion === "pi-rsi-iteration-precommit.v1").length;
    if (resourceCount < state.events.length || evaluationCount !== state.events.filter((event) => event.stage === "evaluate").length || precommitCount !== state.events.filter((event) => event.stage === "plan").length) throw new Error("experiment records do not cover every successful stage/evaluation/plan event");
    if (state.status === "completed" && state.stopReason === "target_valid_updates_complete" && !experimentVerification.frozen) throw new Error("completed instrumented campaign is not frozen");
  }
  return {
    valid: true,
    campaignId: state.campaignId,
    status: state.status,
    eventCount: state.events.length,
    knowledgeEntryCount: index.entries.length,
    eventHeadHash: state.eventHeadHash,
    knowledgeHeadHash: state.knowledgeHeadHash,
  };
}
