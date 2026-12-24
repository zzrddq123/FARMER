import { hashCanonical } from "./hash.js";
import {
  callJevSystemOne,
  type JevClientAudit,
  type JevChoiceQuestion,
  type JevP3ExecutionMode,
  type JevSystemOneRequest,
  type JevSystemOneResponse,
} from "./jev_client.js";
import {
  GO_LEVEL_ASPECTS,
  type GOLevelAggregation,
  type GOLevelAspect,
  type GOLevelEvidenceCard,
} from "./go_level_aggregation.js";
import {
  buildGOLevelJevContext,
  type GOLevelJevContext,
  type GOLevelJevGlobalEvidenceSummary,
} from "./jev_go_level_context.js";

/**
 * Jev's provider context limit is enforced before a live call.  The limit is
 * deliberately below the observed provider failure boundary, while leaving a
 * small margin for the request envelope and response instructions.  A
 * candidate may change the model-facing context, but it cannot make an
 * unbounded request that only fails after spending a live evaluator call.
 */
export const MAX_GO_LEVEL_JEV_REQUEST_BYTES = 72_000;

export interface GOLevelJevPolicy {
  modelId: string;
}

export const DEFAULT_GO_LEVEL_JEV_POLICY: GOLevelJevPolicy = {
  modelId: "typesafe-ai/jev",
};

export interface GOLevelJevState {
  schemaVersion: string;
  task: {
    domain: "protein_function_prediction";
    objective: string;
    rankingContract: string[];
    restrictions: string[];
  };
  target: {
    sequenceLength: number | null;
    structureAvailable: boolean;
  };
  board: {
    aspect: GOLevelAspect;
    candidateCount: number;
    candidates: Array<Record<string, unknown>>;
  };
  globalEvidenceSummary: GOLevelJevGlobalEvidenceSummary;
}

export interface GOLevelJevBinding {
  aggregation: GOLevelAggregation;
  aspect: GOLevelAspect;
  cards: GOLevelEvidenceCard[];
  context: GOLevelJevContext;
  state: GOLevelJevState;
  request: JevSystemOneRequest;
  stateHash: string;
  requestHash: string;
  cardTokenToGoId: Record<string, string>;
  policy: GOLevelJevPolicy;
}

export interface GOLevelJevAnswer {
  cardToken: string;
  goId: string;
  aspect: GOLevelAspect;
  termName: string;
  selectionProbability: number;
  confidence: number;
  selected: boolean;
  rank: number;
}

