import { buildGOLevelAggregation, type GOLevelAspect } from "./go_level_aggregation.js";
import {
  buildGOLevelJevBinding,
  executeGOLevelJev,
  type GOLevelJevResult,
} from "./jev_go_level_rank.js";

export type RankedRow = {
  aspect: GOLevelAspect; batchId: string | null; goId: string; termName: string; cardToken: string;
  localRank: number; localProbability: number; globalRank: number | null; globalProbability: number | null;
  selectedGlobal: boolean; confidence: number;
};

export type PredictionOptions = {
  evidenceBundle: Record<string, unknown>;
  ontology: Record<string, unknown>;
  prediction?: Record<string, unknown>;
  aspects: GOLevelAspect[];
  modelId: string;
  mode: "live" | "replay";
  maxCardsPerBoard: number;
  globalTopPerBatch: number;
  donorPolicy: "canonical" | "per_source";
  env: NodeJS.ProcessEnv;
  emit?: (name: string, value: unknown) => Promise<void>;
  protocol?: {aggregation: string; state: string};
  expected?: {aggregationHash: string; requestHashes: Record<string, string>; responseHashes: Record<string, string>};
};

export async function predict(options: PredictionOptions) {
  const {evidenceBundle, ontology, prediction, aspects, modelId, mode, maxCardsPerBoard, globalTopPerBatch,
    donorPolicy, env, emit = async () => {}, protocol, expected} = options;
  if (!Number.isInteger(maxCardsPerBoard) || maxCardsPerBoard < 2 || maxCardsPerBoard > 70 ||
      !Number.isInteger(globalTopPerBatch) || globalTopPerBatch < 1 || globalTopPerBatch > maxCardsPerBoard) {
    throw new Error("Require 2..70 cards per batch and 1..batch size promotions");
  }
  if (!["canonical", "per_source"].includes(donorPolicy)) throw new Error("Unknown donor policy");
  if (mode !== "live" && mode !== "replay") throw new Error("Unsupported Jev prediction mode");
  if (protocol && mode !== "replay") throw new Error("Frozen protocol requires strict replay");
  if (expected && mode !== "replay") throw new Error("Bound requests require strict replay");
  const aggregation = buildGOLevelAggregation({ evidenceBundle, ontologySnapshot: ontology, prediction, donorPolicy, aggregationSchema: protocol?.aggregation });
  if (expected && expected.aggregationHash !== aggregation.aggregationHash) throw new Error("Aggregation hash mismatch");
  await emit(`go_level_evidence_aggregation.json`, aggregation);

  const results: Array<{ aspect: GOLevelAspect; stage: "full" | "batch" | "global"; batchId: string | null; result: GOLevelJevResult }> = [];
  const audits: Record<string, unknown> = {};
  const requestHashes: Record<string, string> = {};
  const boardModes: Record<string, unknown> = {};

  const runBoard = async (aspect: GOLevelAspect, cards: Parameters<typeof buildGOLevelJevBinding>[0]["cards"], stage: "full" | "batch" | "global", boardId: string) => {
    const binding = buildGOLevelJevBinding({ aggregation, aspect, cards, policy: { modelId }, stateSchema: protocol?.state });
    const suffix = `${aspect}_${boardId}`;
    await emit(`jev_go_level_request_${suffix}.json`, {
      schemaVersion: "farmer-jev-go-level-request.v1",
      aspect,
      stage,
      boardId,
      requestHash: binding.requestHash,
      stateHash: binding.stateHash,
      request: binding.request,
    });
    if (expected && expected.requestHashes[suffix] !== binding.requestHash) {
      throw new Error(`Request mismatch for ${suffix}, refusing to replay`);
    }
    const execution = await executeGOLevelJev({ binding, env, mode });
    if (expected && expected.responseHashes[suffix] !== execution.audit.responseHash) {
      throw new Error(`Response mismatch for ${suffix}`);
    }
    if (execution.response) await emit(`jev_go_level_response_${suffix}.json`, execution.response);
    await emit(`jev_go_level_result_${suffix}.json`, execution.result);
    results.push({ aspect, stage, batchId: stage === "batch" ? boardId : null, result: execution.result });
    audits[suffix] = execution.audit;
    requestHashes[suffix] = binding.requestHash;
    return execution.result;
  };

  for (const aspect of aspects) {
    const cards = aggregation.cardsByAspect[aspect];
    if (cards.length === 0) {
      boardModes[aspect] = { mode: "empty", cardCount: 0, note: "No T0-supported GO hypothesis was materialized for this aspect; no Jev request was sent." };
      continue;
    }
    if (cards.length <= maxCardsPerBoard) {
      await runBoard(aspect, cards, "full", "full");
      boardModes[aspect] = { mode: "full", cardCount: cards.length };
      continue;
    }
    const batchCount = Math.ceil(cards.length / maxCardsPerBoard);
    const promotedCount = (batchCount - 1) * globalTopPerBatch + Math.min(globalTopPerBatch, cards.length - (batchCount - 1) * maxCardsPerBoard);
    if (promotedCount > 70) throw new Error("Global board would exceed 70 cards. Reduce globalTopPerBatch.");
    const batches: GOLevelJevResult[] = [];
    for (let start = 0, batchIndex = 0; start < cards.length; start += maxCardsPerBoard, batchIndex += 1) {
      batches.push(await runBoard(aspect, cards.slice(start, start + maxCardsPerBoard), "batch", `batch_${String(batchIndex + 1).padStart(2, "0")}`));
    }
    const cardByToken = new Map(cards.map((card) => [card.cardToken, card] as const));
    const promotedTokens = [...new Set(batches.flatMap((batch) => batch.answers.slice(0, globalTopPerBatch).map((answer) => answer.cardToken)))];
    const promotedCards = promotedTokens.map((token) => cardByToken.get(token)).filter((card): card is NonNullable<typeof card> => Boolean(card));
    await runBoard(aspect, promotedCards, "global", "global");
    boardModes[aspect] = {
      mode: "hierarchical",
      cardCount: cards.length,
      batchCount: batches.length,
      batchSize: maxCardsPerBoard,
      promotedPerBatch: globalTopPerBatch,
      globalCardCount: promotedCards.length,
      note: "All candidates are retained in local batch rankings; the global rank is defined for batch-promoted candidates only.",
    };
  }
  const rankedRows: RankedRow[] = [];
  for (const aspect of aspects) {
    const aspectResults = results.filter((entry) => entry.aspect === aspect);
    const global = aspectResults.find((entry) => entry.stage === "global")?.result;
    const globalByToken = new Map((global?.answers ?? []).map((answer) => [answer.cardToken, answer] as const));
    for (const entry of aspectResults.filter((item) => item.stage === "full" || item.stage === "batch")) {
      for (const answer of entry.result.answers) {
        const globalAnswer = globalByToken.get(answer.cardToken);
        rankedRows.push({
          aspect,
          batchId: entry.batchId,
          goId: answer.goId,
          termName: answer.termName,
          cardToken: answer.cardToken,
          localRank: answer.rank,
          localProbability: answer.selectionProbability,
          globalRank: globalAnswer?.rank ?? null,
          globalProbability: globalAnswer?.selectionProbability ?? null,
          selectedGlobal: globalAnswer?.selected ?? false,
          confidence: answer.confidence,
        });
      }
    }
  }
  rankedRows.sort((left, right) => String(left.aspect).localeCompare(String(right.aspect))
    || (Number(left.globalRank ?? 1e9) - Number(right.globalRank ?? 1e9))
    || (Number(left.localRank) - Number(right.localRank)));
  if (expected && Object.keys(expected.requestHashes).length !== results.length) throw new Error("Missing replay boards");
  return { aggregation, rankedRows, boardModes, audits, requestHashes };
}
