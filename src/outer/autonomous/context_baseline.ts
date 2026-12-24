import { access, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { hashCanonical } from "../../hash.js";
import type { RsiSplitCounts } from "../../data_split.js";
import {
  TRAINING_DIAGNOSTIC_SCHEMAS,
  isValidationMeanFmax,
  withAutonomousCanonicalHash,
  type AutonomousRsiBaselineSeed,
  type AutonomousRsiCandidate,
  type AutonomousRsiStageOutput,
} from "./contracts.js";

const CONTEXT_EVALUATION_SCHEMA = "pi-context-compression-evaluation.v1";
const CONTEXT_METRIC_ID = "context_compression_mean_input_tokens";
const EVALUATE_SCHEMA = "pi-autonomous-rsi-stage-output.v1";
const RUNTIME_SCHEMA = "pi-farmer-parallel-evaluator-runtime.v1";
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HASH = /^[a-f0-9]{64}$/;

export interface ContextBaselineImportBinding {
  evaluateResult: string;
  campaignRoot: string;
  runtimeRoot: string;
}

export interface ContextBaselineImportArtifact extends Record<string, unknown> {
  schemaVersion: "pi-context-compression-baseline-import.v1";
  sourceCampaignId: string;
  sourceEvaluateOutputHash: string;
  sourceEvaluateResult: string;
  sourceRuntimeRoot: string;
  sourceTrainingDiagnostic: string;
  sourceCandidateId: string;
  sourceCandidateCommit: string;
  effectiveCandidateCommit: string;
  sourceDataSplitManifestHash: string;
  trainingMacroFmax: number;
  validationMacroFmax: number;
  trainingMeanInputTokens: number;
  validationMeanInputTokens: number;
  trainingTargetCount: number;
  validationTargetCount: number;
  tokenAccounting: string;
  canonicalHash: string;
}

export interface PreparedContextBaselineImport {
  seed: AutonomousRsiBaselineSeed;
  output: AutonomousRsiStageOutput;
  trainingDiagnosticDocument: Record<string, unknown>;
  importArtifact: ContextBaselineImportArtifact;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function finite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be finite`);
  return value;
}

function nonnegative(value: unknown, label: string): number {
  const result = finite(value, label);
  if (result < 0) throw new Error(`${label} must be nonnegative`);
  return result;
}

function fmax(value: unknown, label: string): number {
  const result = finite(value, label);
  if (result < 0 || result > 1) throw new Error(`${label} must be in [0, 1]`);
  return result;
}

function hash(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH.test(value)) throw new Error(`${label} must be a SHA-256 hash`);
  return value;
}

function commit(value: unknown, label: string): string {
  if (typeof value !== "string" || !OID.test(value)) throw new Error(`${label} must be a Git object id`);
  return value;
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function inside(path: string, parent: string): boolean {
  const child = relative(parent, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`));
}

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

async function requiredFile(path: string, label: string): Promise<string> {
  const canonical = await realpath(resolve(path));
  try {
    await access(canonical);
  } catch {
    throw new Error(`${label} does not exist: ${canonical}`);
  }
  return canonical;
}

function canonicalDocument(value: unknown, label: string): Record<string, unknown> {
  const item = object(value, label);
  const { canonicalHash, ...body } = item;
  if (typeof canonicalHash !== "string" || canonicalHash !== hashCanonical(body)) {
    throw new Error(`${label} canonical hash mismatch`);
  }
  return item;
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) throw new Error("cannot calculate a percentile for an empty token list");
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

