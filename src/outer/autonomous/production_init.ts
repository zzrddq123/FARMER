import { readFile, realpath, writeFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { hashCanonical, sha256File } from "../../hash.js";
import { assertCodexModelBinding, CODEX_MODEL, CODEX_PROVIDER } from "../../codex_runtime.js";
import { CANDIDATE_ALLOWED_PREFIXES, CANDIDATE_PROTECTED_PREFIXES } from "../../experiment/candidate_guard.js";
import { assertExperimentManifest } from "../../experiment/contracts.js";
import { withAutonomousCanonicalHash, type AutonomousRsiHistoricalSeed, type AutonomousRsiSpec, type AutonomousRsiWorkerSpec } from "./contracts.js";
import { prepareContextBaselineImport, type ContextBaselineImportBinding, type PreparedContextBaselineImport } from "./context_baseline.js";
import { writeAutonomousRsiCampaignIdentity } from "./campaign_identity.js";
import { loadCompatibleHistoricalSeeds } from "./historical_onboarding.js";
import { initializeAutonomousRsiCampaign, seedAutonomousRsiCampaignBaseline } from "./orchestrator.js";
import { loadRsiDataSplitManifest } from "../../data_split.js";

// Campaign identity starts at the clean, committed FARMER checkout.
const BASELINE_PATH = "resources/locks/baseline.json";
// Workers use operator-authenticated Codex CLI; inherit routing, never credential values.
export const MODEL_CONTROL_ENV = ["FARMER_CODEX_LAUNCHER", "CODEX_HOME", "CHATGPT_BASE_URL", "OPENAI_CHATGPT_BASE_URL", "CODEX_OPENAI_BASE_URL", "CODEX_CHATGPT_BASE_URL", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function repeated(args: string[], name: string): string[] {
  return args.flatMap((value, index) => value === name && args[index + 1] ? [args[index + 1]!] : []);
}

function required(args: string[], name: string): string {
  const value = option(args, name);
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

function inside(candidate: string, parent: string): boolean {
  const path = relative(parent, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`));
}

async function runGit(repository: string, args: string[]): Promise<string> {
  const { spawn } = await import("node:child_process");
  return await new Promise((resolveGit, rejectGit) => {
    const child = spawn("/usr/bin/git", args, { cwd: repository, env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: "C.UTF-8" }, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", rejectGit);
    child.on("close", (code) => code === 0 ? resolveGit(Buffer.concat(stdout).toString("utf8").trim()) : rejectGit(new Error(Buffer.concat(stderr).toString("utf8"))));
  });
}

async function readCommand(path: string | undefined): Promise<Record<string, unknown> | undefined> {
  if (!path) return undefined;
  const value = JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`command file must contain one command object: ${path}`);
  return value as Record<string, unknown>;
}

async function verifyBaseline(repositoryRoot: string): Promise<Record<string, unknown>> {
  const path = resolve(repositoryRoot, BASELINE_PATH);
  const baseline = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const { canonicalHash, ...content } = baseline;
  if (canonicalHash !== hashCanonical(content)) throw new Error("bootstrap baseline canonicalHash mismatch");
  const evidence = baseline.evidenceBindings;
  if (!Array.isArray(evidence)) throw new Error("FARMER baseline evidenceBindings are invalid");
  for (const raw of evidence) {
    const item = raw as Record<string, unknown>;
    const evidencePath = resolve(repositoryRoot, String(item.path));
    if (!inside(evidencePath, repositoryRoot) || await sha256File(evidencePath) !== item.sha256) throw new Error(`bootstrap baseline evidence binding mismatch: ${item.path}`);
  }
  const runtime = baseline.runtimeBinding as Record<string, unknown>;
  assertCodexModelBinding(runtime.modelProvider, runtime.modelId, "FARMER baseline model");
  const policy = resolve(repositoryRoot, String(runtime.policyPath));
  if (!inside(policy, repositoryRoot) || await sha256File(policy) !== runtime.policySha256) throw new Error("bootstrap baseline policy binding mismatch");
  return baseline;
}

export async function initializeProductionAutonomousRsi(args: string[]): Promise<{ campaignDir: string; configPath: string; spec: AutonomousRsiSpec }> {
  const repositoryRoot = await realpath(resolve(required(args, "--repository-root")));
  const campaignDir = resolve(required(args, "--campaign-dir"));
  const runtimeDir = resolve(required(args, "--runtime-dir"));
  const workspaceRoot = resolve(required(args, "--workspace-root"));
  if (inside(campaignDir, repositoryRoot) || inside(runtimeDir, repositoryRoot) || inside(workspaceRoot, repositoryRoot)) {
    throw new Error("campaign, runtime, and workspace directories must be outside the repository");
  }
  if (!isAbsolute(campaignDir) || !isAbsolute(runtimeDir) || !isAbsolute(workspaceRoot)) throw new Error("production directories must be absolute");
  if (await realpath(await runGit(repositoryRoot, ["rev-parse", "--show-toplevel"])) !== repositoryRoot) throw new Error("repositoryRoot is not a Git top level");
  if (await runGit(repositoryRoot, ["status", "--porcelain", "--untracked-files=no"])) throw new Error("repository has tracked changes");
  const sourceCommit = await runGit(repositoryRoot, ["rev-parse", "HEAD"]);
  const sourceTree = await runGit(repositoryRoot, ["rev-parse", "HEAD^{tree}"]);
  const baseline = await verifyBaseline(repositoryRoot);
  const campaignId = required(args, "--campaign-id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(campaignId)) throw new Error("campaignId is invalid");
  const knowledgeBackend = option(args, "--knowledge-backend") ?? "pi";
  const developmentBackend = option(args, "--development-backend") ?? "pi";
  if (knowledgeBackend !== "pi" || developmentBackend !== "pi") {
    throw new Error("production initialization requires rooted Codex backends; command backends are reserved for isolated integration tests");
  }
  const knowledgeCommand = await readCommand(option(args, "--knowledge-command-file"));
  const developmentCommand = await readCommand(option(args, "--development-command-file"));
  const researchCommand = await readCommand(option(args, "--research-command-file"));
  const developmentObjective = option(args, "--development-objective");
  if (developmentObjective !== undefined && (!developmentObjective.trim() || developmentObjective.length > 4000)) throw new Error("development objective is invalid");
  const dataSplitPath = option(args, "--data-split-manifest");
  if (!dataSplitPath) throw new Error("production initialization requires --data-split-manifest binding training and validation splits");
  const dataSplit = await loadRsiDataSplitManifest(resolve(dataSplitPath));
  const metricId = option(args, "--metric-id") ?? "validation_mean_fmax";
  const contextCompressionMode = metricId === "context_compression_mean_input_tokens";
  const baselineOptionNames = ["--baseline-evaluate-result", "--baseline-campaign-root", "--baseline-runtime-root"] as const;
  const suppliedBaselineOptions = baselineOptionNames.filter((name) => option(args, name) !== undefined);
  let preparedBaseline: PreparedContextBaselineImport | undefined;
  if (contextCompressionMode) {
    if (dataSplit.manifest.validation.evaluationPhase === "after_freeze_only") {
      throw new Error("Context compression requires aggregate validation feedback during development");
    }
    if (suppliedBaselineOptions.length !== baselineOptionNames.length) {
      throw new Error("Context-compression production initialization requires the first Fmax Evaluate result, source campaign root, and source runtime root");
    }
  } else if (suppliedBaselineOptions.length > 0) {
    throw new Error("baseline import options are only valid for the Context-compression objective");
  }
  if (knowledgeCommand || developmentCommand) throw new Error("production Codex backends do not accept knowledge/development command overrides");
  if (!researchCommand) throw new Error("production initialization requires --research-command-file for the only external-information stage");
  const evaluatorCommandEnv = option(args, "--evaluator-command-env") ?? "PI_AUTONOMOUS_RSI_EVALUATOR_COMMAND";
  const evaluatorPrivateEnv = [...new Set([evaluatorCommandEnv, ...repeated(args, "--evaluator-private-env")])];
  const commandBase = { timeoutMs: 3_600_000, inheritEnv: ["HOME", "PATH"] };
  const configBody: Record<string, unknown> = {
    schemaVersion: "pi-autonomous-rsi-production-worker-config.v1",
    ...(developmentObjective ? { developmentObjective } : {}),
    repositoryRoot,
    workspaceRoot,
    allowedChangePaths: contextCompressionMode
      ? ["src/jev_go_level_context.ts"]
      : [...CANDIDATE_ALLOWED_PREFIXES],
    protectedChangePaths: [...CANDIDATE_PROTECTED_PREFIXES],
    model: {
      provider: option(args, "--model-provider") ?? CODEX_PROVIDER,
      id: option(args, "--model-id") ?? CODEX_MODEL,
      thinkingLevel: option(args, "--thinking-level") ?? "high",
    },
    knowledgeBackend,
    developmentBackend,
    ...(knowledgeCommand ? { knowledgeCommand } : {}),
    ...(developmentCommand ? { developmentCommand } : {}),
    researchCommand,
    methodResearchPolicy: {
      scope: "function_prediction_process_or_method_improvement",
      targetSpecificResearch: "forbidden",
      scholarlySourceTiers: ["q1_journal", "top_venue"],
      minimumIndependentScholarlySources: 2,
      officialDocumentationRole: "implementation_details_only",
      unadmittedSources: ["preprints", "blogs", "forums", "vendor_marketing"],
    },
    verificationCommands: [
      { id: "dependency-lock", executable: "/usr/bin/env", args: ["npm", "ci", "--ignore-scripts"], ...commandBase },
      { id: "typecheck", executable: "/usr/bin/env", args: ["npm", "run", "typecheck"], ...commandBase },
      { id: "typescript-tests", executable: "/usr/bin/env", args: ["npm", "run", "test:ts"], ...commandBase },
      { id: "python-tests", executable: "/usr/bin/env", args: ["npm", "run", "test:python"], ...commandBase },
      { id: "rsi-controller-tests", executable: "/usr/bin/env", args: ["npm", "run", "test:rsi"], ...commandBase },
    ],
    evaluatorCommandEnv,
    evaluatorPrivateEnv,
    dataSplit: { manifestPath: resolve(dataSplitPath), manifestHash: dataSplit.training.manifestHash, training: dataSplit.training, validation: dataSplit.manifest.validation, test: dataSplit.manifest.test },
    runtimeAttestations: {
      sandboxEnforced: true,
      nonResearchNetworkIsModelControlPlaneOnly: true,
      evaluatorPrivateDataIsolated: true,
    },
  };
  assertCodexModelBinding(configBody.model && (configBody.model as Record<string, unknown>).provider, configBody.model && (configBody.model as Record<string, unknown>).id, "production initialization model");
  const config = { ...configBody, canonicalHash: hashCanonical(configBody) };
  await mkdir(runtimeDir, { recursive: true });
  const configPath = resolve(runtimeDir, `${campaignId}-production-worker.json`);
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });

  const farmerAgent = resolve(repositoryRoot, "farmer-agent");
  const researchInheritedEnv = Array.isArray(researchCommand.inheritEnv) ? researchCommand.inheritEnv.filter((value): value is string => typeof value === "string") : [];
  const worker = (stage: string, evaluator = false): AutonomousRsiWorkerSpec => ({
    command: farmerAgent,
    args: ["rsi", "autonomous-rsi-production-worker", "--stage", stage, "--input", "{{input}}", "--output", "{{output}}", "--config", configPath],
    workingDirectory: "project",
    // Limit each worker attempt to four hours. Develop can finish earlier
    // when a nonempty change set stays stable for the inactivity interval.
    timeoutSeconds: 14_400,
    inheritEnv: [...new Set(evaluator ? ["HOME", "PATH", ...MODEL_CONTROL_ENV, ...evaluatorPrivateEnv] : stage === "research" ? ["HOME", "PATH", ...MODEL_CONTROL_ENV, ...researchInheritedEnv] : stage === "develop" ? ["HOME", "PATH", ...MODEL_CONTROL_ENV, "FARMER_CAPABILITY_CAMPAIGN_ROOT", "FARMER_HOST_CAS"] : ["HOME", "PATH", ...MODEL_CONTROL_ENV])],
    networkAccess: stage === "research" ? "enabled" : "disabled",
  });
  const baselineHash = String(baseline.canonicalHash);
  const evaluatorContractHash = String(option(args, "--evaluator-contract-hash") ?? "");
  if (!/^[a-f0-9]{64}$/.test(evaluatorContractHash)) {
    throw new Error("production initialization requires --evaluator-contract-hash bound to the frozen evaluator/benchmark contract");
  }
  const publishedHistory = option(args, "--published-history") ?? "none";
  const historicalSeeds: AutonomousRsiHistoricalSeed[] = publishedHistory === "none" ? [] : await loadCompatibleHistoricalSeeds({
    repositoryRoot,
    ...(publishedHistory && publishedHistory !== "auto" ? { historyPath: resolve(publishedHistory) } : {}),
    evaluatorContractHash,
    metricId,
    excludeSourceCommit: sourceCommit,
  });
  const initialCandidate = {
    candidateId: String(baseline.baselineId),
    artifactHash: hashCanonical({ schemaVersion: "pi-autonomous-rsi-baseline-code-binding.v1", baselineHash, sourceCommit, sourceTree }),
    sourceCommit,
  };
  if (contextCompressionMode) {
    const binding: ContextBaselineImportBinding = {
      evaluateResult: required(args, "--baseline-evaluate-result"),
      campaignRoot: required(args, "--baseline-campaign-root"),
      runtimeRoot: required(args, "--baseline-runtime-root"),
    };
    if (![binding.evaluateResult, binding.campaignRoot, binding.runtimeRoot].every(isAbsolute)) {
      throw new Error("Context baseline import paths must be absolute");
    }
    preparedBaseline = await prepareContextBaselineImport({
      binding,
      campaignId,
      repositoryRoot,
      effectiveCandidate: initialCandidate,
      dataSplitManifestHash: dataSplit.training.manifestHash,
      trainingProteinsFile: dataSplit.training.proteinsFile,
      validationProteinsFile: dataSplit.manifest.validation.proteinsFile,
    });
  }
  const maximum = Number(option(args, "--max-iterations") ?? 2);
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 100) throw new Error("maxIterations is invalid");
  const experimentPath = option(args, "--experiment-manifest");
  const experiment = experimentPath
    ? assertExperimentManifest(JSON.parse(await readFile(resolve(experimentPath), "utf8")) as unknown)
    : undefined;
  if (experiment) {
    if (experiment.framework !== "latest_autonomous" || experiment.campaignId !== campaignId) throw new Error("experiment manifest does not bind this FARMER RSI campaign");
    if (experiment.initialCandidate.candidateId !== initialCandidate.candidateId || experiment.initialCandidate.artifactHash !== initialCandidate.artifactHash || experiment.initialCandidate.sourceCommit !== initialCandidate.sourceCommit) throw new Error("experiment manifest initial candidate differs from production generation 0");
    if (experiment.bindings.evaluatorContractHash !== evaluatorContractHash) throw new Error("experiment/evaluator contract mismatch");
    if (maximum < experiment.budget.maxPatchAttempts + 1) throw new Error("maxIterations must allow G0 plus every pre-registered patch attempt");
  }
  const spec = withAutonomousCanonicalHash({
    schemaVersion: "pi-autonomous-rsi-spec.v1" as const,
    campaignId,
    mode: "development_only" as const,
    objective: {
      metricId,
      direction: contextCompressionMode ? "minimize" as const : "maximize" as const,
      minimumImprovement: Number(option(args, "--minimum-improvement") ?? 0.001),
      plateauPatience: Number(option(args, "--plateau-patience") ?? 2),
    },
    budget: { maxIterations: maximum, maxStageAttempts: Number(option(args, "--max-stage-attempts") ?? 2) },
    initialCandidate,
    evaluatorContractHash,
    dataSplitManifestHash: dataSplit.training.manifestHash,
    historicalSeeds,
    ...(preparedBaseline ? {
      baselineSeed: preparedBaseline.seed,
      comparisonReference: {
        metricId: "validation_mean_fmax",
        targetMethod: "frozen-parent-first-fmax-evaluate",
        targetValue: preparedBaseline.seed.validationMacroFmax,
        context: [
          { method: "frozen-parent-first-fmax-evaluate", split: "training", metric: preparedBaseline.seed.trainingMacroFmax, tier: "frozen_parent", diagnosticOnly: true },
          { method: "frozen-parent-first-fmax-evaluate", split: "validation", metric: preparedBaseline.seed.validationMacroFmax, tier: "frozen_parent", diagnosticOnly: false },
        ],
        sourceManifestHash: dataSplit.training.manifestHash,
      },
    } : {}),
    ...(experiment ? { experiment } : {}),
    workers: {
      evaluate: worker("evaluate", true),
      diagnose: worker("diagnose"),
      research: worker("research"),
      plan: worker("plan"),
      develop: worker("develop"),
      verify: worker("verify"),
    },
    formalGovernance: {
      mode: "handoff_only" as const,
      terminalStopEventSequence: null,
      terminalStopEventHash: null,
      resumeContract: "explicit_append_only_new_epoch_required" as const,
    },
  }) as AutonomousRsiSpec;
  await initializeAutonomousRsiCampaign({ campaignDir, spec });
  if (preparedBaseline) {
    await seedAutonomousRsiCampaignBaseline({
      campaignDir,
      output: preparedBaseline.output,
      seed: preparedBaseline.seed,
      trainingDiagnosticDocument: preparedBaseline.trainingDiagnosticDocument,
      importArtifact: preparedBaseline.importArtifact,
    });
  }
  await writeAutonomousRsiCampaignIdentity({
    schemaVersion: "pi-autonomous-rsi-campaign-identity.v1",
    campaignId,
    campaignDir,
    repositoryRoot,
    workspaceRoot,
    worktreePath: resolve(workspaceRoot, campaignId, "campaign-worktree"),
    baselineCommit: sourceCommit,
    evaluatorContractHash,
    status: "running",
    archiveManifestHash: null,
    promotionReceiptHash: null,
  });
  return { campaignDir, configPath, spec };
}

export async function productionAutonomousRsiInitCommand(args: string[]): Promise<number> {
  const result = await initializeProductionAutonomousRsi(args);
  console.log(JSON.stringify({ ok: true, campaignDir: result.campaignDir, configPath: result.configPath, specHash: result.spec.canonicalHash }, null, 2));
  return 0;
}
