import {
  toJevGOLevelCard,
  type GOLevelAggregation,
  type GOLevelAspect,
  type GOLevelEvidenceCard,
} from "./go_level_aggregation.js";

/**
 * Candidate-owned Jev context surface.
 *
 * This module is deliberately small and data-only.  A self-improvement round
 * may change how the already materialized host evidence is selected, ordered,
 * summarized, or serialized for Jev.  It may not change the host candidate
 * set, GO mapping, ontology closure, or final score mapping: those invariants
 * are checked by `jev_go_level_rank.ts` after this function returns.
 */

export interface GOLevelJevGlobalEvidenceSummary {
  uniqueGoTerms: number;
  candidateRows: number;
  biolmLinks: number;
  biolmContexts: number;
  uniprotAnnotations: number;
  sequenceHits: number;
  structureHits: number;
  aggregationHash: string;
  ontology: GOLevelAggregation["ontology"];
}

export interface GOLevelJevContext {
  /** Opaque candidate cards.  The host validates this token set. */
  candidates: Array<Record<string, unknown>>;
  /** Aggregate evidence context.  The host validates its closed shape. */
  globalEvidenceSummary: GOLevelJevGlobalEvidenceSummary;
}

export interface GOLevelJevContextInput {
  aggregation: GOLevelAggregation;
  aspect: GOLevelAspect;
  cards: readonly GOLevelEvidenceCard[];
}

function defaultGlobalEvidenceSummary(aggregation: GOLevelAggregation): GOLevelJevGlobalEvidenceSummary {
  return {
    uniqueGoTerms: aggregation.summary.uniqueGoTerms,
    candidateRows: aggregation.summary.inputCandidateRows,
    biolmLinks: aggregation.summary.inputBioLMLinks,
    biolmContexts: aggregation.summary.inputBioLMDomainContexts,
    uniprotAnnotations: aggregation.summary.inputUniProtAnnotations,
    sequenceHits: aggregation.summary.sequenceHits,
    structureHits: aggregation.summary.structureHits,
    aggregationHash: aggregation.aggregationHash,
    ontology: aggregation.ontology,
  };
}

/**
 * Default context projection.  Keep this function easy to replace in an RSI
 * candidate: improvements should operate on `cards` and the aggregate facts,
 * rather than reaching into evaluator data or making new evidence requests.
 */
