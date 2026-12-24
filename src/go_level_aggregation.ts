import { canonicalAccession, donorAccession } from "./accession.js";
import { hashCanonical } from "./hash.js";

/**
 * GO evidence aggregation for FARMER.
 *
 * The input is deliberately `Record<string, unknown>` rather than the
 * prediction types.  This lets FARMER consume both the full evidence
 * bundle and the blind evidence bundle while keeping evaluator-owned labels
 * outside the model state.  GO IDs and raw evidence IDs remain in the host
 * artifact; the Jev view uses opaque card/evidence/donor tokens.
 */

export const GO_LEVEL_ASPECTS = [
  "molecular_function",
  "biological_process",
  "cellular_component",
  "unknown",
] as const;

export type GOLevelAspect = typeof GO_LEVEL_ASPECTS[number];

export interface GOLevelAggregationOptions {
  evidenceBundle: Record<string, unknown>;
  ontologySnapshot?: Record<string, unknown>;
  prediction?: Record<string, unknown>;
  donorPolicy?: "canonical" | "per_source";
  aggregationSchema?: string;
}

export interface GOLevelDonorCard {
  donorToken: string;
  donorKey: string;
  providerKinds: string[];
  proteinName: string | null;
  organism: string | null;
  taxonId: number | null;
  sequenceHitCount: number;
  maxSequenceIdentity: number | null;
  maxSequenceCoverage: number | null;
  maxStructureTm: number | null;
  maxStructureCoverage: number | null;
  maxBioLMCosine: number | null;
  bioLMModels: string[];
  evidenceCodeCounts: Record<string, number>;
  referenceCount: number;
  positiveEvidenceCount: number;
  negativeEvidenceCount: number;
  transferEligibleCount: number;
  annotationSnippets: string[];
}

export interface GOLevelEvidenceCard {
  cardToken: string;
  goId: string;
  aspect: GOLevelAspect;
  termName: string;
  parentNames: string[];
  ontologyDepth: number | null;
  evidenceIds: string[];
  provenanceRoots: string[];
  donorCount: number;
  independentDonorCount: number;
  unresolvedDonorCount?: number;
  sequenceHitCount: number;
  structureHitCount: number;
  annotationDonorCount: number;
  biolmDonorCount: number;
  biolmLinkCount: number;
  biolmModelCount: number;
  maxSequenceIdentity: number | null;
  medianSequenceIdentity: number | null;
  maxSequenceCoverage: number | null;
  maxStructureTm: number | null;
  medianStructureTm: number | null;
  maxStructureCoverage: number | null;
  maxBioLMCosine: number | null;
  medianBioLMCosine: number | null;
  evidenceCodeCounts: Record<string, number>;
  providerCounts: Record<string, number>;
  sourceTypeCounts: Record<string, number>;
  referenceCount: number;
  directTransferCount: number;
  auxiliaryTransferCount: number;
  negativeConstraintCount: number;
  candidateSourceCount: number;
  candidatePriorMax: number | null;
  candidatePriorMean: number | null;
  candidateQueryCoverageMax: number | null;
  donors: GOLevelDonorCard[];
  reasons: string[];
}

export interface GOLevelAggregation {
  schemaVersion: string;
  evidenceSchemaVersion: string | null;
  target: {
    sequenceLength: number | null;
    structureAvailable: boolean;
    proteinId: string | null;
  };
  ontology: {
    dataVersion: string | null;
    sourceSha256: string | null;
    snapshotHash: string | null;
  };
  cards: GOLevelEvidenceCard[];
  cardsByAspect: Record<GOLevelAspect, GOLevelEvidenceCard[]>;
  summary: {
    inputCandidateRows: number;
    inputBioLMLinks: number;
    inputBioLMDomainContexts: number;
    inputUniProtAnnotations: number;
    sequenceHits: number;
    structureHits: number;
    uniqueGoTerms: number;
    uniqueDonors: number;
    aspectCounts: Record<GOLevelAspect, number>;
    deduplication: string[];
  };
  resourceBinding: Record<string, string>;
  hostEvidenceIds: string[];
  aggregationHash: string;
}

type JsonObject = Record<string, unknown>;

interface OntologyTerm {
  id: string;
  name: string;
  namespace: GOLevelAspect;
  parents: Array<{ parentId: string; relation: string }>;
}

interface DonorAccumulator {
  donorKey: string;
  providerKinds: Set<string>;
  proteinName: string | null;
  organism: string | null;
  taxonId: number | null;
  sequenceIdentities: number[];
  sequenceCoverages: number[];
  structureTms: number[];
  structureCoverages: number[];
  biolmCosines: number[];
  biolmModels: Set<string>;
  evidenceCodeCounts: Map<string, number>;
  referenceIds: Set<string>;
  positiveEvidenceCount: number;
  negativeEvidenceCount: number;
  transferEligibleCount: number;
  annotationSnippets: Set<string>;
  evidenceIds: Set<string>;
}