export interface GOLevelJevResult {
  schemaVersion: "farmer-jev-go-level-result.v1";
  aspect: GOLevelAspect;
  modelId: string;
  stateHash: string;
  requestHash: string;
  responseHash: string;
  modeUsed: JevP3ExecutionMode;
  answers: GOLevelJevAnswer[];
  audit: JevClientAudit;
  resultHash: string;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, limit = 320): string {
  return String(value ?? "")
    .replace(/GO:\d{7}/gi, "ontology concept")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function number(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bounded(value: unknown, fallback = 0): number {
  return Math.max(0, Math.min(1, number(value, fallback)));
}

function listwiseChoiceQuestion(
  cards: readonly GOLevelEvidenceCard[],
  contextCandidates: readonly Record<string, unknown>[],
): JevChoiceQuestion {
  const hypothesisByToken = new Map(contextCandidates.map((candidate) => [String(candidate.cardToken), String(candidate.hypothesis ?? "")]));
  return {
    type: "choice",
    instructions: "Which single GO hypothesis on this shared aspect board has the strongest defensible support for the anonymous query protein? Compare all cards jointly. Preserve the candidate's raw support scale and reward specific, independent, convergent T0 evidence. Treat provenance as corroboration only when it is independent and capped; discount duplicated observations, broad family terms, unsupported ancestors, sibling ties, and contradictions. A generic or shallow term must have independent or direct support before outranking a supported descendant. Return probabilities over the complete board so the host can derive a relative ranking. Do not invent a hypothesis.",
    criteria: Object.fromEntries(cards.map((card) => [
      card.cardToken,
      `Candidate hypothesis: ${text(hypothesisByToken.get(card.cardToken) ?? card.termName, 180)}. Use its evidence card in state and compare it with every other option.`,
    ])),
  };
}

function genericCard(card: GOLevelEvidenceCard): boolean {
  if (card.ontologyDepth === null) return false;
  const depth = card.ontologyDepth;
  const modalities = [card.sequenceHitCount, card.structureHitCount, card.biolmLinkCount, card.annotationDonorCount]
    .filter((count) => count > 0).length;
  const corroborated = card.directTransferCount > 0
    || card.independentDonorCount >= 2
    || card.provenanceRoots.length >= 2
    || modalities >= 2;
  return depth <= 1 && !corroborated;
}

function specificityTieBreak(left: GOLevelJevAnswer, right: GOLevelJevAnswer, cards: ReadonlyMap<string, GOLevelEvidenceCard>): number {
  const leftCard = cards.get(left.cardToken);
  const rightCard = cards.get(right.cardToken);
  if (!leftCard || !rightCard) return left.cardToken.localeCompare(right.cardToken);
  const leftGeneric = genericCard(leftCard);
  const rightGeneric = genericCard(rightCard);
  if (leftGeneric !== rightGeneric) return leftGeneric ? 1 : -1;
  return (rightCard.ontologyDepth ?? -1) - (leftCard.ontologyDepth ?? -1)
    || rightCard.directTransferCount - leftCard.directTransferCount
    || rightCard.independentDonorCount - leftCard.independentDonorCount
    || (rightCard.candidatePriorMax ?? -1) - (leftCard.candidatePriorMax ?? -1)
    || left.cardToken.localeCompare(right.cardToken);
}

// Jev probabilities remain the primary ranking signal. A small bounded
// margin lets host evidence specificity resolve score plateaus without
// turning the tie policy into score rescaling or a new threshold.
const SPECIFICITY_TIE_MARGIN = 0.02;

function validatePolicy(policy: GOLevelJevPolicy): GOLevelJevPolicy {
  if (!policy.modelId.trim()) throw new Error("GO-level Jev modelId must be non-empty");
  return policy;
}

const CARD_KEYS = new Set([
  "cardToken", "hypothesis", "aspect", "ontology", "support", "representativeDonor",
  "moreDonors", "provenanceCount", "context",
]);
const ONTOLOGY_KEYS = new Set(["depth"]);
const SUPPORT_KEYS = new Set([
  "donors", "sequence", "structure", "biolm", "annotations", "evidenceCodes", "references",
  "direct", "auxiliary", "negative", "candidatePrior",
]);
const MODALITY_KEYS = new Set(["n", "identity", "coverage", "tm", "cosine", "links", "models"]);
const DONOR_KEYS = new Set([
  "name", "organism", "sequenceIdentity", "structureTm", "bioLMCosine", "annotation",
]);
const GLOBAL_KEYS = new Set([
  "uniqueGoTerms", "candidateRows", "biolmLinks", "biolmContexts", "uniprotAnnotations",
  "sequenceHits", "structureHits", "aggregationHash", "ontology",
]);

function finiteNonnegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${label} must be finite and non-negative`);
  return value;
}

function assertKnownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${label} contains unsupported key: ${key}`);
}

function assertSafeContextValue(value: unknown, label: string, depth = 0): void {
  if (depth > 5) throw new Error(`${label} is too deeply nested`);
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value.length > 2_000) throw new Error(`${label} contains an overlong string`);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 128) throw new Error(`${label} contains too many entries`);
    value.forEach((item, index) => assertSafeContextValue(item, `${label}[${index}]`, depth + 1));
    return;
  }
  if (value && typeof value === "object") {
    const objectValue = value as Record<string, unknown>;
    if (Object.keys(objectValue).length > 64) throw new Error(`${label} contains too many fields`);
    for (const [key, item] of Object.entries(objectValue)) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) throw new Error(`${label} contains an invalid field name`);
      assertSafeContextValue(item, `${label}.${key}`, depth + 1);
    }
    return;
  }
  throw new Error(`${label} contains an unsupported value`);
}

