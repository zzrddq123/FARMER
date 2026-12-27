#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { GO_LEVEL_ASPECTS, type GOLevelAspect } from "../src/go_level_aggregation.js";
import { requireJevApiKey } from "../src/jev_client.js";
import { runPrediction } from "../src/prediction_output.js";
import { sha256Text } from "../src/hash.js";
import { root, loadRankingOntology, type OntologyMode } from "../src/ontology_resource.js";

const usage = `Usage: ./farmer rank --evidence-bundle FILE --output EMPTY_DIRECTORY
  [--config FILE]
  [--model MODEL] [--ontology FILE] [--go-predictions PRIOR.json]
  [--aspects molecular_function,biological_process,cellular_component]
  [--max-cards-per-board 70] [--global-top-per-batch 8]
Configure Jev in configs/farmer.local.json.`;

async function readJson(path: string) {
  const data = JSON.parse(await readFile(path, "utf8"));
  if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("Expected a JSON object in " + path);
  return data;
}

function selectedAspects(value: string | undefined): GOLevelAspect[] {
  const requested = (value ?? "molecular_function,biological_process,cellular_component")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean) as GOLevelAspect[];
  const allowed = new Set<GOLevelAspect>(GO_LEVEL_ASPECTS);
  if (!requested.length || requested.some((aspect) => !allowed.has(aspect) || aspect === "unknown")) {
    throw new Error("--aspects accepts molecular_function, biological_process, and cellular_component");
  }
  return [...new Set(requested)];
}

async function evaluatorSettings() {
  // Evaluator runs use all three aspects, independent of a user's prediction settings.
  const policy = await readJson(resolve(root, "configs/self_improvement/policy.json"));
  return {
    donorPolicy: policy.donorPolicy,
    maxCardsPerBoard: policy.maxCardsPerBoard,
    globalTopPerBatch: policy.globalTopPerBatch,
  };
}

async function main() {
  const { values: args } = parseArgs({options: {
    help: {type: "boolean", short: "h"}, "evidence-bundle": {type:"string"}, output:{type:"string"},
    config:{type:"string"}, ontology:{type:"string"}, "go-predictions":{type:"string"}, model:{type:"string"},
    aspects:{type:"string"}, "max-cards-per-board":{type:"string"}, "global-top-per-batch":{type:"string"},
  }});
  if (args.help) return console.log(usage);
  if (!args["evidence-bundle"] || !args.output) throw new Error(usage);
  const evaluator = !!args.ontology && args.config === undefined;
  const config = evaluator ? await evaluatorSettings()
    : args.config === "-" ? JSON.parse(readFileSync(0, "utf8"))
    : await readJson(args.config ?? resolve(root, "configs/farmer.json"));
  if ("resourceDirectory" in config) throw new Error("Archived runs cannot be used as prediction settings.");
  if (config.mode !== undefined && config.mode !== "live")
    throw new Error("This profile does not request Jev scoring. Use ./farmer evidence for local retrieval.");
  const mode = process.env.JEV_P3_MODE?.trim().toLowerCase() || "live";
  if (mode === "replay") {
    if (!evaluator) throw new Error("Replay is reserved for the evaluator. Unset JEV_P3_MODE to rank a new query.");
  } else if (mode === "live") {
    requireJevApiKey(process.env);
  } else {
    throw new Error("Unset JEV_P3_MODE to rank a new query with Jev.");
  }
  const resource = await loadRankingOntology(evaluator ? undefined : config.rankingOntologyMode as OntologyMode, args.ontology);
  const modelId = args.model ?? config.jev?.modelId ?? config.modelId;
  if (typeof modelId !== "string" || !modelId.trim()) throw new Error("Expected a nonempty modelId");
  if (config.aspects !== undefined && (!Array.isArray(config.aspects) ||
      config.aspects.some((a: unknown) => typeof a !== "string" || !a || a.includes(",")) ||
      new Set(config.aspects).size !== config.aspects.length)) throw new Error("Invalid configured aspects");
  const aspects = selectedAspects(args.aspects ?? config.aspects?.join(","));
  const donorPolicy = config.donorPolicy;
  const maxCardsPerBoard = args["max-cards-per-board"] === undefined ? config.maxCardsPerBoard : Number(args["max-cards-per-board"]);
  const globalTopPerBatch = args["global-top-per-batch"] === undefined ? config.globalTopPerBatch : Number(args["global-top-per-batch"]);
  const evidenceBundlePath = resolve(args["evidence-bundle"]);
  const rawBundle = await readFile(evidenceBundlePath, "utf8");
  const evidenceBundle = JSON.parse(rawBundle);
  if (!evidenceBundle?.protein || !["candidate_sources","uniprot_annotations","biolm_donor_contexts","biolm_candidate_links"].some(k => k in evidenceBundle)) {
    throw new Error("Expected an evidence bundle with protein and evidence collections");
  }
  const prediction = args["go-predictions"] ? await readJson(args["go-predictions"]) : undefined;
  const outputDir = resolve(args.output);
  const {rankedRows} = await runPrediction(outputDir, evidenceBundlePath, sha256Text(rawBundle), resource, {
    evidenceBundle, prediction, modelId, aspects, donorPolicy, mode,
    maxCardsPerBoard, globalTopPerBatch, env: process.env,
  });
  console.log(`Ranked ${rankedRows.length} GO terms. Results saved to ${resolve(outputDir, "go_level_ranked_predictions.tsv")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