interface TermAccumulator {
  goId: string;
  aspect: GOLevelAspect;
  termName: string;
  parentNames: string[];
  ontologyDepth: number | null;
  evidenceIds: Set<string>;
  provenanceRoots: Set<string>;
  donors: Map<string, DonorAccumulator>;
  evidenceCodeCounts: Map<string, number>;
  providerCounts: Map<string, number>;
  sourceTypeCounts: Map<string, number>;
  referenceIds: Set<string>;
  directTransferCount: number;
  auxiliaryTransferCount: number;
  negativeConstraintCount: number;
  candidateSourceCount: number;
  candidatePriors: number[];
  candidateQueryCoverages: number[];
  sequenceHitCount: number;
  structureHitCount: number;
  biolmLinkCount: number;
  sequenceDonors: Set<string>;
  structureDonors: Set<string>;
  observations: Set<string>;
  canonical: boolean;
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function array(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function text(value: unknown, limit = 320): string {
  return String(value ?? "")
    .replace(/GO:\d{7}/gi, "ontology concept")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function rawText(value: unknown, limit = 320): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function finite(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function bounded(value: unknown, lower = 0, upper = 1): number | null {
  const parsed = finite(value);
  return parsed === null ? null : Math.max(lower, Math.min(upper, parsed));
}

function hitPriority(hit: JsonObject, kind: "sequence" | "structure"): number {
  if (kind === "sequence") {
    return (bounded(hit.percent_identity, 0, 100) ?? 0) * 1_000
      + (bounded(hit.query_coverage) ?? 0) * 100
      + (bounded(hit.subject_coverage) ?? 0) * 10;
  }
  return (bounded(hit.alignment_tm_score ?? hit.query_tm_score ?? hit.target_tm_score, 0, 1.5) ?? 0) * 1_000
    + (bounded(hit.query_coverage) ?? 0) * 100
    + (bounded(hit.target_coverage) ?? 0) * 10;
}

function integer(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set([...values].filter(Boolean))].sort();
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function rounded(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1_000_000) / 1_000_000;
}

function countMap(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function increment(map: Map<string, number>, key: string, amount = 1): void {
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + amount);
}

function normalizeAspect(value: unknown): GOLevelAspect {
  const normalized = rawText(value, 80).toLowerCase();
  if (["molecular_function", "molecular function", "f", "mf"].includes(normalized)) return "molecular_function";
  if (["biological_process", "biological process", "p", "bp"].includes(normalized)) return "biological_process";
  if (["cellular_component", "cellular component", "c", "cc"].includes(normalized)) return "cellular_component";
  return "unknown";
}

function goId(value: unknown): string | null {
  const match = /^GO:\d{7}$/i.exec(rawText(value, 40).split(/\s+/, 1)[0]);
  return match ? match[0].toUpperCase() : null;
}

function evidenceId(value: unknown, fallback: unknown): string {
  return rawText(value, 180) || `derived:${hashCanonical(fallback).slice(0, 24)}`;
}

function opaque(prefix: string, value: unknown): string {
  return `${prefix}_${hashCanonical(value).slice(0, 20)}`;
}

function annotationSnippets(item: JsonObject): string[] {
  const fields = ["function", "catalytic_activity", "subcellular_location", "pathway", "domain", "similarity"];
  const snippets: string[] = [];
  for (const field of fields) {
    const values = Array.isArray(item[field]) ? item[field] : item[field] === undefined ? [] : [item[field]];
    for (const value of values) {
      const snippet = rawText(value, 180);
      if (snippet) snippets.push(`${field}: ${snippet}`);
      if (snippets.length >= 4) return snippets;
    }
  }
  const keywords = Array.isArray(item.keywords) ? item.keywords.map((value) => rawText(value, 70)).filter(Boolean) : [];
  if (keywords.length) snippets.push(`keywords: ${keywords.slice(0, 8).join(", ")}`);
  return snippets.slice(0, 4);
}

function normalizeOntology(snapshot: Record<string, unknown> | undefined): {
  terms: Map<string, OntologyTerm>;
  altIds: Map<string, string>;
  dataVersion: string | null;
  sourceSha256: string | null;
  snapshotHash: string | null;
} {
  const terms = new Map<string, OntologyTerm>();
  const altIds = new Map<string, string>();
  if (!snapshot) return { terms, altIds, dataVersion: null, sourceSha256: null, snapshotHash: null };
  for (const item of array(snapshot.terms)) {
    const id = goId(item.id);
    if (!id) continue;
    terms.set(id, {
      id,
      name: rawText(item.name, 220) || "name unavailable",
      namespace: normalizeAspect(item.namespace),
      parents: array(item.parents).flatMap((parent) => {
        const parentId = goId(parent.parentId ?? parent.parent_id);
        return parentId ? [{ parentId, relation: rawText(parent.relation, 40) }] : [];
      }),
    });
    for (const alt of Array.isArray(item.altIds) ? item.altIds : []) {
      const altId = goId(alt);
      if (altId) altIds.set(altId, id);
    }
  }
  for (const [alt, canonical] of Object.entries(object(snapshot.altIdToId))) {
    const altId = goId(alt);
    const canonicalId = goId(canonical);
    if (altId && canonicalId && terms.has(canonicalId)) altIds.set(altId, canonicalId);
  }
  return {
    terms,
    altIds,
    dataVersion: rawText(snapshot.dataVersion, 120) || null,
    sourceSha256: /^[a-f0-9]{64}$/i.test(rawText(snapshot.sourceSha256, 80)) ? rawText(snapshot.sourceSha256, 80) : null,
    snapshotHash: rawText(snapshot.canonicalHash, 100) || null,
  };
}

function canonicalGo(id: string, ontology: ReturnType<typeof normalizeOntology>): string {
  return ontology.altIds.get(id) ?? id;
}

function termDepth(goTerm: OntologyTerm | undefined, ontology: ReturnType<typeof normalizeOntology>): number | null {
  if (!goTerm) return null;
  const queue: Array<{ id: string; depth: number }> = [{ id: goTerm.id, depth: 0 }];
  const seen = new Set<string>();
  let best: number | null = null;
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    const term = ontology.terms.get(current.id);
    if (!term) continue;
    if (current.id === "GO:0003674" || current.id === "GO:0008150" || current.id === "GO:0005575") {
      best = best === null ? current.depth : Math.min(best, current.depth);
      continue;
    }
    for (const parent of term.parents) queue.push({ id: parent.parentId, depth: current.depth + 1 });
  }
  return best;
}

function ensureTerm(
  terms: Map<string, TermAccumulator>,
  id: string,
  aspect: GOLevelAspect | undefined,
  name: string | undefined,
  ontology: ReturnType<typeof normalizeOntology>,
  canonicalPolicy: boolean,
): TermAccumulator {
  const canonical = canonicalGo(id, ontology);
  const ontologyTerm = ontology.terms.get(canonical);
  const resolvedAspect = ontologyTerm?.namespace ?? aspect ?? "unknown";
  const existing = terms.get(canonical);
  if (existing) {
    if (existing.aspect === "unknown" && resolvedAspect !== "unknown") existing.aspect = resolvedAspect;
    if (existing.termName === "name unavailable" && name) existing.termName = name;
    return existing;
  }
  const parentNames = ontologyTerm
    ? ontologyTerm.parents.map((parent) => ontology.terms.get(parent.parentId)?.name ?? "").filter(Boolean).slice(0, 6)
    : [];
  const created: TermAccumulator = {
    goId: canonical,
    aspect: resolvedAspect,
    termName: ontologyTerm?.name ?? name ?? "name unavailable",
    parentNames,
    ontologyDepth: termDepth(ontologyTerm, ontology),
    evidenceIds: new Set(),
    observations: new Set(),
    canonical: canonicalPolicy,
    provenanceRoots: new Set(),
    donors: new Map(),
    evidenceCodeCounts: new Map(),
    providerCounts: new Map(),
    sourceTypeCounts: new Map(),
    referenceIds: new Set(),
    directTransferCount: 0,
    auxiliaryTransferCount: 0,
    negativeConstraintCount: 0,
    candidateSourceCount: 0,
    candidatePriors: [],
    candidateQueryCoverages: [],
    sequenceHitCount: 0,
    structureHitCount: 0,
    biolmLinkCount: 0,
    sequenceDonors: new Set(),
    structureDonors: new Set(),
  };
  terms.set(canonical, created);
  return created;
}

function donorFor(
  term: TermAccumulator,
  donorKey: string,
  provider: string,
  item: JsonObject,
): DonorAccumulator {
  const current = term.donors.get(donorKey);
  if (current) {
    if (!current.proteinName && rawText(item.proteinName ?? item.protein_name)) current.proteinName = rawText(item.proteinName ?? item.protein_name, 180);
    if (!current.organism && rawText(item.organism)) current.organism = rawText(item.organism, 140);
    if (current.taxonId === null) current.taxonId = integer(item.taxonId ?? item.taxon_id ?? item.organism_taxon_id);
    if (term.canonical) for (const snippet of annotationSnippets(item)) current.annotationSnippets.add(snippet);
    current.providerKinds.add(provider);
    return current;
  }
  const created: DonorAccumulator = {
    donorKey,
    providerKinds: new Set(provider ? [provider] : []),
    proteinName: rawText(item.proteinName ?? item.protein_name, 180) || null,
    organism: rawText(item.organism, 140) || null,
    taxonId: integer(item.taxonId ?? item.taxon_id ?? item.organism_taxon_id),
    sequenceIdentities: [],
    sequenceCoverages: [],
    structureTms: [],
    structureCoverages: [],
    biolmCosines: [],
    biolmModels: new Set(),
    evidenceCodeCounts: new Map(),
    referenceIds: new Set(),
    positiveEvidenceCount: 0,
    negativeEvidenceCount: 0,
    transferEligibleCount: 0,
    annotationSnippets: new Set(annotationSnippets(item)),
    evidenceIds: new Set(),
  };
  term.donors.set(donorKey, created);
  return created;
}

function addEvidence(input: {
  term: TermAccumulator;
  donorKey: string;
  provider: string;
  sourceType?: string;
  evidenceId: string;
  evidenceCode?: string;
  referenceId?: string;
  provenanceRoot?: string;
  donor: JsonObject;
  transferEligible?: boolean;
  directTransferEligible?: boolean;
  negative?: boolean;
}): void {
  const code = rawText(input.evidenceCode, 40).toUpperCase() || "UNKNOWN";
  const reference = rawText(input.referenceId, 160);
  // Keep separate provenance roots available when counting corroborating observations.
  const provenance = rawText(input.provenanceRoot, 220);
  const observationKey = `${input.donorKey}|${input.evidenceId}|${input.negative === true ? "negative" : "positive"}|${provenance}`;
  // Preserve provenance and references even if the same assertion reached us via several paths.
  const key = input.term.canonical ? JSON.stringify([input.donorKey, input.evidenceId, !!input.negative]) : observationKey;
  if (input.term.observations.has(key)) {
    if (input.term.canonical) {
      const donor = donorFor(input.term, input.donorKey, input.provider, input.donor);
      if (provenance) input.term.provenanceRoots.add(provenance);
      if (reference) { input.term.referenceIds.add(reference); donor.referenceIds.add(reference); }
    }
    return;
  }
  input.term.observations.add(key);
  input.term.evidenceIds.add(input.evidenceId);
  if (provenance) input.term.provenanceRoots.add(provenance);
  increment(input.term.evidenceCodeCounts, code);
  increment(input.term.providerCounts, input.provider);
  if (input.sourceType) increment(input.term.sourceTypeCounts, input.sourceType);
  if (reference) input.term.referenceIds.add(reference);
  const donor = donorFor(input.term, input.donorKey, input.provider, input.donor);
  donor.evidenceIds.add(input.evidenceId);
  increment(donor.evidenceCodeCounts, code);
  if (reference) donor.referenceIds.add(reference);
  if (input.negative) {
    donor.negativeEvidenceCount += 1;
    input.term.negativeConstraintCount += 1;
  } else {
    donor.positiveEvidenceCount += 1;
    if (input.transferEligible !== false) {
      donor.transferEligibleCount += 1;
      if (input.directTransferEligible === true) input.term.directTransferCount += 1;
      else input.term.auxiliaryTransferCount += 1;
    }
  }
}

function addSequenceSummary(term: TermAccumulator, accession: string, hit: JsonObject): void {
  if (term.sequenceDonors.has(accession)) return;
  term.sequenceDonors.add(accession);
  const donor = donorFor(term, `accession:${accession}`, "sequence_search", hit);
  donor.sequenceIdentities.push(...[bounded(hit.percent_identity, 0, 100)].filter((value): value is number => value !== null));
  donor.sequenceCoverages.push(...[bounded(hit.query_coverage), bounded(hit.subject_coverage)].filter((value): value is number => value !== null));
  term.sequenceHitCount += 1;
}

function addStructureSummary(term: TermAccumulator, accession: string, hit: JsonObject): void {
  if (term.structureDonors.has(accession)) return;
  term.structureDonors.add(accession);
  const donor = donorFor(term, `accession:${accession}`, "structure_search", hit);
  const tm = bounded(hit.alignment_tm_score ?? hit.query_tm_score ?? hit.target_tm_score, 0, 1.5);
  if (tm !== null) donor.structureTms.push(tm);
  donor.structureCoverages.push(...[bounded(hit.query_coverage), bounded(hit.target_coverage)].filter((value): value is number => value !== null));
  term.structureHitCount += 1;
}

function donorFromBioLM(context: JsonObject): JsonObject {
  return {
    proteinName: context.proteinName ?? context.protein_name,
    organism: context.organism,
    taxonId: context.taxonId ?? context.taxon_id,
    function: context.function,
    catalytic_activity: context.catalyticActivity ?? context.catalytic_activity,
    subcellular_location: context.subcellularLocation ?? context.subcellular_location,
    pathway: context.pathway,
    domain: context.domain,
    similarity: context.similarity,
  };
}

function evidenceRows(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter((row): row is JsonObject => Boolean(row) && typeof row === "object" && !Array.isArray(row)) : [];
}

function predictionTerms(prediction: Record<string, unknown> | undefined): JsonObject[] {
  return prediction ? array(prediction.terms) : [];
}

function cardReasons(term: TermAccumulator): string[] {
  const reasons: string[] = [];
  if (term.sequenceHitCount > 0) reasons.push(`${term.sequenceHitCount} sequence-search hit(s) map to this GO term`);
  if (term.structureHitCount > 0) reasons.push(`${term.structureHitCount} structure-search hit(s) map to this GO term`);
  if (term.biolmLinkCount > 0) reasons.push(`${term.biolmLinkCount} PLM donor link(s) support this GO term`);
  if (term.donors.size > 1) reasons.push(`${term.donors.size} distinct donor/provenance records remain after deduplication`);
  if (term.directTransferCount > 0) reasons.push(`${term.directTransferCount} direct-transfer-eligible annotation observation(s)`);
  if (term.negativeConstraintCount > 0) reasons.push(`${term.negativeConstraintCount} negative constraint observation(s) retained`);
  if (reasons.length === 0) reasons.push("GO term entered from a T0 candidate source without a modality-specific hit");
  return reasons;
}

function makeCard(term: TermAccumulator): GOLevelEvidenceCard {
  const donors = [...term.donors.values()].sort((a, b) => a.donorKey.localeCompare(b.donorKey));
  const sequenceIdentities = donors.flatMap((donor) => donor.sequenceIdentities);
  const sequenceCoverages = donors.flatMap((donor) => donor.sequenceCoverages);
  const structureTms = donors.flatMap((donor) => donor.structureTms);
  const structureCoverages = donors.flatMap((donor) => donor.structureCoverages);
  const biolmCosines = donors.flatMap((donor) => donor.biolmCosines);
  const donorCards: GOLevelDonorCard[] = donors.map((donor) => ({
    donorToken: opaque("donor", { goId: term.goId, donorKey: donor.donorKey }),
    donorKey: donor.donorKey,
    providerKinds: uniqueSorted(donor.providerKinds),
    proteinName: donor.proteinName,
    organism: donor.organism,
    taxonId: donor.taxonId,
    sequenceHitCount: donor.sequenceIdentities.length,
    maxSequenceIdentity: donor.sequenceIdentities.length ? rounded(Math.max(...donor.sequenceIdentities)) : null,
    maxSequenceCoverage: donor.sequenceCoverages.length ? rounded(Math.max(...donor.sequenceCoverages)) : null,
    maxStructureTm: donor.structureTms.length ? rounded(Math.max(...donor.structureTms)) : null,
    maxStructureCoverage: donor.structureCoverages.length ? rounded(Math.max(...donor.structureCoverages)) : null,
    maxBioLMCosine: donor.biolmCosines.length ? rounded(Math.max(...donor.biolmCosines)) : null,
    bioLMModels: uniqueSorted(donor.biolmModels),
    evidenceCodeCounts: countMap(donor.evidenceCodeCounts),
    referenceCount: donor.referenceIds.size,
    positiveEvidenceCount: donor.positiveEvidenceCount,
    negativeEvidenceCount: donor.negativeEvidenceCount,
    transferEligibleCount: donor.transferEligibleCount,
    annotationSnippets: [...donor.annotationSnippets].slice(0, 4),
  }));
  const candidatePriors = term.candidatePriors;
  const candidateQueryCoverages = term.candidateQueryCoverages;
  return {
    cardToken: opaque("go_card", { goId: term.goId, aspect: term.aspect, version: "wide-v1" }),
    goId: term.goId,
    aspect: term.aspect,
    termName: term.termName,
    parentNames: term.parentNames,
    ontologyDepth: term.ontologyDepth,
    evidenceIds: uniqueSorted(term.evidenceIds),
    provenanceRoots: uniqueSorted(term.provenanceRoots),
    donorCount: donors.length,
    ...(term.canonical ? {unresolvedDonorCount: donors.filter(d => d.donorKey.startsWith("biolm:")).length} : {}),
    independentDonorCount: donors.filter((donor) => donor.donorKey.startsWith("accession:") || donor.donorKey.startsWith("biolm:")).length,
    sequenceHitCount: term.sequenceHitCount,
    structureHitCount: term.structureHitCount,
    annotationDonorCount: donors.filter((donor) => donor.providerKinds.has("UniProtKB")).length,
    biolmDonorCount: donors.filter((donor) => donor.providerKinds.has("BioLM")).length,
    biolmLinkCount: term.biolmLinkCount,
    biolmModelCount: new Set(donors.flatMap((donor) => [...donor.biolmModels])).size,
    maxSequenceIdentity: sequenceIdentities.length ? rounded(Math.max(...sequenceIdentities)) : null,
    medianSequenceIdentity: rounded(median(sequenceIdentities)),
    maxSequenceCoverage: sequenceCoverages.length ? rounded(Math.max(...sequenceCoverages)) : null,
    maxStructureTm: structureTms.length ? rounded(Math.max(...structureTms)) : null,
    medianStructureTm: rounded(median(structureTms)),
    maxStructureCoverage: structureCoverages.length ? rounded(Math.max(...structureCoverages)) : null,
    maxBioLMCosine: biolmCosines.length ? rounded(Math.max(...biolmCosines)) : null,
    medianBioLMCosine: rounded(median(biolmCosines)),
    evidenceCodeCounts: countMap(term.evidenceCodeCounts),
    providerCounts: countMap(term.providerCounts),
    sourceTypeCounts: countMap(term.sourceTypeCounts),
    referenceCount: term.referenceIds.size,
    directTransferCount: term.directTransferCount,
    auxiliaryTransferCount: term.auxiliaryTransferCount,
    negativeConstraintCount: term.negativeConstraintCount,
    candidateSourceCount: term.candidateSourceCount,
    candidatePriorMax: candidatePriors.length ? rounded(Math.max(...candidatePriors)) : null,
    candidatePriorMean: candidatePriors.length ? rounded(candidatePriors.reduce((sum, value) => sum + value, 0) / candidatePriors.length) : null,
    candidateQueryCoverageMax: candidateQueryCoverages.length ? rounded(Math.max(...candidateQueryCoverages)) : null,
    donors: donorCards,
    reasons: cardReasons(term),
  };
}

/**
 * Aggregate the complete candidate/evidence plane available in a bundle.
 * Retain all GO candidates. By default, sequence and structure observations
 * share accession keys and PLM observations use a separate set of token keys.
 */
export function buildGOLevelAggregation(input: GOLevelAggregationOptions): GOLevelAggregation {
  const canonical = input.donorPolicy === "canonical";
  const normalizeAccession = canonical ? donorAccession : canonicalAccession;
  const bundle = input.evidenceBundle;
  const ontology = normalizeOntology(input.ontologySnapshot);
  const terms = new Map<string, TermAccumulator>();
  const sequenceByAccession = new Map<string, JsonObject>();
  const structureByAccession = new Map<string, JsonObject>();
  const annotationsByAccession = new Map<string, JsonObject>();
  const allEvidenceIds = new Set<string>();
  const candidateRows = array(object(bundle.candidate_sources).go_candidates ?? object(bundle.candidate_sources).candidates);
  const plmRecords = (items: JsonObject[], source: string): JsonObject[] => {
    if (!canonical) return items;
    return items.map((row, i) => {
      const token = rawText(row.donorToken ?? row.donor_token, 180);
      if (token) return row;
      // A link with no resolvable identity cannot be joined to an unrelated context.
      return {...row, donorToken: opaque("unresolved", {source, i, row})};
    });
  };
  const biolmContexts = plmRecords(array(bundle.biolm_donor_contexts), "context");
  const biolmLinks = plmRecords(array(bundle.biolm_candidate_links), "link");
  const uniprotAnnotations = array(bundle.uniprot_annotations);

  for (const hit of array(bundle.sequence_hits)) {
    if (hit.query_like === true || hit.queryLike === true) continue;
    const accession = normalizeAccession(hit.accession ?? hit.annotation_accession);
    if (accession) {
      const previous = sequenceByAccession.get(accession);
      if (!previous || hitPriority(hit, "sequence") > hitPriority(previous, "sequence")) {
        sequenceByAccession.set(accession, hit);
      }
    }
  }
  for (const hit of array(bundle.structure_hits)) {
    if (hit.query_like === true || hit.queryLike === true) continue;
    const accession = normalizeAccession(hit.accession ?? hit.annotation_accession);
    if (accession) {
      const previous = structureByAccession.get(accession);
      if (!previous || hitPriority(hit, "structure") > hitPriority(previous, "structure")) {
        structureByAccession.set(accession, hit);
      }
    }
  }
  for (const annotation of uniprotAnnotations) {
    if (annotation.query_like === true || annotation.queryLike === true) continue;
    const accession = normalizeAccession(annotation.accession);
    if (accession) annotationsByAccession.set(accession, annotation);
  }

  const sequenceFor = (accession: string): JsonObject | undefined => sequenceByAccession.get(accession);
  const structureFor = (accession: string): JsonObject | undefined => structureByAccession.get(accession);
  const annotationFor = (accession: string): JsonObject | undefined => annotationsByAccession.get(accession);

  // Candidate source rows are retained even when their provider has no donor
  // accession; they are an independent provenance root, not a reason to drop
  // the GO term before the Jev board is built.
  for (const row of candidateRows) {
    if (row.query_like === true || row.queryLike === true) continue;
    const id = goId(row.go_id ?? row.goId);
    if (!id) continue;
    const candidate = ensureTerm(terms, id, normalizeAspect(row.aspect), rawText(row.term_name ?? row.termName, 220), ontology, canonical);
    const provider = rawText(row.provider, 80) || "candidate_source";
    const sourceType = rawText(row.source_type ?? row.sourceType, 100) || "candidate_source";
    const accession = normalizeAccession(row.donor_accession ?? row.donorAccession);
    const donorKey = accession ? `accession:${accession}` : `candidate:${provider}:${rawText(row.provenance_root ?? row.provenanceRoot, 200) || rawText(row.evidence_id ?? row.evidenceId, 200)}`;
    const candidateEvidence = evidenceId(row.evidence_id ?? row.evidenceId, row);
    const provenanceRoot = rawText(row.provenance_root ?? row.provenanceRoot, 220);
    const transfer = row.transfer_eligible !== false;
    addEvidence({
      term: candidate,
      donorKey,
      provider,
      sourceType,
      evidenceId: candidateEvidence,
      evidenceCode: rawText(row.annotation_evidence_code ?? row.evidence_code ?? "CANDIDATE", 40),
      provenanceRoot,
      donor: {
        proteinName: accession ? annotationFor(accession)?.protein_name : null,
        organism: accession ? annotationFor(accession)?.organism : null,
        taxonId: accession ? annotationFor(accession)?.organism_taxon_id : null,
      },
      transferEligible: transfer,
      directTransferEligible: row.direct_transfer_eligible === true,
    });
    candidate.candidateSourceCount += 1;
    const prior = bounded(row.base_score ?? row.baseScore);
    if (prior !== null) candidate.candidatePriors.push(prior);
    const coverage = bounded(row.query_coverage ?? row.queryCoverage);
    if (coverage !== null) candidate.candidateQueryCoverages.push(coverage);
    if (accession) {
      const seq = sequenceFor(accession);
      const structure = structureFor(accession);
      if (seq) addSequenceSummary(candidate, accession, seq);
      if (structure) addStructureSummary(candidate, accession, structure);
    }
    allEvidenceIds.add(candidateEvidence);
  }

  const contextByToken = new Map<string, JsonObject>();
  const identities = new Map<string, string>();
  const linked = new Set<string>();
  const seenLinks = new Set<string>();
  if (canonical) {
    for (const record of [...biolmContexts, ...biolmLinks]) {
      const token = rawText(record.donorToken ?? record.donor_token, 180);
      const accession = donorAccession(record.canonicalAccession ?? record.canonical_accession);
      if (!accession) continue;
      const previous = identities.get(token);
      if (previous && previous !== accession) throw new Error("Conflicting PLM donor identity");
      identities.set(token, accession);
    }
  }
  const keyFor = (token: string) => identities.has(token) ? `accession:${identities.get(token)}` : `biolm:${token}`;
  function retainModels(donor: DonorAccumulator, models: unknown) {
    if (Array.isArray(models)) for (const item of models) {
      const model = rawText(item, 80);
      if (model) donor.biolmModels.add(model);
    }
  }
  function retainUnlinkedContext(term: TermAccumulator, token: string, ctx: JsonObject, id: string) {
    if (!canonical || linked.has(JSON.stringify([token, id]))) return;
    const entry = donorFor(term, keyFor(token), "BioLM", donorFromBioLM(ctx));
    retainModels(entry, ctx.bioLMModels ?? ctx.modelIds ?? array(ctx.modelSimilarities).map(m => m.model));
    const cosine = bounded(ctx.maxCosine ?? ctx.max_cosine, -1, 1);
    if (cosine !== null) entry.biolmCosines.push(cosine);
  }
  for (const context of biolmContexts) {
    const token = rawText(context.donorToken ?? context.donor_token, 180);
    if (token) contextByToken.set(token, context);
  }

  // PLM links provide the GO-to-donor relation and the model similarity.
  for (const link of biolmLinks) {
    const id = goId(link.goId ?? link.go_id);
    if (!id) continue;
    const donorToken = rawText(link.donorToken ?? link.donor_token, 180);
    if (!donorToken) continue;
    const context = contextByToken.get(donorToken) ?? {};
    const contextRowsForAspect = evidenceRows(context.goEvidence ?? context.go_evidence)
      .find((row) => goId(row.goId ?? row.go_id) === id);
    const candidate = ensureTerm(terms, id, normalizeAspect(link.aspect ?? contextRowsForAspect?.aspect), undefined, ontology, canonical);
    const donor = donorFromBioLM(context);
    const provider = "BioLM";
    const linkEvidence = evidenceId(link.linkId ?? link.link_id, link);
    const evidenceCodes = Array.isArray(link.evidenceCodes ?? link.evidence_codes)
      ? (link.evidenceCodes ?? link.evidence_codes) as unknown[]
      : [];
    const referenceIds = Array.isArray(link.referenceIds ?? link.reference_ids)
      ? (link.referenceIds ?? link.reference_ids) as unknown[]
      : [];
    const maxCosine = bounded(link.maxCosine ?? link.max_cosine, -1, 1);
    if (canonical) {
      const key = JSON.stringify([id, donorToken, linkEvidence]);
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      linked.add(JSON.stringify([donorToken, id]));
    }
    const donorAccumulator = donorFor(candidate, keyFor(donorToken), provider, donor);
    if (maxCosine !== null) donorAccumulator.biolmCosines.push(maxCosine);
    retainModels(donorAccumulator, link.modelIds ?? link.model_ids);
    candidate.biolmLinkCount += 1;
    const contextRows = evidenceRows(context.goEvidence ?? context.go_evidence)
      .filter((row) => goId(row.goId ?? row.go_id) === id && row.transferEligible !== false && row.transfer_eligible !== false);
    const rows = contextRows.length ? contextRows : [{ evidenceCode: evidenceCodes[0] ?? "BioLM", referenceId: referenceIds[0] ?? "", transferEligible: true }];
    for (const row of rows) {
      const fallback = canonical && contextRows.length ? {donorToken, row} : {linkEvidence, row};
      const rowEvidence = evidenceId(row.evidenceId ?? row.evidence_id, fallback);
      addEvidence({
        term: candidate,
        donorKey: keyFor(donorToken),
        provider,
        sourceType: "biolm_retrieval",
        evidenceId: rowEvidence,
        evidenceCode: rawText(row.evidenceCode ?? row.evidence_code, 40),
        referenceId: rawText(row.referenceId ?? row.reference_id, 160),
        provenanceRoot: rawText(object(context.provenance).artifactHash ?? context.artifactHash, 220),
        donor,
        transferEligible: row.transferEligible !== false && row.transfer_eligible !== false,
        directTransferEligible: row.sourceDirectTransferEligible === true || row.source_direct_transfer_eligible === true,
      });
      allEvidenceIds.add(rowEvidence);
    }
    allEvidenceIds.add(linkEvidence);
  }

  // Include GO annotations from donor records even when no candidate link was materialized.
  for (const context of biolmContexts) {
    const donorToken = rawText(context.donorToken ?? context.donor_token, 180);
    if (!donorToken) continue;
    const donor = donorFromBioLM(context);
    for (const row of evidenceRows(context.goEvidence ?? context.go_evidence)) {
      const id = goId(row.goId ?? row.go_id);
      if (!id || row.transferEligible === false || row.transfer_eligible === false) continue;
      const candidate = ensureTerm(terms, id, normalizeAspect(row.aspect), canonical ? rawText(row.termName ?? row.name) || undefined : undefined, ontology, canonical);
      retainUnlinkedContext(candidate, donorToken, context, id);
      const rowEvidence = evidenceId(row.evidenceId ?? row.evidence_id, { donorToken, row });
      addEvidence({
        term: candidate,
        donorKey: keyFor(donorToken),
        provider: "BioLM",
        sourceType: "biolm_retrieval",
        evidenceId: rowEvidence,
        evidenceCode: rawText(row.evidenceCode ?? row.evidence_code, 40),
        referenceId: rawText(row.referenceId ?? row.reference_id, 160),
        provenanceRoot: rawText(object(context.provenance).artifactHash ?? context.artifactHash, 220),
        donor,
        transferEligible: row.transferEligible !== false && row.transfer_eligible !== false,
        directTransferEligible: row.sourceDirectTransferEligible === true || row.source_direct_transfer_eligible === true,
      });
      allEvidenceIds.add(rowEvidence);
    }
    for (const row of evidenceRows(context.negativeConstraints ?? context.negative_constraints)) {
      const id = goId(row.goId ?? row.go_id);
      if (!id) continue;
      const candidate = ensureTerm(terms, id, normalizeAspect(row.aspect), canonical ? rawText(row.termName ?? row.name) || undefined : undefined, ontology, canonical);
      retainUnlinkedContext(candidate, donorToken, context, id);
      const rowEvidence = evidenceId(row.evidenceId ?? row.evidence_id, { donorToken, negative: row });
      addEvidence({
        term: candidate,
        donorKey: keyFor(donorToken),
        provider: "BioLM",
        sourceType: "biolm_retrieval",
        evidenceId: rowEvidence,
        evidenceCode: rawText(row.evidenceCode ?? row.evidence_code, 40),
        referenceId: rawText(row.referenceId ?? row.reference_id, 160),
        provenanceRoot: rawText(object(context.provenance).artifactHash ?? context.artifactHash, 220),
        donor,
        transferEligible: false,
        negative: true,
      });
      allEvidenceIds.add(rowEvidence);
    }
  }

  // UniProt annotations are joined to sequence/structure donors by accession.
  // They are never treated as labels for the anonymous query itself.
  for (const annotation of uniprotAnnotations) {
    if (annotation.query_like === true || annotation.queryLike === true) continue;
    const accession = normalizeAccession(annotation.accession);
    if (!accession) continue;
    for (const row of evidenceRows(annotation.go_terms ?? annotation.goTerms)) {
      const id = goId(row.id ?? row.go_id ?? row.goId);
      if (!id || row.transfer_eligible === false || row.transferEligible === false) continue;
      const candidate = ensureTerm(terms, id, normalizeAspect(row.aspect), rawText(row.name ?? row.term, 220), ontology, canonical);
      const refs = evidenceRows(row.references ?? row.reference).length ? evidenceRows(row.references ?? row.reference) : [row];
      for (const reference of refs) {
        const annotationEvidence = evidenceId(row.evidence_id ?? row.evidenceId, { accession, row, reference });
        const referenceId = rawText(reference.reference_id ?? reference.referenceId, 160);
        addEvidence({
          term: candidate,
          donorKey: `accession:${accession}`,
          provider: "UniProtKB",
          sourceType: "uniprot_t0_annotation",
          evidenceId: annotationEvidence,
          evidenceCode: rawText(reference.evidence_code ?? row.evidence_code ?? row.evidence_type, 40),
          referenceId,
          provenanceRoot: rawText(annotation.source_archive_sha256 ?? annotation.annotation_store_sha256 ?? annotation.record_sha256, 220),
          donor: annotation,
          transferEligible: true,
          directTransferEligible: reference.direct_transfer_eligible === true || row.direct_transfer_eligible === true,
        });
        allEvidenceIds.add(annotationEvidence);
      }
      const seq = sequenceFor(accession);
      const structure = structureFor(accession);
      if (seq) addSequenceSummary(candidate, accession, seq);
      if (structure) addStructureSummary(candidate, accession, structure);
    }
    for (const row of evidenceRows(annotation.negative_go_constraints ?? annotation.negativeGoConstraints)) {
      const id = goId(row.id ?? row.go_id ?? row.goId);
      if (!id) continue;
      const candidate = ensureTerm(terms, id, normalizeAspect(row.aspect), rawText(row.name ?? row.term, 220), ontology, canonical);
      const negativeEvidence = evidenceId(row.evidence_id ?? row.evidenceId, { accession, negative: row });
      addEvidence({
        term: candidate,
        donorKey: `accession:${accession}`,
        provider: "UniProtKB",
        sourceType: "uniprot_t0_annotation",
        evidenceId: negativeEvidence,
        evidenceCode: rawText(row.evidence_code ?? row.evidence_type, 40),
        referenceId: rawText(row.reference_id ?? row.referenceId, 160),
        provenanceRoot: rawText(annotation.source_archive_sha256 ?? annotation.annotation_store_sha256 ?? annotation.record_sha256, 220),
        donor: annotation,
        transferEligible: false,
        negative: true,
      });
      allEvidenceIds.add(negativeEvidence);
    }
  }

  // If the caller supplies the deterministic prediction, retain its score as a
  // prior only.  It cannot create a new evidence observation or override the
  // evidence aggregate.
  for (const predictionTerm of predictionTerms(input.prediction)) {
    const id = goId(predictionTerm.goId ?? predictionTerm.go_id);
    if (!id) continue;
    const candidate = ensureTerm(terms, id, normalizeAspect(predictionTerm.aspect), rawText(predictionTerm.termName ?? predictionTerm.term_name, 220), ontology, canonical);
    const score = bounded(predictionTerm.fusionAdjustedScore ?? predictionTerm.judgeAdjustedScore ?? predictionTerm.rawScore);
    if (score !== null) candidate.candidatePriors.push(score);
  }

  for (const [accession, hit] of sequenceByAccession) {
    // Hits without GO-bearing annotation remain global modality evidence and
    // are deliberately not fabricated into a GO term.
    void accession;
    void hit;
  }
  const cards = [...terms.values()]
    .map(makeCard)
    .sort((left, right) => left.aspect.localeCompare(right.aspect) || left.goId.localeCompare(right.goId));
  const cardsByAspect = Object.fromEntries(GO_LEVEL_ASPECTS.map((aspect) => [
    aspect,
    cards.filter((card) => card.aspect === aspect),
  ])) as Record<GOLevelAspect, GOLevelEvidenceCard[]>;
  const uniqueDonors = new Set(cards.flatMap((card) => card.donors.map((donor) => donor.donorKey))
    .filter(key => !canonical || !key.startsWith("candidate:")));
  const aspectCounts = Object.fromEntries(GO_LEVEL_ASPECTS.map((aspect) => [aspect, cardsByAspect[aspect].length])) as Record<GOLevelAspect, number>;
  const resourceBinding = Object.fromEntries(Object.entries(object(bundle.biolm_evidence_resource_binding))
    .filter(([key, value]) => typeof value === "string" && /sha|release|manifest|index/i.test(key) && !/[\\/]/.test(value as string))
    .map(([key, value]) => [key, String(value)]));
  const summary = {
    inputCandidateRows: candidateRows.length,
    inputBioLMLinks: biolmLinks.length,
    inputBioLMDomainContexts: biolmContexts.length,
    inputUniProtAnnotations: uniprotAnnotations.length,
    sequenceHits: sequenceByAccession.size,
    structureHits: structureByAccession.size,
    uniqueGoTerms: cards.length,
    uniqueDonors: uniqueDonors.size,
    aspectCounts,
    deduplication: [
      "GO terms are canonicalized through the supplied ontology alt-ID map.",
      canonical
        ? "Donors are grouped by canonical protein identity across sequence, structure and PLM searches."
        : "Sequence and structure hits share UniProt accessions. PLM hits are grouped separately by donor identifier.",
      "Multiple PLMs can support the same donor record. The model count is reported separately.",
      "Query-like records are excluded before aggregation.",
      "No top-N GO candidate truncation is applied; deferred candidates retain provenance, donor diversity, and modality counts for later bounded admission.",
    ],
  };
  const content = {
    schemaVersion: input.aggregationSchema ?? "farmer-go-level-aggregation.v1",
    evidenceSchemaVersion: typeof bundle.schema_version === "string" ? bundle.schema_version : null,
    target: {
      sequenceLength: finite(object(bundle.protein).sequence_length),
      structureAvailable: object(bundle.protein).structure_available === true,
      proteinId: rawText(object(bundle.protein).protein_id, 100) || null,
    },
    ontology: {
      dataVersion: ontology.dataVersion,
      sourceSha256: ontology.sourceSha256,
      snapshotHash: ontology.snapshotHash,
    },
    cards,
    cardsByAspect,
    summary,
    resourceBinding,
    hostEvidenceIds: uniqueSorted(allEvidenceIds),
  };
  return { ...content, aggregationHash: `sha256:${hashCanonical(content)}` };
}

/** Strip host-only GO IDs and raw evidence IDs into an opaque Jev card. */
export function toJevGOLevelCard(card: GOLevelEvidenceCard): Record<string, unknown> {
  const jevText = (value: unknown, limit = 320): string => String(value ?? "")
    .replace(/GO:\d{7}/gi, "ontology concept")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
  const donorSummaries = card.donors
    .filter(donor => card.unresolvedDonorCount === undefined || !donor.donorKey.startsWith("candidate:"))
    .sort((left, right) => (right.transferEligibleCount - left.transferEligibleCount)
      || (right.maxBioLMCosine ?? -1) - (left.maxBioLMCosine ?? -1)
      || (right.maxSequenceIdentity ?? -1) - (left.maxSequenceIdentity ?? -1)
      || left.donorToken.localeCompare(right.donorToken))
    .slice(0, 1);
  const representative = donorSummaries[0];
  return {
    cardToken: card.cardToken,
    hypothesis: jevText(card.termName, 220) || "unnamed ontology hypothesis",
    aspect: card.aspect,
    ontology: {
      depth: card.ontologyDepth,
    },
    support: {
      donors: card.independentDonorCount,
      sequence: { n: card.sequenceHitCount, identity: card.maxSequenceIdentity, coverage: card.maxSequenceCoverage },
      structure: { n: card.structureHitCount, tm: card.maxStructureTm, coverage: card.maxStructureCoverage },
      biolm: { n: card.biolmDonorCount, links: card.biolmLinkCount, models: card.biolmModelCount, cosine: card.maxBioLMCosine },
      annotations: card.annotationDonorCount,
      evidenceCodes: card.evidenceCodeCounts,
      references: card.referenceCount,
      direct: card.directTransferCount,
      auxiliary: card.auxiliaryTransferCount,
      negative: card.negativeConstraintCount,
      candidatePrior: card.candidatePriorMax,
    },
    representativeDonor: representative ? {
      name: representative.proteinName === null ? null : jevText(representative.proteinName, 180),
      organism: representative.organism === null ? null : jevText(representative.organism, 140),
      sequenceIdentity: representative.maxSequenceIdentity,
      structureTm: representative.maxStructureTm,
      bioLMCosine: representative.maxBioLMCosine,
      annotation: representative.annotationSnippets[0] ? jevText(representative.annotationSnippets[0], 180) : null,
    } : null,
    /*
     * The complete donor/evidence table stays in the host aggregation.  Jev
     * receives one representative donor plus exact counts for every donor so
     * a wide board remains within the provider context limit.
     */
    moreDonors: Math.max(0, (card.unresolvedDonorCount === undefined ? card.donors.length : card.independentDonorCount) - (representative ? 1 : 0)),
    provenanceCount: card.provenanceRoots.length,
  };
}