function assertNoHostIdentifiers(value: unknown, aggregation: GOLevelAggregation, label: string): void {
  const serialized = JSON.stringify(value);
  if (/GO:\d{7}/i.test(serialized)) throw new Error(`${label} exposes a GO identifier to Jev`);
  const forbidden = [...aggregation.hostEvidenceIds, aggregation.target.proteinId ?? ""].filter(Boolean);
  for (const token of forbidden) if (serialized.includes(token)) throw new Error(`${label} exposes a host identifier to Jev`);
}

/**
 * Host-side invariant for the candidate-editable context projection.
 *
 * This check intentionally lives beside the binding/request code rather than
 * in `jev_go_level_context.ts`: the latter is the self-improvement surface.
 */
export function validateGOLevelJevContext(input: {
  aggregation: GOLevelAggregation;
  aspect: GOLevelAspect;
  sourceCards: readonly GOLevelEvidenceCard[];
  context: GOLevelJevContext;
}): void {
  const sourceTokens = input.sourceCards.map((card) => card.cardToken);
  const sourceSet = new Set(sourceTokens);
  const candidates = input.context.candidates;
  if (!Array.isArray(candidates) || candidates.length !== sourceTokens.length) {
    throw new Error("Jev context must preserve the complete host candidate board");
  }
  const seen = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error(`Jev candidate ${index} must be an object`);
    assertKnownKeys(candidate, CARD_KEYS, `Jev candidate ${index}`);
    const token = candidate.cardToken;
    if (typeof token !== "string" || !sourceSet.has(token) || seen.has(token)) throw new Error(`Jev candidate ${index} has an invalid or duplicate cardToken`);
    seen.add(token);
    if (candidate.aspect !== input.aspect) throw new Error(`Jev candidate ${index} has the wrong aspect`);
    if (typeof candidate.hypothesis !== "string" || !candidate.hypothesis.trim()) throw new Error(`Jev candidate ${index} has no hypothesis`);
    const ontology = candidate.ontology;
    if (ontology !== undefined) {
      if (!ontology || typeof ontology !== "object" || Array.isArray(ontology)) throw new Error(`Jev candidate ${index}.ontology is invalid`);
      const ontologyObject = ontology as Record<string, unknown>;
      assertKnownKeys(ontologyObject, ONTOLOGY_KEYS, `Jev candidate ${index}.ontology`);
      if (ontologyObject.depth !== null && ontologyObject.depth !== undefined) finiteNonnegative(ontologyObject.depth, `Jev candidate ${index}.ontology.depth`);
    }
    const support = candidate.support;
    if (support !== undefined) {
      if (!support || typeof support !== "object" || Array.isArray(support)) throw new Error(`Jev candidate ${index}.support is invalid`);
      assertKnownKeys(support as Record<string, unknown>, SUPPORT_KEYS, `Jev candidate ${index}.support`);
      for (const key of ["donors", "annotations", "references", "direct", "auxiliary", "negative"] as const) {
        if ((support as Record<string, unknown>)[key] !== undefined) finiteNonnegative((support as Record<string, unknown>)[key], `Jev candidate ${index}.support.${key}`);
      }
      for (const key of ["sequence", "structure", "biolm"] as const) {
        const modality = (support as Record<string, unknown>)[key];
        if (modality === undefined) continue;
        if (!modality || typeof modality !== "object" || Array.isArray(modality)) throw new Error(`Jev candidate ${index}.support.${key} is invalid`);
        assertKnownKeys(modality as Record<string, unknown>, MODALITY_KEYS, `Jev candidate ${index}.support.${key}`);
        for (const [field, value] of Object.entries(modality as Record<string, unknown>)) {
          if (field === "n") finiteNonnegative(value, `Jev candidate ${index}.support.${key}.${field}`);
          else if (value !== null && value !== undefined) finiteNonnegative(value, `Jev candidate ${index}.support.${key}.${field}`);
        }
      }
      for (const key of ["evidenceCodes"] as const) {
        const value = (support as Record<string, unknown>)[key];
        if (value !== undefined) assertSafeContextValue(value, `Jev candidate ${index}.support.${key}`);
      }
      if ((support as Record<string, unknown>).candidatePrior !== undefined && (support as Record<string, unknown>).candidatePrior !== null) {
        finiteNonnegative((support as Record<string, unknown>).candidatePrior, `Jev candidate ${index}.support.candidatePrior`);
      }
    }
    const donor = candidate.representativeDonor;
    if (donor !== undefined && donor !== null) {
      if (!donor || typeof donor !== "object" || Array.isArray(donor)) throw new Error(`Jev candidate ${index}.representativeDonor is invalid`);
      assertKnownKeys(donor as Record<string, unknown>, DONOR_KEYS, `Jev candidate ${index}.representativeDonor`);
      assertSafeContextValue(donor, `Jev candidate ${index}.representativeDonor`);
    }
    for (const key of ["moreDonors", "provenanceCount"] as const) {
      if (candidate[key] !== undefined) finiteNonnegative(candidate[key], `Jev candidate ${index}.${key}`);
    }
    if (candidate.context !== undefined) assertSafeContextValue(candidate.context, `Jev candidate ${index}.context`);
    assertNoHostIdentifiers(candidate, input.aggregation, `Jev candidate ${index}`);
  }
  if (seen.size !== sourceSet.size) throw new Error("Jev context dropped or added a candidate token");

  const summary = input.context.globalEvidenceSummary;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) throw new Error("Jev global evidence summary is invalid");
  assertKnownKeys(summary as unknown as Record<string, unknown>, GLOBAL_KEYS, "Jev global evidence summary");
  const sourceSummary = input.aggregation.summary;
  const boundedCounts: Array<[string, unknown, number]> = [
    ["uniqueGoTerms", summary.uniqueGoTerms, sourceSummary.uniqueGoTerms],
    ["candidateRows", summary.candidateRows, sourceSummary.inputCandidateRows],
    ["biolmLinks", summary.biolmLinks, sourceSummary.inputBioLMLinks],
    ["biolmContexts", summary.biolmContexts, sourceSummary.inputBioLMDomainContexts],
    ["uniprotAnnotations", summary.uniprotAnnotations, sourceSummary.inputUniProtAnnotations],
    ["sequenceHits", summary.sequenceHits, sourceSummary.sequenceHits],
    ["structureHits", summary.structureHits, sourceSummary.structureHits],
  ];
  for (const [key, value, upper] of boundedCounts) {
    const parsed = finiteNonnegative(value, `Jev global evidence summary.${key}`);
    if (parsed > upper) throw new Error(`Jev global evidence summary.${key} exceeds host evidence`);
  }
  if (summary.aggregationHash !== input.aggregation.aggregationHash) throw new Error("Jev global evidence summary aggregation hash changed");
  if (JSON.stringify(summary.ontology) !== JSON.stringify(input.aggregation.ontology)) throw new Error("Jev global evidence summary ontology binding changed");
  assertNoHostIdentifiers(summary, input.aggregation, "Jev global evidence summary");
}

