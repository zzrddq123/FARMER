import assert from "node:assert/strict";
import test from "node:test";

import { buildGOLevelAggregation } from "./go_level_aggregation.js";
import {
  buildGOLevelJevBinding,
  normalizeGOLevelJevResponse,
  validateGOLevelJevContext,
} from "./jev_go_level_rank.js";
import type { JevClientAudit } from "./jev_client.js";

function aggregation() {
  return buildGOLevelAggregation({
    evidenceBundle: {
      schema_version: "pi-function-evidence.v3",
      protein: { sequence_length: 20, structure_available: false },
      candidate_sources: { go_candidates: [
        { go_id: "GO:0000001", term_name: "activity one", aspect: "F", source_type: "interpro", provider: "InterProScan", evidence_id: "E1", provenance_root: "R1", base_score: 0.9, query_like: false },
        { go_id: "GO:0000002", term_name: "activity two", aspect: "F", source_type: "interpro", provider: "InterProScan", evidence_id: "E2", provenance_root: "R2", base_score: 0.1, query_like: false },
      ] },
    },
  });
}

function audit(binding: ReturnType<typeof buildGOLevelJevBinding>): JevClientAudit {
  return {
    modeUsed: "replay",
    requestHash: binding.requestHash,
    responseHash: "response-hash",
    model: binding.policy.modelId,
    endpoint: null,
    requestId: null,
    latencyMs: 1,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    replayPath: null,
  };
}

test("GO-level Jev uses one native choice question for a joint aspect board", () => {
  const binding = buildGOLevelJevBinding({ aggregation: aggregation(), aspect: "molecular_function" });
  assert.equal(Object.keys(binding.request.questions).length, 1);
  const question = Object.values(binding.request.questions)[0];
  assert.equal(question?.type, "choice");
  assert.equal(Object.keys(question?.criteria ?? {}).length, 2);
  assert.equal(JSON.stringify(binding.state).includes("GO:"), false);
  assert.deepEqual(
    binding.context.candidates.map((candidate) => candidate.cardToken),
    binding.cards.map((card) => card.cardToken),
  );
});

test("host context validation rejects candidate additions and identifier leaks", () => {
  const hostAggregation = aggregation();
  const binding = buildGOLevelJevBinding({ aggregation: hostAggregation, aspect: "molecular_function" });
  const extra = { ...binding.context.candidates[0], cardToken: "invented-card" };
  assert.throws(() => validateGOLevelJevContext({
    aggregation: hostAggregation,
    aspect: "molecular_function",
    sourceCards: binding.cards,
    context: { ...binding.context, candidates: [...binding.context.candidates, extra] },
  }), /candidate board|cardToken/);
  const leaked = {
    ...binding.context,
    candidates: binding.context.candidates.map((candidate, index) => index === 0
      ? { ...candidate, context: { leaked: "GO:0000001" } }
      : candidate),
  };
  assert.throws(() => validateGOLevelJevContext({
    aggregation: hostAggregation,
    aspect: "molecular_function",
    sourceCards: binding.cards,
    context: leaked,
  }), /GO identifier/);
});

test("choice probabilities are normalized into a deterministic rank", () => {
  const binding = buildGOLevelJevBinding({ aggregation: aggregation(), aspect: "molecular_function" });
  const [first, second] = binding.cards.map(card => card.cardToken);
  const response = {
    model: binding.request.model,
    answers: {
      [`rank_${binding.aspect}`]: {
        type: "choice", choice: second, confidence: 0.9,
        probabilities: { [first]: 0.2, [second]: 0.6 },
      },
    },
  };
  const result = normalizeGOLevelJevResponse({ binding, response, audit: audit(binding), modeUsed: "replay" });
  assert.equal(result.answers.length, 2);
  assert.equal(result.answers[0]?.rank, 1);
  assert.equal(result.answers[0]?.cardToken, second);
  assert.ok(Math.abs(result.answers[0].selectionProbability - 0.75) < 1e-12);
  assert.equal(result.answers[0].selected, true);
  assert.equal(result.answers.filter((answer) => answer.selected).length, 1);
  assert.match(result.resultHash, /^sha256:[a-f0-9]{64}$/);
});