function tokenValue(document: Record<string, unknown>, label: string): { value: number; cacheComponentsAvailable: boolean } {
  const audit = object(document.audit, `${label}.audit`);
  const input = nonnegative(audit.inputTokens, `${label}.audit.inputTokens`);
  const cacheRead = audit.cacheReadTokens === undefined ? 0 : nonnegative(audit.cacheReadTokens, `${label}.audit.cacheReadTokens`);
  const cacheWrite = audit.cacheWriteTokens === undefined ? 0 : nonnegative(audit.cacheWriteTokens, `${label}.audit.cacheWriteTokens`);
  const context = audit.contextInputTokens === undefined
    ? input + cacheRead + cacheWrite
    : nonnegative(audit.contextInputTokens, `${label}.audit.contextInputTokens`);
  return { value: context, cacheComponentsAvailable: audit.contextInputTokens !== undefined || audit.cacheReadTokens !== undefined || audit.cacheWriteTokens !== undefined };
}

export function assertContextEvaluationCounts(
  counts: RsiSplitCounts | undefined,
  seed: Pick<AutonomousRsiBaselineSeed, "trainingTargetCount" | "validationTargetCount"> | undefined,
  result: Record<string, unknown>,
): asserts counts is RsiSplitCounts {
  if (!counts || !seed || seed.trainingTargetCount !== counts.training || seed.validationTargetCount !== counts.validation) {
    throw new Error("Context baseline counts must match the bound training and validation splits");
  }
  if (result.targetCount !== counts.training) throw new Error("Evaluator target count does not match the training split");
  if (result.validationTargetCount !== undefined && result.validationTargetCount !== counts.validation) {
    throw new Error("Evaluator target count does not match the validation split");
  }
}

async function proteinIds(path: string, label: string): Promise<string[]> {
  const raw = await json(path);
  const rows = Array.isArray(raw) ? raw : object(raw, label).proteins;
  if (!Array.isArray(rows) || !rows.length) throw new Error(`${label} must contain a non-empty proteins array`);
  const ids = rows.map((value, index) => {
    const row = object(value, `${label}[${index}]`);
    if (typeof row.proteinId !== "string" || !row.proteinId.trim() || row.proteinId === "." || row.proteinId === ".." || /[\\/\0]/u.test(row.proteinId)) {
      throw new Error(`${label}[${index}].proteinId is invalid`);
    }
    return row.proteinId;
  });
  if (new Set(ids).size !== ids.length) throw new Error(`${label} contains duplicate protein IDs`);
  return ids;
}

async function predictionSplits(root: string, trainingCount: number, validationCount: number) {
  const names = new Set(await readdir(join(root, "prediction-runtime")));
  // Select one complete layout for the whole import. Never fill a missing split
  // or individual result from another layout.
  const splits = names.has("training") || names.has("validation")
    ? { training: "training", validation: "validation" }
    : { training: `train_${trainingCount}`, validation: `val_${validationCount}` };
  if (!names.has(splits.training) || !names.has(splits.validation)) {
    throw new Error("baseline prediction runtime must contain matching training and validation split directories");
  }
  return splits;
}