function boardCards(aggregation: GOLevelAggregation, aspect: GOLevelAspect): GOLevelEvidenceCard[] {
  return aggregation.cardsByAspect[aspect]
    .slice()
    .sort((left, right) => left.cardToken.localeCompare(right.cardToken));
}

/** Build one joint board request for one GO aspect. */
export function buildGOLevelJevBinding(input: {
  aggregation: GOLevelAggregation;
  aspect: GOLevelAspect;
  cards?: GOLevelEvidenceCard[];
  policy?: Partial<GOLevelJevPolicy>;
  stateSchema?: string;
}): GOLevelJevBinding {
  if (!(GO_LEVEL_ASPECTS as readonly string[]).includes(input.aspect)) throw new Error(`Unknown GO-level aspect: ${input.aspect}`);
  const policy = validatePolicy({ ...DEFAULT_GO_LEVEL_JEV_POLICY, ...input.policy });
  const sourceCards = (input.cards ?? boardCards(input.aggregation, input.aspect)).slice()
    .sort((left, right) => left.cardToken.localeCompare(right.cardToken));
  const context = buildGOLevelJevContext({ aggregation: input.aggregation, aspect: input.aspect, cards: sourceCards });
  validateGOLevelJevContext({ aggregation: input.aggregation, aspect: input.aspect, sourceCards, context });
  const sourceByToken = new Map(sourceCards.map((card) => [card.cardToken, card] as const));
  const cards = context.candidates.map((candidate) => sourceByToken.get(String(candidate.cardToken)))
    .filter((card): card is GOLevelEvidenceCard => Boolean(card));
  if (cards.length !== sourceCards.length) throw new Error("Jev context card order could not be mapped to host cards");
  const state: GOLevelJevState = {
    schemaVersion: input.stateSchema ?? "farmer-jev-go-level-state.v1",
    task: {
      domain: "protein_function_prediction",
      objective: "Rank the broad T0-supported GO hypotheses for a future T1 annotation. Treat each aspect as one shared board: compare sibling cards, reward independent convergent evidence, and penalize correlated or contradictory support.",
      rankingContract: [
        "Every card on this board is visible at the same time; assign ordinal support scores that are meaningful relative to the other cards.",
        "A high sequence or structure similarity is useful only together with donor annotation and specificity; do not transfer a broad family term as a specific function without support.",
        "Evidence from one donor or one provenance root is correlated. Count independent donors and modalities, not duplicated rows.",
        "The host will sort the returned scores into a rank and retain the original evidence mapping; the score is not a calibrated probability.",
      ],
      restrictions: [
        "The target is anonymous; do not infer or reveal its identity.",
        "Use only the cards and evidence summaries in this state. Do not invent GO concepts, donors, references, or evidence.",
        "Do not treat the deterministic candidate prior as ground truth.",
        "The host, not Jev, owns GO-ID mapping, ontology closure, hard transfer gates, and final thresholding.",
      ],
    },
    target: {
      sequenceLength: input.aggregation.target.sequenceLength,
      structureAvailable: input.aggregation.target.structureAvailable,
    },
    board: {
      aspect: input.aspect,
      candidateCount: cards.length,
      candidates: context.candidates,
    },
    globalEvidenceSummary: context.globalEvidenceSummary,
  };
  const questions = {
    [`rank_${input.aspect}`]: listwiseChoiceQuestion(cards, context.candidates),
  };
  const request: JevSystemOneRequest = {
    state: state as unknown as Record<string, unknown>,
    model: policy.modelId,
    questions,
  };
  const requestBytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  if (requestBytes > MAX_GO_LEVEL_JEV_REQUEST_BYTES) {
    throw new Error(`GO-level Jev request context exceeds bounded provider budget: ${requestBytes} bytes > ${MAX_GO_LEVEL_JEV_REQUEST_BYTES}`);
  }
  return {
    aggregation: input.aggregation,
    aspect: input.aspect,
    cards,
    context,
    state,
    request,
    stateHash: hashCanonical(state),
    requestHash: hashCanonical(request),
    cardTokenToGoId: Object.fromEntries(cards.map((card) => [card.cardToken, card.goId])),
    policy,
  };
}