function compactNumber(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Use corroboration as a bounded signal when selecting cards for detailed context.
 * Jev receives the original candidate prior in support.candidatePrior.
 */
function boundedCorroboration(card: GOLevelEvidenceCard): number {
  const independent = Math.min(card.independentDonorCount, 4) * 0.0125;
  const provenance = Math.min(card.provenanceRoots.length, 4) * 0.01;
  const modalities = Math.min(
    Number(card.sequenceHitCount > 0)
      + Number(card.structureHitCount > 0)
      + Number(card.biolmLinkCount > 0)
      + Number(card.annotationDonorCount > 0),
    4,
  ) * 0.0075;
  const direct = Math.min(card.directTransferCount, 3) * 0.01;
  return Math.min(0.1, independent + provenance + modalities + direct);
}

function hasIndependentCorroboration(card: GOLevelEvidenceCard): boolean {
  const modalities = [card.sequenceHitCount, card.structureHitCount, card.biolmLinkCount, card.annotationDonorCount]
    .filter((count) => count > 0).length;
  return card.directTransferCount > 0
    || card.independentDonorCount >= 2
    || card.provenanceRoots.length >= 2
    || modalities >= 2;
}

function genericPenalty(card: GOLevelEvidenceCard): number {
  if (card.ontologyDepth === null) return 0;
  const depth = card.ontologyDepth;
  const corroborated = hasIndependentCorroboration(card);
  // Root and shallow terms need independent corroboration before they can
  // outrank a supported descendant. Cards without a bound ontology depth stay
  // neutral so missing snapshot metadata cannot suppress specific evidence.
  if (corroborated || depth > 1) return 0;
  return depth <= 1 ? 70 : 0;
}

/**
 * Rank cards for context retention without changing the host board. Deeper
 * terms and the strongest raw candidate prior are preferred, while bounded
 * independent corroboration prevents sparse specific evidence being displaced
 * by redundant broad evidence.
 */
function retentionPriority(card: GOLevelEvidenceCard): number {
  const depth = card.ontologyDepth ?? 0;
  const independent = card.independentDonorCount;
  const modalities = Number(card.sequenceHitCount > 0)
    + Number(card.structureHitCount > 0)
    + Number(card.biolmLinkCount > 0)
    + Number(card.annotationDonorCount > 0);
  const rawPrior = card.candidatePriorMax ?? 0;
  const corroboration = boundedCorroboration(card);
  const specificity = depth * 1_000
    + card.directTransferCount * 80
    + modalities * 25
    + Math.min(independent, 8) * 8
    + Math.min(card.candidateSourceCount, 8)
    + rawPrior * 100
    + corroboration * 100;
  return specificity - Math.min(independent, 4) * 3 - genericPenalty(card);
}

function specificityBucket(card: GOLevelEvidenceCard): "specific" | "corroborated" | "prior" | "other" {
  if ((card.ontologyDepth ?? 0) >= 2) return "specific";
  if (hasIndependentCorroboration(card)) return "corroborated";
  if (card.candidatePriorMax !== null) return "prior";
  return "other";
}

/**
 * Preserve the admission facts that decide whether a card is deferred when
 * verbose donor context is compressed. These are aggregate, host-derived
 * properties; they do not expose identifiers or add evidence.
 */
function deferredContext(card: GOLevelEvidenceCard): Record<string, unknown> {
  const modalities = [card.sequenceHitCount, card.structureHitCount, card.biolmLinkCount, card.annotationDonorCount]
    .filter((count) => count > 0).length;
  const bucket = specificityBucket(card);
  return {
    specificity: bucket,
    evidenceDiversity: modalities,
    independentDonors: Math.min(card.independentDonorCount, 8),
    provenanceRoots: Math.min(card.provenanceRoots.length, 8),
    deferred: bucket === "other" || bucket === "prior",
  };
}

/**
 * Reserve a small, deterministic rich-context quota for different evidence
 * shapes before filling by the aggregate priority.  This prevents a dense
 * molecular-function board from consuming every rich slot and leaving sparse
 * process/component hypotheses with only their lossy representation.
 */
function chooseRichIndices(
  cards: readonly GOLevelEvidenceCard[],
  ranked: readonly { index: number; priority: number; token: string }[],
): Set<number> {
  const quota = Math.min(cards.length, Math.max(4, Math.ceil(cards.length * 0.35)));
  const chosen = new Set<number>();
  // Reserve most rich slots for specific or independently corroborated cards,
  // but retain a small deterministic slot for deferred prior-only evidence.
  // The complete roster still travels in compact form, so this is a context
  // allocation policy rather than a candidate admission gate.
  const caps: Record<ReturnType<typeof specificityBucket>, number> = {
    specific: Math.max(1, Math.ceil(quota * 0.45)),
    corroborated: Math.max(1, Math.ceil(quota * 0.35)),
    prior: Math.max(1, Math.floor(quota * 0.15)),
    other: Math.max(1, quota),
  };
  for (const bucket of ["specific", "corroborated", "prior", "other"] as const) {
    for (const item of ranked) {
      if (chosen.size >= quota) return chosen;
      if (specificityBucket(cards[item.index]!) !== bucket || chosen.has(item.index)) continue;
      const used = [...chosen].filter((index) => specificityBucket(cards[index]!) === bucket).length;
      if (used < caps[bucket]) chosen.add(item.index);
    }
  }
  for (const item of ranked) {
    chosen.add(item.index);
    if (chosen.size >= quota) break;
  }
  return chosen;
}

/**
 * Keep the complete opaque candidate roster, but omit verbose optional fields
 * from lower-priority cards when the provider budget requires compression.
 * Independent support, provenance, modality counts, and transfer counts stay
 * available for every card so compression cannot turn evidence into an
 * ungrounded hypothesis.
 */
function compactJevCard(card: GOLevelEvidenceCard): Record<string, unknown> {
  const full = toJevGOLevelCard(card);
  const support = (full.support ?? {}) as Record<string, unknown>;
  const compactModality = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    if (typeof source.n === "number") result.n = source.n;
    for (const key of ["identity", "coverage", "tm", "cosine"] as const) {
      const number = source[key];
      if (typeof number === "number" && Number.isFinite(number)) result[key] = compactNumber(number);
    }
    for (const key of ["links", "models"] as const) {
      const number = source[key];
      if (typeof number === "number" && Number.isFinite(number)) result[key] = number;
    }
    return Object.keys(result).length ? result : undefined;
  };
  const compactSupport: Record<string, unknown> = {};
  for (const key of ["donors", "annotations", "references", "direct", "auxiliary", "negative", "candidatePrior"] as const) {
    if (support[key] !== undefined && support[key] !== null) compactSupport[key] = support[key];
  }
  for (const key of ["sequence", "structure", "biolm"] as const) {
    const modality = compactModality(support[key]);
    if (modality) compactSupport[key] = modality;
  }
  return {
    cardToken: full.cardToken,
    hypothesis: full.hypothesis,
    aspect: full.aspect,
    ontology: full.ontology,
    support: compactSupport,
    moreDonors: full.moreDonors,
    provenanceCount: full.provenanceCount,
    context: deferredContext(card),
  };
}

function candidateBytes(candidates: readonly Record<string, unknown>[]): number {
  return Buffer.byteLength(JSON.stringify(candidates), "utf8");
}

export function buildGOLevelJevContext(input: GOLevelJevContextInput): GOLevelJevContext {
  const cards = input.cards
    .slice()
    .sort((left, right) => left.cardToken.localeCompare(right.cardToken));
  const fullCandidates = cards.map((card) => ({
    ...toJevGOLevelCard(card),
    context: deferredContext(card),
  }));
  if (cards.length === 0) {
    return { candidates: [], globalEvidenceSummary: defaultGlobalEvidenceSummary(input.aggregation) };
  }

  // A fixed candidate quota reserves rich context for diverse, specific terms.
  // The roster itself is never truncated or reordered.
  const ranked = cards
    .map((card, index) => ({ index, priority: retentionPriority(card), token: card.cardToken }))
    .sort((left, right) => (right.priority - left.priority) || left.token.localeCompare(right.token));
  const rich = chooseRichIndices(cards, ranked);
  const candidates = fullCandidates.map((candidate, index) => rich.has(index) ? candidate : compactJevCard(cards[index]));

  // Keep a generous margin for the state/question envelope. If a very wide
  // board still exceeds it, progressively compact the least informative rich
  // cards; all cards and their support counts remain present.
  const targetBytes = 42_000;
  if (candidateBytes(candidates) > targetBytes) {
    for (const item of ranked.slice().reverse()) {
      if (!rich.has(item.index)) continue;
      candidates[item.index] = compactJevCard(cards[item.index]);
      if (candidateBytes(candidates) <= targetBytes) break;
    }
  }
  return {
    candidates,
    globalEvidenceSummary: defaultGlobalEvidenceSummary(input.aggregation),
  };
}