async function tokenStats(root: string, split: string, ids: readonly string[], label: string): Promise<{
  mean: number;
  median: number;
  p95: number;
  total: number;
  cacheComponentsAvailable: boolean;
}> {
  const values: number[] = [];
  let cacheComponentsAvailable = true;
  const runs = join(root, "prediction-runtime", split, "runs");
  const targets = new Set((await readdir(runs, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  if (targets.size !== ids.length || ids.some((id) => !targets.has(id))) {
    throw new Error(`${label} target IDs do not match the bound split`);
  }
  for (const id of ids) {
    const target = join(runs, id);
    const path = await requiredFile(join(target, "prediction", "semantic_go_judge_result.json"), `${label} ${id}`);
    if (!inside(path, target)) throw new Error(`${label} result escapes the target directory`);
    const document = object(await json(path), `${label} ${id} result`);
    if (document.schemaVersion !== "pi-semantic-go-judge-result.v1") throw new Error(`${label} ${id} has an unsupported semantic judge result`);
    const token = tokenValue(document, `${label} ${id}`);
    values.push(token.value);
    cacheComponentsAvailable &&= token.cacheComponentsAvailable;
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    mean: total / values.length,
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    total,
    cacheComponentsAvailable,
  };
}

function metricFromFeedback(records: readonly Record<string, unknown>[], key: string): number {
  const legacyKey = key.replace("_mean_", "_macro_");
  const values = records.flatMap(record => [record[key], record[legacyKey]]).filter(value => value !== undefined);
  const result = fmax(values[0], `baseline feedback ${key}`);
  if (values.some((value) => value !== result)) throw new Error(`baseline feedback has inconsistent ${key}`);
  return result;
}

interface BaselineDiagnosticReference {
  schemaVersion: string;
  relativePath: string;
  candidateCommit: string;
  dataSplitManifestHash: string;
  canonicalHash: string;
  rowCount: number;
}

function diagnosticRef(value: unknown, trainingTargetCount: number): BaselineDiagnosticReference {
  const item = object(value, "baseline trainingDiagnosticRef");
  if (!TRAINING_DIAGNOSTIC_SCHEMAS.some(version => version === item.schemaVersion)
    || typeof item.relativePath !== "string"
    || isAbsolute(item.relativePath)
    || item.relativePath.split(/[\\/]/u).some((part) => part === ".." || part.length === 0)
    || typeof item.candidateCommit !== "string"
    || typeof item.dataSplitManifestHash !== "string"
    || typeof item.canonicalHash !== "string") {
    throw new Error("baseline trainingDiagnosticRef is invalid");
  }
  if (item.targetCount !== trainingTargetCount) throw new Error("baseline trainingDiagnosticRef target count does not match the training split");
  if (!Number.isSafeInteger(item.rowCount) || Number(item.rowCount) < trainingTargetCount) throw new Error("baseline trainingDiagnosticRef rowCount is invalid");
  return {
    schemaVersion: item.schemaVersion as string,
    relativePath: item.relativePath as string,
    candidateCommit: item.candidateCommit as string,
    dataSplitManifestHash: item.dataSplitManifestHash as string,
    canonicalHash: item.canonicalHash as string,
    rowCount: Number(item.rowCount),
  };
}

/**
 * Validate and prepare the first Evaluate result from the completed Fmax
 * campaign.  This function only reads Host-owned artifacts; it never invokes
 * the prediction pipeline or the evaluator.
 */
export async function prepareContextBaselineImport(input: {
  binding: ContextBaselineImportBinding;
  campaignId: string;
  repositoryRoot: string;
  effectiveCandidate: AutonomousRsiCandidate;
  dataSplitManifestHash: string;
  trainingProteinsFile: string;
  validationProteinsFile: string;
}): Promise<PreparedContextBaselineImport> {
  hash(input.dataSplitManifestHash, "baseline data split manifest hash");
  const effectiveCandidateCommit = commit(input.effectiveCandidate.sourceCommit, "context baseline effective candidate commit");
  const repositoryRoot = await realpath(resolve(input.repositoryRoot));
  const evaluateResult = await requiredFile(input.binding.evaluateResult, "baseline evaluate result");
  const campaignRoot = await realpath(resolve(input.binding.campaignRoot));
  const runtimeRoot = await realpath(resolve(input.binding.runtimeRoot));
  for (const [label, path] of [["baseline evaluate result", evaluateResult], ["baseline campaign root", campaignRoot], ["baseline runtime root", runtimeRoot]] as const) {
    if (inside(path, repositoryRoot)) throw new Error(`${label} must remain outside the repository`);
  }
  if (!inside(evaluateResult, campaignRoot)) throw new Error("baseline evaluate result must be inside the source campaign root");
  if (!(await access(runtimeRoot).then(() => true, () => false))) throw new Error("baseline runtime root is missing");

  const rawEvaluate = canonicalDocument(await json(evaluateResult), "baseline evaluate result");
  if (rawEvaluate.schemaVersion !== EVALUATE_SCHEMA || rawEvaluate.stage !== "evaluate" || rawEvaluate.status !== "completed" || rawEvaluate.iteration !== 1) {
    throw new Error("baseline import must point to the first completed Evaluate result");
  }
  const sourceCampaignId = safeId(rawEvaluate.campaignId, "baseline campaignId");
  const payload = object(rawEvaluate.payload, "baseline evaluate payload");
  const sourceCandidate = object(payload.candidate, "baseline evaluate candidate");
  const sourceCandidateId = safeId(sourceCandidate.candidateId, "baseline source candidateId");
  const sourceCandidateCommit = commit(sourceCandidate.sourceCommit, "baseline source candidate commit");
  const feedback = object(payload.feedback, "baseline evaluate feedback");
  // A metric-only evaluation may expose its fields directly on feedback.
  const metrics = [feedback, feedback.metricOnly, feedback.aggregateMetrics]
    .filter((value) => value !== undefined)
    .map((value) => object(value, "baseline feedback metrics"));
  const trainingMacroFmax = metricFromFeedback(metrics, "training_mean_fmax");
  const validationMacroFmax = metricFromFeedback(metrics, "validation_mean_fmax");
  const metric = object(payload.metric, "baseline evaluate metric");
  if (!isValidationMeanFmax(metric.metricId)) throw new Error("baseline evaluate result is not validation Fmax");
  if (fmax(metric.value, "baseline validation metric") !== validationMacroFmax) {
    throw new Error("baseline validation metric does not match the evaluation feedback");
  }
  const trainingIds = await proteinIds(input.trainingProteinsFile, "training proteins");
  const validationIds = await proteinIds(input.validationProteinsFile, "validation proteins");
  const trainingTargetCount = trainingIds.length;
  const validationTargetCount = validationIds.length;
  const trainingSet = new Set(trainingIds);
  if (validationIds.some((id) => trainingSet.has(id))) throw new Error("baseline training and validation protein IDs overlap");
  for (const values of metrics) {
    if (values.candidateCommit !== undefined && values.candidateCommit !== sourceCandidateCommit) {
      throw new Error("baseline feedback does not match the source candidate");
    }
    if ((values.submittedTrainTargets !== undefined && values.submittedTrainTargets !== trainingTargetCount)
      || (values.submittedValidationTargets !== undefined && values.submittedValidationTargets !== validationTargetCount)) {
      throw new Error("baseline feedback target counts do not match the bound splits");
    }
  }
  const originalDiagnosticRef = diagnosticRef(payload.trainingDiagnosticRef, trainingTargetCount);
  if (originalDiagnosticRef.candidateCommit !== sourceCandidateCommit || originalDiagnosticRef.dataSplitManifestHash !== input.dataSplitManifestHash) {
    throw new Error("baseline training diagnostic is not bound to the source candidate or current data split");
  }
  const sourceDiagnosticPath = await requiredFile(resolve(campaignRoot, originalDiagnosticRef.relativePath), "baseline training diagnostic");
  if (!inside(sourceDiagnosticPath, campaignRoot)) throw new Error("baseline training diagnostic escapes source campaign");
  const sourceDiagnostic = canonicalDocument(await json(sourceDiagnosticPath), "baseline training diagnostic");
  if (sourceDiagnostic.canonicalHash !== originalDiagnosticRef.canonicalHash) {
    throw new Error("baseline training diagnostic hash does not match the evaluation reference");
  }
  if (sourceDiagnostic.schemaVersion !== originalDiagnosticRef.schemaVersion
    || sourceDiagnostic.split !== "training"
    || sourceDiagnostic.candidateCommit !== sourceCandidateCommit
    || sourceDiagnostic.dataSplitManifestHash !== input.dataSplitManifestHash
    || sourceDiagnostic.targetCount !== trainingTargetCount
    || !Array.isArray(sourceDiagnostic.rows)
    || sourceDiagnostic.rows.length !== originalDiagnosticRef.rowCount) {
    throw new Error("baseline training diagnostic content is invalid");
  }
  const samples = new Set(sourceDiagnostic.rows.map((row) => object(row, "baseline training diagnostic row").sampleId));
  if (samples.size !== trainingTargetCount || [...samples].some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("baseline training diagnostic sample IDs do not cover the training split");
  }

  const bindingDocument = canonicalDocument(await json(await requiredFile(join(runtimeRoot, "runtime-binding.json"), "baseline runtime binding")), "baseline runtime binding");
  if (bindingDocument.schemaVersion !== RUNTIME_SCHEMA
    || bindingDocument.candidateCommit !== sourceCandidateCommit
    || bindingDocument.dataSplitManifestHash !== input.dataSplitManifestHash
    || !Number.isSafeInteger(bindingDocument.workerCount)
    || Number(bindingDocument.workerCount) < 1) {
    throw new Error("baseline runtime binding must match the source candidate and data split and have a positive worker count");
  }
  const splits = await predictionSplits(runtimeRoot, trainingTargetCount, validationTargetCount);
  const trainingTokens = await tokenStats(runtimeRoot, splits.training, trainingIds, "baseline training semantic judge");
  const validationTokens = await tokenStats(runtimeRoot, splits.validation, validationIds, "baseline validation semantic judge");

  const { canonicalHash: _sourceDiagnosticHash, ...sourceDiagnosticBody } = sourceDiagnostic;
  const trainingDiagnosticBody = { ...sourceDiagnosticBody, candidateCommit: effectiveCandidateCommit };
  const trainingDiagnosticDocument = withAutonomousCanonicalHash(trainingDiagnosticBody) as Record<string, unknown>;
  const diagnosticReference = {
    schemaVersion: originalDiagnosticRef.schemaVersion,
    relativePath: "baseline/training-diagnostic.json",
    canonicalHash: trainingDiagnosticDocument.canonicalHash,
    candidateCommit: effectiveCandidateCommit,
    dataSplitManifestHash: input.dataSplitManifestHash,
    targetCount: trainingTargetCount,
    rowCount: originalDiagnosticRef.rowCount,
  };
  const cacheComponentsAvailable = trainingTokens.cacheComponentsAvailable && validationTokens.cacheComponentsAvailable;
  const tokenAccounting = cacheComponentsAvailable
    ? "semantic_go_context_usage.contextInputTokens from the imported semantic judge audit (input + cacheRead + cacheWrite)"
    : "historical semantic_go_judge_result.audit.inputTokens; the source campaign predates separate cacheRead/cacheWrite Context accounting, so no prediction was rerun during import";
  const compressionBody = {
    schemaVersion: CONTEXT_EVALUATION_SCHEMA,
    // Candidate Fmax is the aggregate validation quality gate.  The training
    // value remains available as a diagnostic but never controls promotion.
    candidateFmax: validationMacroFmax,
    candidateTrainingFmax: trainingMacroFmax,
    candidateValidationFmax: validationMacroFmax,
    meanInputTokens: trainingTokens.mean,
    medianInputTokens: trainingTokens.median,
    p95InputTokens: trainingTokens.p95,
    totalInputTokens: trainingTokens.total,
    targetCount: trainingTargetCount,
    tokenAccounting,
    candidateCommit: effectiveCandidateCommit,
    dataSplitManifestHash: input.dataSplitManifestHash,
    importedBaseline: true,
    sourceValidationFmax: validationMacroFmax,
    sourceValidationMeanInputTokens: validationTokens.mean,
    sourceValidationMedianInputTokens: validationTokens.median,
    sourceValidationP95InputTokens: validationTokens.p95,
    sourceValidationTargetCount: validationTargetCount,
    validationMeanInputTokens: validationTokens.mean,
    validationMedianInputTokens: validationTokens.median,
    validationP95InputTokens: validationTokens.p95,
    validationTotalInputTokens: validationTokens.total,
    validationTargetCount,
    promoted: true,
    qualityGatePassed: true,
    tokenGatePassed: true,
    incumbent: null,
    promotionReason: "imported_frozen_parent_baseline",
    effectiveMetric: trainingTokens.mean,
  };
  const contextCompression = withAutonomousCanonicalHash(compressionBody);
  const outputPayload = {
    candidate: structuredClone(input.effectiveCandidate),
    metric: { metricId: CONTEXT_METRIC_ID, value: trainingTokens.mean },
    decision: "continue" as const,
    feedback: {
      metricOnly: {
        policy: "context_compression_quality_gate",
        development_mean_fmax: trainingMacroFmax,
        validation_mean_fmax: validationMacroFmax,
        mean_input_tokens: trainingTokens.mean,
        median_input_tokens: trainingTokens.median,
        p95_input_tokens: trainingTokens.p95,
        submittedTrainTargets: trainingTargetCount,
        submittedValidationTargets: validationTargetCount,
        importedBaseline: true,
      },
      aggregateMetrics: {
        development_mean_fmax: trainingMacroFmax,
        validation_mean_fmax: validationMacroFmax,
        mean_input_tokens: trainingTokens.mean,
        median_input_tokens: trainingTokens.median,
        p95_input_tokens: trainingTokens.p95,
      },
    },
    contextCompression: {
      ...contextCompression,
    },
    trainingDiagnosticRef: diagnosticReference,
  };
  const output = withAutonomousCanonicalHash({
    schemaVersion: EVALUATE_SCHEMA as "pi-autonomous-rsi-stage-output.v1",
    campaignId: input.campaignId,
    iteration: 1,
    stage: "evaluate" as const,
    status: "completed" as const,
    summary: "imported frozen parent baseline; the source Evaluate prediction was not rerun",
    payload: outputPayload,
  }) as AutonomousRsiStageOutput;
  const seed: AutonomousRsiBaselineSeed = {
    schemaVersion: "pi-autonomous-rsi-baseline-seed.v1",
    sourceCampaignId,
    sourceEvaluateOutputHash: String(rawEvaluate.canonicalHash),
    sourceCandidateId,
    sourceCandidateCommit,
    effectiveCandidateCommit,
    sourceDataSplitManifestHash: input.dataSplitManifestHash,
    trainingMacroFmax,
    validationMacroFmax,
    trainingMeanInputTokens: trainingTokens.mean,
    trainingMedianInputTokens: trainingTokens.median,
    trainingP95InputTokens: trainingTokens.p95,
    trainingTargetCount,
    validationMeanInputTokens: validationTokens.mean,
    validationMedianInputTokens: validationTokens.median,
    validationP95InputTokens: validationTokens.p95,
    validationTargetCount,
    tokenAccounting,
  };
  const importBody = {
    schemaVersion: "pi-context-compression-baseline-import.v1" as const,
    sourceCampaignId,
    sourceEvaluateOutputHash: String(rawEvaluate.canonicalHash),
    sourceEvaluateResult: evaluateResult,
    sourceRuntimeRoot: runtimeRoot,
    sourceTrainingDiagnostic: sourceDiagnosticPath,
    sourceCandidateId,
    sourceCandidateCommit,
    effectiveCandidateCommit,
    sourceDataSplitManifestHash: input.dataSplitManifestHash,
    trainingMacroFmax,
    validationMacroFmax,
    trainingMeanInputTokens: trainingTokens.mean,
    validationMeanInputTokens: validationTokens.mean,
    trainingTargetCount,
    validationTargetCount,
    tokenAccounting,
  };
  const importArtifact = withAutonomousCanonicalHash(importBody) as ContextBaselineImportArtifact;
  return { seed, output, trainingDiagnosticDocument, importArtifact };
}