function normalizedChoiceProbabilities(value: unknown, cardTokens: readonly string[]): Record<string, number> {
  const raw = object(value);
  const probabilities: Record<string, number> = {};
  let total = 0;
  for (const cardToken of cardTokens) {
    const probability = bounded(raw[cardToken], 0);
    probabilities[cardToken] = probability;
    total += probability;
  }
  if (total === 0) {
    if (cardTokens[0]) probabilities[cardTokens[0]] = 1;
    return probabilities;
  }
  for (const cardToken of cardTokens) probabilities[cardToken] /= total;
  return probabilities;
}

function answerObject(response: JevSystemOneResponse, key: string): Record<string, unknown> {
  const answers = object(response.answers);
  return object(answers[key]);
}

/** Normalize the native Choice response and create a deterministic listwise rank. */
export function normalizeGOLevelJevResponse(input: {
  binding: GOLevelJevBinding;
  response: JevSystemOneResponse;
  audit: JevClientAudit;
  modeUsed: JevP3ExecutionMode;
}): GOLevelJevResult {
  const questionKey = `rank_${input.binding.aspect}`;
  const answer = answerObject(input.response, questionKey);
  const cardTokens = input.binding.cards.map((card) => card.cardToken);
  const raw = object(answer.probabilities);
  if (!cardTokens.includes(String(answer.choice)) ||
      !cardTokens.every(token => typeof raw[token] === "number" && Number.isFinite(raw[token]) && raw[token] >= 0 && raw[token] <= 1) ||
      !cardTokens.some(token => Number(raw[token]) > 0)) {
    throw new Error("Missing or invalid choice probabilities");
  }
  const probabilities = normalizedChoiceProbabilities(raw, cardTokens);
  const selectedToken = typeof answer.choice === "string" ? answer.choice : "";
  const rows = input.binding.cards.map((card) => {
    return {
      cardToken: card.cardToken,
      goId: card.goId,
      aspect: card.aspect,
      termName: card.termName,
      selectionProbability: probabilities[card.cardToken] ?? 0,
      confidence: bounded(answer.confidence, 0),
      selected: selectedToken === card.cardToken,
      rank: 0,
    } satisfies GOLevelJevAnswer;
  });
  const cardsByToken = new Map(input.binding.cards.map((card) => [card.cardToken, card] as const));
  rows.sort((left, right) => {
    const probabilityDelta = right.selectionProbability - left.selectionProbability;
    if (Math.abs(probabilityDelta) > SPECIFICITY_TIE_MARGIN) return probabilityDelta;
    return right.confidence - left.confidence
      || specificityTieBreak(left, right, cardsByToken);
  });
  rows.forEach((row, index) => { row.rank = index + 1; });
  const content = {
    schemaVersion: "farmer-jev-go-level-result.v1" as const,
    aspect: input.binding.aspect,
    modelId: input.binding.policy.modelId,
    stateHash: input.binding.stateHash,
    requestHash: input.binding.requestHash,
    responseHash: input.audit.responseHash,
    modeUsed: input.modeUsed,
    answers: rows,
    audit: input.audit,
  };
  return { ...content, resultHash: `sha256:${hashCanonical(content)}` };
}

