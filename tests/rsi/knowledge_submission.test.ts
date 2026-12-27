import assert from "node:assert/strict";
import test from "node:test";

import { assertKnowledgeStageSubmission, type MethodResearchPolicy } from "../../src/outer/autonomous/production_worker.js";

const policy: MethodResearchPolicy = {
  scope: "function_prediction_process_or_method_improvement",
  targetSpecificResearch: "forbidden",
  scholarlySourceTiers: ["q1_journal", "top_venue"],
  minimumIndependentScholarlySources: 2,
  officialDocumentationRole: "implementation_details_only",
  unadmittedSources: ["preprints", "blogs", "forums", "vendor_marketing"],
};
const diagnosis = {
  primaryProblemSource: "implementation_or_pipeline",
  secondaryProblemSources: [],
  rootCauseRationale: "The training comparison shows a recurring omission.",
  researchRequired: false,
  researchScope: null,
  researchQuestions: [],
  stopReason: null,
};
const review = {
  reviewedItemCount: 2, correctItemCount: 1, partialItemCount: 1, missedItemCount: 0,
  recurringFailureModes: ["Partial matches"], optimizationImplications: ["Investigate omissions"],
};
const basis = {
  reviewedItemCount: 2, targetedFailureModes: ["Partial matches"], intendedMechanism: "Reduce omissions",
};

test("a bound diagnostic must be read even if the submission already contains a review or basis", () => {
  const reviewed = { ...diagnosis, trainingDiagnosticReview: review };
  const plan = { trainingDiagnosticBasis: basis };
  for (const [stage, payload] of [["diagnose", reviewed], ["plan", plan]] as const) {
    assert.throws(() => assertKnowledgeStageSubmission(stage, payload, policy, false), /training_diagnostic_read/);
    assertKnowledgeStageSubmission(stage, payload, policy, true);
  }
});

test("diagnosis and planning require a complete review or basis only when feedback is bound", () => {
  assertKnowledgeStageSubmission("diagnose", diagnosis, policy, undefined);
  assertKnowledgeStageSubmission("plan", {}, policy, undefined);
  assertKnowledgeStageSubmission("research", {}, policy, undefined);
  for (const trainingDiagnosticReview of [undefined, { ...review, recurringFailureModes: [] }]) {
    assert.throws(() => assertKnowledgeStageSubmission("diagnose", { ...diagnosis, trainingDiagnosticReview }, policy, true), /trainingDiagnosticReview/);
  }
  for (const trainingDiagnosticBasis of [undefined, { ...basis, targetedFailureModes: [] }]) {
    assert.throws(() => assertKnowledgeStageSubmission("plan", { trainingDiagnosticBasis }, policy, true), /trainingDiagnosticBasis/);
  }
});

test("no_safe_action must be exclusive and justified, and a valid stop remains a stop", () => {
  const stop = { ...diagnosis, primaryProblemSource: "no_safe_action", stopReason: "Insufficient support for a revision." };
  for (const invalid of [{ ...stop, stopReason: null }, { ...stop, secondaryProblemSources: ["evaluation_or_measurement"] }]) {
    assert.throws(() => assertKnowledgeStageSubmission("diagnose", invalid, policy, undefined), /no_safe_action/);
  }
  assertKnowledgeStageSubmission("diagnose", Object.freeze(stop), policy, undefined);
});

test("a diagnosis can correct inconsistent research routing before submission", () => {
  const gap = { ...diagnosis, secondaryProblemSources: ["method_or_tool_capability"] };
  assert.throws(() => assertKnowledgeStageSubmission("diagnose", gap, policy, undefined), /Research routing/);
  assertKnowledgeStageSubmission("diagnose", {
    ...gap, researchRequired: true, researchScope: policy.scope,
    researchQuestions: ["Which methods measure uncertainty in evidence aggregation?"],
  }, policy, undefined);
});
