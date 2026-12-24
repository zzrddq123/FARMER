import { mkdir, readdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { predict, type PredictionOptions } from "./prediction.js";
import { hashCanonical } from "./hash.js";
import type { loadRankingOntology } from "./ontology_resource.js";

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function runPrediction(outputDir: string, evidenceBundlePath: string, evidenceBundleSha256: string,
  resource: Awaited<ReturnType<typeof loadRankingOntology>>, options: Omit<PredictionOptions,"ontology"|"emit">) {
  const {mode, modelId, donorPolicy, aspects, globalTopPerBatch, maxCardsPerBoard} = options;
  await mkdir(outputDir, {recursive:true});
  if ((await readdir(outputDir)).some(name => /^(go_level_|jev_go_level_|run_manifest|prediction.lock)/.test(name))) {
    throw new Error("Output already contains a prediction. Choose a new directory.");
  }
  await writeFile(join(outputDir, "prediction.lock"), mode + "\n", {flag: "wx"});
  const {aggregation, rankedRows, boardModes, requestHashes, audits} = await predict({
    ...options, ontology: resource.data,
    emit: (name, value) => writeJson(join(outputDir, name), value),
  });
  await writeJson(`${outputDir}/go_level_ranked_predictions.json`, {
    schemaVersion: "farmer-go-level-ranked-predictions.v1",
    aggregationHash: aggregation.aggregationHash,
    boardModes,
    rows: rankedRows,
  });
  const tsv = rankedRows.map((row) => [
    row.aspect,
    row.batchId ?? "full",
    row.globalRank ?? "",
    row.localRank,
    row.goId,
    String(row.termName).replace(/[\t\r\n]/g, " "),
    Number(row.globalProbability ?? row.localProbability).toFixed(6),
    row.selectedGlobal,
    Number(row.confidence).toFixed(6),
    row.cardToken,
  ].join("\t"));
  await writeFile(`${outputDir}/go_level_ranked_predictions.tsv`, `aspect\tbatch_id\tglobal_rank\tlocal_rank\tgo_id\tterm_name\tprobability\tselected_global\tconfidence\tcard_token\n${tsv.join("\n")}\n`, "utf8");
  await writeJson(`${outputDir}/run_manifest.json`, {
    schemaVersion: "farmer-jev-go-level-run.v1",
    mode,
    modelId,
    evidenceBundlePath,
    evidenceBundleSha256: evidenceBundleSha256,
    rankingOntologyMode: resource.mode,
    ontologySha256: resource.sha,
    donorPolicy,
    status: rankedRows.length ? "complete" : "no_candidates",
    unknownAspectCount: aggregation.cardsByAspect.unknown.length,
    predictionHash: hashCanonical(rankedRows),
    aggregationHash: aggregation.aggregationHash,
    aspects,
    maxCardsPerBoard,
    globalTopPerBatch,
    boardModes,
    aspectCounts: Object.fromEntries(aspects.map((aspect) => [aspect, aggregation.cardsByAspect[aspect].length])),
    requestHashes,
    audits,
    scoreSemantics: "globalProbability ?? localProbability, uncalibrated",
  });
  await unlink(join(outputDir, "prediction.lock"));
  return {rankedRows, requestHashes, aggregation};
}