export async function executeGOLevelJev(input: {
  binding: GOLevelJevBinding;
  env: NodeJS.ProcessEnv;
  mode?: JevP3ExecutionMode;
}): Promise<{ result: GOLevelJevResult; response: JevSystemOneResponse | null; audit: JevClientAudit }> {
  const mode = input.mode ?? (input.env.JEV_P3_MODE?.trim().toLowerCase() || "live");
  if (mode !== "live" && mode !== "replay" && mode !== "not_called") {
    throw new Error("Unsupported Jev execution mode");
  }
  const client = await callJevSystemOne({
    request: input.binding.request,
    requestHash: input.binding.requestHash,
    mode,
    env: input.env,
  });
  if (!client.response) throw new Error("GO-level Jev execution produced no response");
  const result = normalizeGOLevelJevResponse({
    binding: input.binding,
    response: client.response,
    audit: client.audit,
    modeUsed: client.audit.modeUsed,
  });
  return { result, response: client.response, audit: client.audit };
}

export function goLevelRankTsv(result: GOLevelJevResult): string {
  const lines = ["rank\tgo_id\taspect\tterm_name\tselection_probability\tselected\tconfidence\tcard_token"];
  for (const row of result.answers) {
    lines.push([
      row.rank,
      row.goId,
      row.aspect,
      text(row.termName, 220).replace(/[\t\r\n]/g, " "),
      row.selectionProbability.toFixed(6),
      row.selected,
      row.confidence.toFixed(6),
      row.cardToken,
    ].join("\t"));
  }
  return `${lines.join("\n")}\n`;
}
