import { readFileSync, accessSync, existsSync, constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { hashCanonical } from "../hash.js";
import { root } from "../ontology_resource.js";
import { CODEX_MODEL, CODEX_PROVIDER, validateReportTransport } from "./codex_runtime.js";
import { runFunctionalClaims, renderFunctionalClaimsHtml, FUNCTIONAL_INTERPRETATION_CSS, functionalClaimsMarkdown } from "./functional_claims.js";
import { buildEvidenceSummary, renderEvidenceSummaryHtml, EVIDENCE_SUMMARY_CSS } from "./evidence_summary.js";
import { interpretationBadge, interpretationLabel } from "./interpretation_labels.js";
import { INTEGRATED_REPORT_CSS } from "./integrated_report_css.js";
import { OLD_ALIGNMENT_VIEWER_SCRIPT, OLD_QUERY_VIEWER_SCRIPT, STRUCTURE_SEQUENCE_NAVIGATOR_SCRIPT } from "./integrated_structure_scripts.js";

type JsonObject = Record<string, any>;
type Aspect = "molecular_function" | "biological_process" | "cellular_component";

const DETAIL_CSS = readFileSync(join(root, "assets/function-report/detail.css"), "utf8");
const execFileAsync = promisify(execFile);

// Rendering uses the verified structure files and public reference IDs only.
async function renderReport(projectRoot: string, outputDir: string, displayName?: string) {
  const runtime = join(projectRoot, ".runtime", "standard", "report");
  const python = join(runtime, "bin", "python");
  const managed = existsSync(python);
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "LANG", "TMPDIR", "FOLDSEEK_BIN", "FARMER_REPORT_FETCH_COORDINATES",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "PLAYWRIGHT_BROWSERS_PATH"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  if (managed) env.PLAYWRIGHT_BROWSERS_PATH = join(runtime, "browsers");
  await execFileAsync(managed ? python : "python3", [join(projectRoot, "src", "reporting", "python", "render_function_report.py"),
    "--output", outputDir, "--project-root", projectRoot, ...(displayName ? ["--display-name", displayName] : [])],
    { env, timeout: 600_000, maxBuffer: 4_000_000 });
}

const ASPECTS: Aspect[] = ["molecular_function", "biological_process", "cellular_component"];
const GO_TERM_PREVIEW_LIMIT = 6;

export interface JevFunctionReportOptions {
  queryConfidence?: unknown;
  displayName?: string;
  evidenceBundlePath: string;
  jevOutputDir: string;
  ontologyPath: string;
  outputDir: string;
  projectRoot: string;
  mode?: "live";
  reviseClaimsFrom?: string;
}

interface EvidenceRef {
  evidenceId: string;
  kind: string;
  label: string;
  payload: JsonObject;
}

interface LandscapeTerm {
  goId: string;
  termName: string;
  aspect: Aspect;
  localRank: number | null;
  globalRank: number | null;
  probability: number | null;
  confidence: number | null;
  ontologyDepth: number | null;
  parentsInPrediction: string[];
  childrenInPrediction: string[];
  ontologyAncestors: Array<{ goId: string; name: string; relation: string }>;
  evidenceIds: string[];
  evidenceSummary: JsonObject;
}

interface Landscape {
  schemaVersion: string;
  lockedAggregationHash: string;
  note: string;
  aspects: Array<{ aspect: Aspect; termCount: number; terms: LandscapeTerm[] }>;
}

export interface ReportAssets {
  queryConfidence?: unknown;
  targetId: string;
  sequence: string | null;
  queryPdb: string | null;
  referencePdb: string | null;
  referenceLabel: string | null;
  referenceHit: JsonObject | null;
  displayStructureHits?: JsonObject[];
  queryStructurePath: string | null;
  referenceStructurePath: string | null;
  referenceSuperposed: boolean;
  sequenceReferences: Record<string, string | null>;
  structureReferences: Record<string, {
    evidenceId: string;
    label: string;
    target: string;
    database: string;
    path: string | null;
    value: string | null;
    superposed: boolean;
  }>;
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function cleanText(value: unknown, limit = 1400): unknown {
  if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 8).map((item) => cleanText(item, Math.min(limit, 800)));
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value).slice(0, 80)) out[key] = cleanText(item, limit);
    return out;
  }
  return value;
}

async function readJson(path: string): Promise<JsonObject> {
  const value = JSON.parse(await readFile(resolve(path), "utf8"));
  if (!isObject(value)) throw new Error(`${path} must contain a JSON object`);
  return value;
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function recordId(record: JsonObject): string | undefined {
  for (const key of ["evidence_id", "evidenceId", "linkId", "mapping_id", "donorToken", "donor_token"]) {
    if (typeof record[key] === "string" && record[key].length > 0) return record[key];
  }
  return undefined;
}

function recordLabel(record: JsonObject): string {
  for (const key of ["description", "protein_name", "proteinName", "title", "target", "raw_title", "entry_name", "accession", "residue_range"]) {
    if (typeof record[key] === "string" && record[key].length > 0) return record[key];
  }
  return String(record.kind ?? record.source ?? "evidence record");
}

function addEvidenceRef(index: Map<string, EvidenceRef>, id: unknown, kind: string, record: JsonObject): void {
  if (typeof id !== "string" || id.length === 0) return;
  if (!index.has(id)) index.set(id, { evidenceId: id, kind, label: recordLabel(record), payload: cleanText(record) as JsonObject });
}

function buildEvidenceIndex(bundle: JsonObject, aggregation: JsonObject, lockedGoIds: Set<string>): Map<string, EvidenceRef> {
  const index = new Map<string, EvidenceRef>();
  const sections = [
    "domain_segments", "sequence_hits", "structure_hits", "uniprot_annotations", "pdb_annotations",
    "negative_search_evidence", "intrinsic_evidence",
  ];
  for (const section of sections) for (const record of objects(bundle[section])) addEvidenceRef(index, recordId(record), section, record);

  const candidateSources = isObject(bundle.candidate_sources) ? bundle.candidate_sources : {};
  for (const record of objects(candidateSources.go_candidates)) {
    const goId = typeof record.go_id === "string" ? record.go_id : "";
    if (lockedGoIds.has(goId)) addEvidenceRef(index, recordId(record), "go_candidate", record);
  }
  for (const record of objects(bundle.biolm_candidate_links)) {
    const goId = typeof record.goId === "string" ? record.goId : "";
    if (lockedGoIds.has(goId)) addEvidenceRef(index, recordId(record), "biolm_candidate_link", record);
  }
  for (const record of objects(bundle.biolm_donor_contexts)) addEvidenceRef(index, recordId(record), "biolm_donor_context", record);

  // The aggregation is the authoritative join between raw records and a GO
  // card. A card reference is a valid citation when its underlying raw
  // observation is represented only by the pinned PLM artifact ID.
  for (const card of objects(aggregation.cards)) {
    const goId = typeof card.goId === "string" ? card.goId : "";
    if (!lockedGoIds.has(goId)) continue;
    for (const evidenceId of strings(card.evidenceIds)) {
      addEvidenceRef(index, evidenceId, "jev_card_evidence", {
        evidence_id: evidenceId,
        goId,
        termName: card.termName,
        cardToken: card.cardToken,
        donorCount: card.donorCount,
        independentDonorCount: card.independentDonorCount,
        sourceTypeCounts: card.sourceTypeCounts,
        evidenceCodeCounts: card.evidenceCodeCounts,
        reasons: card.reasons,
      });
    }
  }
  return index;
}

function termName(ontologyById: Map<string, JsonObject>, row: JsonObject): string {
  const id = String(row.goId ?? "");
  const name = ontologyById.get(id)?.name;
  return typeof name === "string" && name.length > 0 ? name : String(row.termName ?? id);
}

function makeOntologyIndex(ontology: JsonObject): Map<string, JsonObject> {
  const result = new Map<string, JsonObject>();
  for (const term of objects(ontology.terms)) {
    if (typeof term.id === "string") result.set(term.id, term);
  }
  return result;
}

function parentIds(term: JsonObject): string[] {
  return objects(term.parents).map((parent) => String(parent.parentId ?? "")).filter((id) => id.startsWith("GO:"));
}

function makeLandscape(
  ranked: JsonObject,
  aggregation: JsonObject,
  ontology: JsonObject,
  index: Map<string, EvidenceRef>,
): { landscape: Landscape; rowByGoId: Map<string, JsonObject>; lockedGoIds: Set<string> } {
  const ontologyById = makeOntologyIndex(ontology);
  const cardsByGoId = new Map(objects(aggregation.cards).map((card) => [String(card.goId), card] as const));
  const rows = objects(ranked.rows).filter((row) => ASPECTS.includes(row.aspect as Aspect) && typeof row.goId === "string");
  const lockedGoIds = new Set(rows.map((row) => String(row.goId)));
  const rowByGoId = new Map<string, JsonObject>();
  for (const row of rows) {
    const existing = rowByGoId.get(String(row.goId));
    if (!existing || Number(row.localRank ?? 1e9) < Number(existing.localRank ?? 1e9)) rowByGoId.set(String(row.goId), row);
  }
  const byAspect = new Map<Aspect, LandscapeTerm[]>();
  for (const aspect of ASPECTS) byAspect.set(aspect, []);
  for (const row of rows) {
    const goId = String(row.goId);
    const card = cardsByGoId.get(goId) ?? {};
    const ontologyTerm = ontologyById.get(goId) ?? {};
    const evidenceIds = strings(card.evidenceIds);
    const parentsInPrediction = parentIds(ontologyTerm).filter((parent) => lockedGoIds.has(parent));
    const ancestors: Array<{ goId: string; name: string; relation: string }> = [];
    const seen = new Set<string>();
    let current = goId;
    for (let depth = 0; depth < 8; depth += 1) {
      const parents = parentIds(ontologyById.get(current) ?? {});
      const parent = parents.find((candidate) => !seen.has(candidate));
      if (!parent) break;
      seen.add(parent);
      const parentTerm = ontologyById.get(parent);
      ancestors.push({ goId: parent, name: String(parentTerm?.name ?? parent), relation: "is_a" });
      current = parent;
    }
    const evidenceSummary: JsonObject = {
      donorCount: card.donorCount ?? 0,
      independentDonorCount: card.independentDonorCount ?? 0,
      sequenceHitCount: card.sequenceHitCount ?? 0,
      structureHitCount: card.structureHitCount ?? 0,
      annotationDonorCount: card.annotationDonorCount ?? 0,
      biolmDonorCount: card.biolmDonorCount ?? 0,
      biolmLinkCount: card.biolmLinkCount ?? 0,
      evidenceCodeCounts: card.evidenceCodeCounts ?? {},
      sourceTypeCounts: card.sourceTypeCounts ?? {},
      referenceCount: card.referenceCount ?? 0,
      directTransferCount: card.directTransferCount ?? 0,
      auxiliaryTransferCount: card.auxiliaryTransferCount ?? 0,
      reasons: strings(card.reasons).slice(0, 8),
      evidenceReferencesAvailable: evidenceIds.filter((id) => index.has(id)).length,
    };
    byAspect.get(row.aspect as Aspect)!.push({
      goId,
      termName: termName(ontologyById, row),
      aspect: row.aspect as Aspect,
      localRank: finiteNumber(row.localRank),
      globalRank: finiteNumber(row.globalRank),
      probability: finiteNumber(row.globalProbability ?? row.localProbability),
      confidence: finiteNumber(row.confidence),
      ontologyDepth: finiteNumber(card.ontologyDepth),
      parentsInPrediction,
      childrenInPrediction: [],
      ontologyAncestors: ancestors,
      evidenceIds,
      evidenceSummary,
    });
  }
  const allTerms = [...byAspect.values()].flat();
  const byId = new Map(allTerms.map((term) => [term.goId, term] as const));
  for (const term of allTerms) for (const parent of term.parentsInPrediction) byId.get(parent)?.childrenInPrediction.push(term.goId);
  for (const terms of byAspect.values()) terms.sort(compareFrozenRanks);
  return {
    landscape: {
      schemaVersion: "jev-function-landscape.v1",
      lockedAggregationHash: String(ranked.aggregationHash ?? aggregation.aggregationHash ?? ""),
      note: "Every term shown is already present in the immutable Jev ranked output. Ontology ancestors outside this set are context only and are never new predictions.",
      aspects: ASPECTS.map((aspect) => ({ aspect, termCount: byAspect.get(aspect)!.length, terms: byAspect.get(aspect)! })),
    },
    rowByGoId,
    lockedGoIds,
  };
}

async function resolvePLMDonorNames(bundle: JsonObject, outputDir: string): Promise<Map<string, string>> {
  const donors = objects(bundle.biolm_donor_contexts);
  const accessions = [...new Set(donors
    .map((record) => canonicalAccession(record.canonicalAccession))
    .filter((accession) => /^[A-Z0-9][A-Z0-9_.-]{2,15}$/i.test(accession)))];
  const names = new Map<string, string>();
  if (accessions.length === 0) return names;
  const runtime = isObject(bundle.runtime) ? bundle.runtime : {};
  const database = boundDatabase(runtime.blast_database);
  const binary = findBlastDbCmd();
  if (!database || !binary) return names;
  const batchPath = join(outputDir, ".plm-donor-accessions.txt");
  await writeFile(batchPath, `${accessions.join("\n")}\n`, "utf8");
  try {
    const result = await execFileAsync(binary, ["-db", database, "-entry_batch", batchPath, "-outfmt", "%a\t%t"], {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const line of result.stdout.split(/\r?\n/)) {
      const [rawAccession, ...titleParts] = line.split("\t");
      const title = titleParts.join("\t").trim();
      const accession = canonicalAccession(rawAccession);
      if (!accession || !title) continue;
      const name = title.split(/\s+OS=/i, 1)[0].trim();
      if (name && !/^unknown$/i.test(name)) names.set(accession, name);
    }
  } catch {
    // The report remains valid when the optional display-only name lookup is unavailable.
  } finally {
    await rm(batchPath, { force: true }).catch(() => undefined);
  }
  return names;
}

function usableDonorName(value: unknown, accession: string): string {
  const name = String(value ?? "").trim();
  if (!name || /^(?:unknown|n\/a|not available)$/i.test(name)) return "";
  const canonicalName = canonicalAccession(name).trim().toUpperCase();
  const canonicalId = canonicalAccession(accession).trim().toUpperCase();
  return canonicalName && canonicalId && canonicalName === canonicalId ? "" : name;
}

function buildEvidenceDossier(bundle: JsonObject, landscape: Landscape, index: Map<string, EvidenceRef>, donorNames = new Map<string, string>()): JsonObject {
  const lockedGoIds = new Set(landscape.aspects.flatMap((aspect) => aspect.terms.map((term) => term.goId)));
  const direct: JsonObject = {};
  const perSectionLimit: Record<string, number> = {
    sequence_hits: 12, structure_hits: 30, domain_segments: 12, uniprot_annotations: 20,
    pdb_annotations: 12, negative_search_evidence: 20, intrinsic_evidence: 8,
  };
  for (const [section, limit] of Object.entries(perSectionLimit)) {
    const values = objects(bundle[section]);
    const sorted = section === "structure_hits"
      ? [...values].sort((left, right) => Number(right.alignment_tm_score ?? 0) - Number(left.alignment_tm_score ?? 0))
      : values;
    direct[section] = sorted.slice(0, limit).map((record) => cleanText(record));
  }
  const candidateSources = isObject(bundle.candidate_sources) ? bundle.candidate_sources : {};
  direct.go_candidates = objects(candidateSources.go_candidates).filter((record) => lockedGoIds.has(String(record.go_id ?? ""))).slice(0, 240).map((record) => cleanText(record));
  direct.biolm_candidate_links = objects(bundle.biolm_candidate_links).filter((record) => lockedGoIds.has(String(record.goId ?? ""))).slice(0, 240).map((record) => cleanText(record));
  direct.biolm_donor_contexts = objects(bundle.biolm_donor_contexts).slice(0, 60).map((record) => {
    const accession = canonicalAccession(record.canonicalAccession);
    const recordedName = usableDonorName(record.proteinName, accession);
    const proteinName = recordedName || usableDonorName(donorNames.get(accession), accession) || "unknown";
    return cleanText({
    donorToken: record.donorToken,
    canonicalAccession: record.canonicalAccession,
    proteinName,
    taxonId: record.taxonId,
    maxCosine: record.maxCosine,
    bioLMModels: record.bioLMModels,
    goEvidence: record.goEvidence,
    negativeConstraints: record.negativeConstraints,
    });
  });
  const protein = isObject(bundle.protein) ? bundle.protein : {};
  return {
    schemaVersion: "jev-function-evidence-dossier.v1",
    protein: cleanText(protein),
    limitations: strings(bundle.limitations),
    resourceBinding: cleanText({
      runtime: bundle.runtime ?? null,
      jevBaseline: bundle.jev_baseline_binding ?? null,
    }),
    sectionCounts: Object.fromEntries(Object.entries(perSectionLimit).map(([section]) => [section, objects(bundle[section]).length])),
    direct,
    availableEvidenceIds: [...index.keys()].sort(),
    note: "This dossier is a bounded read view. Exact source artifacts remain under locked_jev/ and the frozen prediction directory; the report agent may cite only IDs returned by inspect_evidence or inspect_go_term.",
  };
}

function noCandidatesResult(): Awaited<ReturnType<typeof runFunctionalClaims>> {
  const statement = "No transferable GO candidates were retained for this protein.";
  return {
    submission: {
      displayTitle: "No defensible function hypothesis",
      displayDescription: statement,
      statement,
      resolution: "unresolved",
      confidence: "insufficient",
      aspectInterpretations: Object.fromEntries(ASPECTS.map(aspect => [aspect, {
        statement: `No GO terms were retained for ${displayAspect(aspect)}.`,
        supportingGoTerms: [], evidenceClaims: [], alternatives: [], conflicts: [], limitations: [],
      }])),
      crossAspectSynthesis: {
        statement, mechanisticClues: [], evidenceClaims: [], alternatives: [], conflicts: [], limitations: [],
      },
    },
    audit: {
      mode: "no_candidates", modelProvider: null, modelId: null, thinkingLevel: null,
      stats: { inputTokens: 0, outputTokens: 0, totalTokens: 0, toolCalls: 0 },
    },
  };
}

function validateSubmission(submission: JsonObject, landscape: Landscape, index: Map<string, EvidenceRef>): void {
  const termsById = new Map(landscape.aspects.flatMap((aspect) => aspect.terms).map((term) => [term.goId, term] as const));
  const citedGoIds = new Set<string>();
  const citedEvidence = new Set<string>();
  if (Object.prototype.hasOwnProperty.call(submission, "primaryAspect")) throw new Error("Report schema v3 uses complementary aspect interpretations and has no primaryAspect field");
  const displayTitle = String(submission.displayTitle ?? "").replace(/\s+/g, " ").trim();
  const displayDescription = String(submission.displayDescription ?? "").replace(/\s+/g, " ").trim();
  if (displayTitle.length < 8 || displayTitle.length > 120) throw new Error("Report displayTitle must be 8-120 characters");
  if (displayDescription.length < 30 || displayDescription.length > 360) throw new Error("Report displayDescription must be 30-360 characters");
  if (/[…]|\.\.\./.test(displayTitle)) throw new Error("Report displayTitle must not contain an ellipsis");
  if (/^(?:the|this)\s+\d+[-\s]?residue\s+(?:query|protein|target)\b/i.test(displayTitle) || /^(?:the|this)\s+(?:query|protein|target)\s+(?:is|appears)\b/i.test(displayTitle)) throw new Error("Report displayTitle must omit query/residue prefixes");
  const collectEvidence = (values: unknown): void => {
    for (const value of objects(values)) {
      for (const evidenceId of strings(value.evidenceIds)) {
        if (!index.has(evidenceId)) throw new Error(`Report cites evidence ID absent from locked dossier: ${evidenceId}`);
        citedEvidence.add(evidenceId);
      }
    }
  };
  if (!termsById.size && submission.resolution !== "unresolved") throw new Error("Empty predictions require an unresolved interpretation");
  const aspectInterpretations = isObject(submission.aspectInterpretations) ? submission.aspectInterpretations : null;
  if (!aspectInterpretations) throw new Error("Report must provide aspectInterpretations for all three GO aspects");
  for (const aspect of ASPECTS) {
    const interpretation = aspectInterpretations[aspect];
    if (!isObject(interpretation)) throw new Error(`Report is missing the ${aspect} interpretation`);
    if (Object.prototype.hasOwnProperty.call(interpretation, "resolution") || Object.prototype.hasOwnProperty.call(interpretation, "confidence")) throw new Error(`Report assigns per-aspect resolution/confidence to ${aspect}; only the integrated conclusion may carry resolution and confidence`);
    for (const term of objects(interpretation.supportingGoTerms)) {
      const goId = String(term.goId ?? "");
      const locked = termsById.get(goId);
      if (!locked) throw new Error(`Report cites GO ID absent from locked Jev output: ${goId}`);
      if (locked.aspect !== aspect) throw new Error(`Report assigns ${goId} to the wrong aspect: expected ${locked.aspect}, received ${aspect}`);
      citedGoIds.add(goId);
    }
    for (const alternative of objects(interpretation.alternatives)) {
      for (const goId of strings(alternative.relatedGoIds)) {
        if (!termsById.has(goId)) throw new Error(`Alternative cites GO ID absent from locked Jev output: ${goId}`);
        citedGoIds.add(goId);
      }
    }
    collectEvidence(interpretation.evidenceClaims);
    collectEvidence(interpretation.alternatives);
    collectEvidence(interpretation.conflicts);
  }
  const synthesis = isObject(submission.crossAspectSynthesis) ? submission.crossAspectSynthesis : null;
  if (!synthesis) throw new Error("Report must provide crossAspectSynthesis for the integrated protein judgment");
  for (const alternative of objects(synthesis.alternatives)) {
    for (const goId of strings(alternative.relatedGoIds)) {
      if (!termsById.has(goId)) throw new Error(`Cross-aspect alternative cites GO ID absent from locked Jev output: ${goId}`);
      citedGoIds.add(goId);
    }
  }
  collectEvidence(synthesis.mechanisticClues);
  collectEvidence(synthesis.evidenceClaims);
  collectEvidence(synthesis.alternatives);
  collectEvidence(synthesis.conflicts);
  if (termsById.size > 0 && citedGoIds.size === 0) throw new Error("Report must cite at least one locked Jev GO term when the landscape contains predictions");
  if (termsById.size > 0 && citedEvidence.size === 0) throw new Error("Report must cite at least one exact evidence ID");
  // A GO ID mentioned in prose is still a biological assertion. Reject a
  // newly minted ID even when it is outside the structured term arrays.
  const mentionedGoIds = new Set((JSON.stringify(submission).match(/GO:[0-9]{7}/g) ?? []));
  for (const goId of mentionedGoIds) if (!termsById.has(goId)) throw new Error(`Report text mentions GO ID absent from locked Jev output: ${goId}`);
}

function enrichSubmission(submission: JsonObject, landscape: Landscape, sourceHashes: JsonObject, agentAudit: JsonObject): JsonObject {
  const termsById = new Map(landscape.aspects.flatMap((aspect) => aspect.terms).map((term) => [term.goId, term] as const));
  const enrichTerms = (values: unknown, aspect: Aspect): JsonObject[] => objects(values).map((item) => {
    const locked = termsById.get(String(item.goId));
    if (!locked) throw new Error(`Cannot enrich unknown GO ID ${String(item.goId)}`);
    if (locked.aspect !== aspect) throw new Error(`Cannot enrich ${String(item.goId)} under aspect ${aspect}`);
    return { ...item, termName: locked.termName, aspect: locked.aspect, localRank: locked.localRank, globalRank: locked.globalRank, probability: locked.probability, JevConfidence: locked.confidence };
  });
  const enrichAlternatives = (values: unknown): JsonObject[] => objects(values).map((item) => ({
    ...item,
    relatedGoTerms: strings(item.relatedGoIds).map((goId) => {
      const locked = termsById.get(goId);
      return locked ? { goId, termName: locked.termName, aspect: locked.aspect, localRank: locked.localRank, probability: locked.probability } : { goId };
    }),
  }));
  const rawAspects = isObject(submission.aspectInterpretations) ? submission.aspectInterpretations : {};
  const aspectInterpretations: JsonObject = {};
  for (const aspect of ASPECTS) {
    const value = isObject(rawAspects[aspect]) ? rawAspects[aspect] : {};
    aspectInterpretations[aspect] = {
      statement: value.statement,
      supportingGoTerms: enrichTerms(value.supportingGoTerms, aspect),
      evidenceClaims: objects(value.evidenceClaims),
      alternatives: enrichAlternatives(value.alternatives),
      conflicts: objects(value.conflicts),
      limitations: strings(value.limitations),
    };
  }
  const synthesis = isObject(submission.crossAspectSynthesis) ? submission.crossAspectSynthesis : {};
  return {
    schemaVersion: submission.functionalClaims?.assessmentModel ? "jev-function-report.v5" : submission.functionalClaims ? "jev-function-report.v4" : "jev-function-report.v3",
    ...(submission.functionalClaims ? { functionalClaims: submission.functionalClaims } : {}),
    interpretationBoundary: "Post-hoc interpretation of an immutable Jev GO ranking; this report does not expose Jev internal reasoning and does not modify its output.",
    lockedJev: {
      aggregationHash: landscape.lockedAggregationHash,
      sourceHashes,
      allPredictedGoIds: landscape.aspects.flatMap((aspect) => aspect.terms.map((term) => term.goId)),
    },
    conclusion: {
      displayTitle: submission.displayTitle,
      displayDescription: submission.displayDescription,
      statement: submission.statement,
      resolution: submission.resolution,
      ...(submission.functionalClaims?.assessmentModel ? { assessmentModel: submission.functionalClaims.assessmentModel } : { confidence: submission.confidence }),
    },
    aspectInterpretations,
    crossAspectSynthesis: {
      statement: synthesis.statement,
      mechanisticClues: objects(synthesis.mechanisticClues),
      evidenceClaims: objects(synthesis.evidenceClaims),
      alternatives: enrichAlternatives(synthesis.alternatives),
      conflicts: objects(synthesis.conflicts),
      limitations: strings(synthesis.limitations),
    },
    agentAudit,
  };
}

function markdown(value: unknown): string {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderJevFunctionMarkdown(report: JsonObject, landscape: Landscape): string {
  const aspectInterpretations = isObject(report.aspectInterpretations) ? report.aspectInterpretations : {};
  const synthesis = isObject(report.crossAspectSynthesis) ? report.crossAspectSynthesis : {};
  const conclusionView = conclusionPresentation(report.conclusion);
  if (report.functionalClaims) {
    const rows = landscape.aspects.flatMap(aspect => aspect.terms.map(term => ({ ...term, aspect: aspect.aspect })))
      .sort((a, b) => a.aspect.localeCompare(b.aspect) || (a.globalRank ?? 1e6) - (b.globalRank ?? 1e6) || (a.localRank ?? 1e6) - (b.localRank ?? 1e6));
    return [`# ${conclusionView.title}`, "",
      `**Functional interpretation level** ${interpretationLabel(report.functionalClaims.resolution ?? report.conclusion.resolution)}`, "",
      conclusionView.description, "", report.conclusion.statement, "",
      report.functionalClaims.assessmentModel
        ? "Evidence categories describe the sources supporting each claim."
        : `Qualitative confidence: ${report.conclusion.confidence}.`, "",
      functionalClaimsMarkdown(report.functionalClaims), "## GO predictions", "",
      "Jev scores express relative support within each GO aspect. A blank global rank means no global comparison was assigned.", "",
      "| Aspect | Global rank | Local rank | GO | Term | Jev score |", "| --- | ---: | ---: | --- | --- | ---: |",
      ...rows.map(t => `| ${t.aspect} | ${t.globalRank ?? ""} | ${t.localRank ?? ""} | ${t.goId} | ${markdown(t.termName)} | ${t.probability ?? ""} |`), "",
    ].join("\n");
  }
  const lines: string[] = [
    "# Protein function report", "",
    `**${markdown(conclusionView.title)}**`, "",
    `${markdown(conclusionView.description)}`, "",
    `- Functional interpretation level: **${interpretationLabel(report.conclusion.resolution)}**`,
    `- Qualitative confidence: **${markdown(report.conclusion.confidence)}**`, "",
  ];
  if (report.status === "no_candidates") return lines.join("\n");
  lines.push("## Interpretation by GO aspect", "");
  for (const aspect of ASPECTS) {
    const value = isObject(aspectInterpretations[aspect]) ? aspectInterpretations[aspect] : {};
    lines.push(`### ${displayAspect(aspect)}`, "");
    if (value.statement) lines.push(markdown(value.statement), "");
    const terms = objects(value.supportingGoTerms);
    if (terms.length) lines.push("| Role | GO ID | Term | Jev local rank | Jev score | Rationale |", "| --- | --- | --- | ---: | ---: | --- |");
    else if (!value.statement) lines.push("No supporting GO terms.");
    for (const term of terms) lines.push(`| ${markdown(term.role)} | ${markdown(term.goId)} | ${markdown(term.termName)} | ${term.localRank ?? "—"} | ${term.probability == null ? "—" : Number(term.probability).toFixed(4)} | ${markdown(term.rationale)} |`);
    lines.push("");
    for (const claim of objects(value.evidenceClaims)) lines.push(`- ${markdown(claim.claim)} — ${strings(claim.modalities).join(", ") || "unspecified modality"}; citations: ${strings(claim.evidenceIds).join(", ")}`);
    for (const alternative of objects(value.alternatives)) lines.push(`- Alternative: **${markdown(alternative.label)}** — ${markdown(alternative.rationale)}`);
    for (const conflict of objects(value.conflicts)) lines.push(`- Conflict: ${markdown(conflict.description)}`);
    for (const limitation of strings(value.limitations)) lines.push(`- Limitation: ${markdown(limitation)}`);
  }
  if (synthesis.statement) lines.push("", "## Cross-aspect synthesis", "", markdown(synthesis.statement));
  if (objects(synthesis.mechanisticClues).length) lines.push("", "### Mechanistic clues", "");
  for (const clue of objects(synthesis.mechanisticClues)) lines.push(`- ${markdown(clue.clue)} (evidence: ${strings(clue.evidenceIds).join(", ")})`);
  if (objects(synthesis.evidenceClaims).length) lines.push("", "### Supporting evidence", "");
  for (const claim of objects(synthesis.evidenceClaims)) lines.push(`- ${markdown(claim.claim)} — ${strings(claim.modalities).join(", ") || "unspecified modality"}; citations: ${strings(claim.evidenceIds).join(", ")}`);
  if (objects(synthesis.alternatives).length) lines.push("", "### Alternative interpretations", "");
  for (const alternative of objects(synthesis.alternatives)) lines.push(`- **${markdown(alternative.label)}** — ${markdown(alternative.rationale)} (evidence: ${strings(alternative.evidenceIds).join(", ") || "none"})`);
  if (objects(synthesis.conflicts).length || strings(synthesis.limitations).length) lines.push("", "### Conflicts and limitations", "");
  for (const conflict of objects(synthesis.conflicts)) lines.push(`- Conflict: ${markdown(conflict.description)} (evidence: ${strings(conflict.evidenceIds).join(", ") || "none"})`);
  for (const limitation of strings(synthesis.limitations)) lines.push(`- ${markdown(limitation)}`);
  return `${lines.join("\n")}\n`;
}

function htmlEscape(value: unknown): string {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function compactText(value: unknown, limit = 210): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const sentence = text.match(/^(.{40,260}?[.!?])(?:\s|$)/)?.[1];
  if (sentence && sentence.length <= limit) return sentence;
  return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

function stripQueryConclusionPrefix(value: unknown): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  const stripped = text
    .replace(/^(?:the|this)\s+\d+[-\s]?residue\s+(?:query|protein|target)\s+(?:is|appears\s+to\s+be|is\s+likely\s+to\s+be)\s+/i, "")
    .replace(/^(?:the|this)\s+(?:query|protein|target)\s+(?:is|appears\s+to\s+be|is\s+likely\s+to\s+be)\s+/i, "");
  return stripped ? `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}` : text;
}

function conclusionPresentation(value: unknown): { title: string; description: string } {
  const conclusion = isObject(value) ? value : {};
  const fallback = "No defensible function hypothesis was retained.";
  const title = String(conclusion.displayTitle ?? "").replace(/\s+/g, " ").trim();
  const description = String(conclusion.displayDescription ?? "").replace(/\s+/g, " ").trim();
  if (title && description) return { title, description };
  // A complete statement supplies the fallback when the title is absent.
  const statement = stripQueryConclusionPrefix(conclusion.statement || fallback) || fallback;
  return { title: statement, description: statement };
}

function safeJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

function b64(value: string | null): string {
  return value ? Buffer.from(value, "utf8").toString("base64") : "";
}

function displayAspect(value: unknown): string {
  return String(value ?? "").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function displayNumber(value: unknown, digits = 3): string {
  const number = finiteNumber(value);
  return number === null ? "—" : number.toFixed(digits);
}

function displayPercent(value: unknown): string {
  const number = finiteNumber(value);
  return number === null ? "—" : `${(number * 100).toFixed(1)}%`;
}

function readSequenceFasta(text: string): string {
  return text.split(/\r?\n/).filter((line) => !line.startsWith(">" )).join("").replace(/\s+/g, "").toUpperCase();
}

function parseCaCoordinates(pdb: string | null): Array<{ x: number; y: number; z: number; resi: number }> {
  if (!pdb) return [];
  const points: Array<{ x: number; y: number; z: number; resi: number }> = [];
  for (const line of pdb.split(/\r?\n/)) {
    if (!(line.startsWith("ATOM") || line.startsWith("HETATM"))) continue;
    if (line.slice(12, 16).trim().toUpperCase() !== "CA") continue;
    const x = Number(line.slice(30, 38));
    const y = Number(line.slice(38, 46));
    const z = Number(line.slice(46, 54));
    const resi = Number(line.slice(22, 26));
    if ([x, y, z, resi].every(Number.isFinite)) points.push({ x, y, z, resi });
  }
  return points;
}

function readPdbSequence(pdb: string | null): string {
  if (!pdb) return "";
  const map: Record<string, string> = {
    ALA: "A", ARG: "R", ASN: "N", ASP: "D", CYS: "C", GLN: "Q", GLU: "E", GLY: "G", HIS: "H", ILE: "I",
    LEU: "L", LYS: "K", MET: "M", PHE: "F", PRO: "P", SER: "S", THR: "T", TRP: "W", TYR: "Y", VAL: "V",
    MSE: "M",
  };
  const residues: string[] = [];
  const seen = new Set<string>();
  for (const line of pdb.split(/\r?\n/)) {
    if (!line.startsWith("ATOM") || line.slice(12, 16).trim().toUpperCase() !== "CA") continue;
    const key = `${line.slice(21, 22)}:${line.slice(22, 26).trim()}:${line.slice(26, 27)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    residues.push(map[line.slice(17, 20).trim().toUpperCase()] ?? "X");
  }
  return residues.join("");
}

function queryPlddt(assets: ReportAssets, protein: JsonObject) {
  const { queryPdb: pdb, queryConfidence } = assets;
  if (!pdb || /^EXPDTA[ \t]+(?!THEORETICAL MODEL|COMPUTATIONAL MODEL)\S/im.test(pdb)) return null;
  // Only older reports rely on the AlphaFold metadata in the evidence bundle.
  if (queryConfidence === undefined) {
    const mean = protein.structure_mean_plddt;
    if (protein.structure_confidence_source !== "alphafold_plddt" ||
        typeof mean !== "number" || !Number.isFinite(mean) || mean < 0 || mean > 100) return null;
    return { source: "alphafold_plddt", scores: null, mean };
  }
  if (!isObject(queryConfidence) || !isObject(queryConfidence.scores)) return null;
  const { source, scores } = queryConfidence;
  if (!["modelcif_plddt", "alphafold_plddt", "simplefold_plddt", "esmfold_plddt", "pdb_plddt"].includes(source)) return null;
  const values = Object.values(scores);
  if (!values.length || !values.every(v => typeof v === "number" && v >= 0 && v <= 100)) return null;
  return { source, scores, mean: values.reduce((sum, v) => sum + v, 0) / values.length };
}

function projectedOverlayPaths(queryPdb: string | null, referencePdb: string | null, width: number, height: number, margin = 34): { query: string; reference: string } {
  const query = parseCaCoordinates(queryPdb);
  const reference = parseCaCoordinates(referencePdb);
  const all = [...query, ...reference];
  if (all.length < 2) return { query: "", reference: "" };
  const cx = all.reduce((sum, point) => sum + point.x, 0) / all.length;
  const cy = all.reduce((sum, point) => sum + point.y, 0) / all.length;
  const centered = all.map((point) => ({ ...point, x: point.x - cx, y: point.y - cy }));
  const minX = Math.min(...centered.map((point) => point.x));
  const maxX = Math.max(...centered.map((point) => point.x));
  const minY = Math.min(...centered.map((point) => point.y));
  const maxY = Math.max(...centered.map((point) => point.y));
  const rangeX = Math.max(maxX - minX, 1);
  const rangeY = Math.max(maxY - minY, 1);
  const scale = Math.min((width - margin * 2) / rangeX, (height - margin * 2) / rangeY);
  const dx = (width - rangeX * scale) / 2;
  const dy = (height - rangeY * scale) / 2;
  const path = (points: Array<{ x: number; y: number }>): string => points.map((point, index) => `${index === 0 ? "M" : "L"}${(dx + (point.x - minX) * scale).toFixed(1)},${(height - (dy + (point.y - minY) * scale)).toFixed(1)}`).join(" ");
  return { query: path(centered.slice(0, query.length)), reference: path(centered.slice(query.length)) };
}

function parseDomainIntervals(value: unknown): Array<[number, number]> {
  if (typeof value !== "string") return [];
  const intervals: Array<[number, number]> = [];
  for (const part of value.split("_")) {
    const match = part.match(/^(\d+)-(\d+)$/);
    if (match) intervals.push([Number(match[1]), Number(match[2])]);
  }
  return intervals;
}

function renderAlignmentSvg(assets: ReportAssets, dossier: JsonObject, referenceOverride?: { pdb: string; label: string; hit: JsonObject }): string {
  const protein = isObject(dossier.protein) ? dossier.protein : {};
  const length = Math.max(1, Number(protein.sequence_length ?? assets.sequence?.length ?? 1));
  const width = 820;
  const height = 358;
  const referencePdb = referenceOverride?.pdb ?? assets.referencePdb;
  const overlayPaths = projectedOverlayPaths(assets.queryPdb, referencePdb, 730, 210);
  const queryPath = overlayPaths.query;
  const referencePath = overlayPaths.reference;
  const referenceName = referenceOverride?.label ?? assets.referenceLabel ?? "best locked Foldseek reference";
  const domains = objects(isObject(dossier.direct) ? dossier.direct.domain_segments : []).slice(0, 8);
  const domainPalette = ["#16768a", "#7957a8", "#287f6a", "#d9824b", "#376fb1", "#9b5c87"];
  const domainRects = domains.flatMap((domain, index) => {
    const intervals = parseDomainIntervals(domain.residue_range);
    return intervals.map(([start, end]) => {
      const x = 50 + ((start - 1) / length) * 720;
      const w = Math.max(2, ((end - start + 1) / length) * 720);
      return `<rect x="${x.toFixed(1)}" y="303" width="${w.toFixed(1)}" height="16" rx="4" fill="${domainPalette[index % domainPalette.length]}" opacity=".88"><title>${htmlEscape(`${domain.method ?? "domain"} ${domain.residue_range ?? ""}`)}</title></rect>`;
    });
  }).join("");
  const fullHit = referenceOverride?.hit ?? assets.referenceHit ?? {};
  const metrics = [
    ["TM-score", displayNumber(fullHit.alignment_tm_score, 3)],
    ["Query coverage", displayPercent(fullHit.query_coverage)],
    ["Reference coverage", displayPercent(fullHit.target_coverage)],
    ["Scope", String(fullHit.scope ?? "—")],
  ];
  const metricSvg = metrics.map(([label, value], index) => {
    const x = 50 + index * 178;
    return `<g transform="translate(${x},34)"><rect width="160" height="42" rx="9" fill="#f1f6f6" stroke="#d8e4e7"/><text x="12" y="16" class="metric-label">${htmlEscape(label)}</text><text x="12" y="33" class="metric-value">${htmlEscape(value)}</text></g>`;
  }).join("");
  return `<svg class="alignment-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Structural alignment overlay of the query and the best locked Foldseek reference" xmlns="http://www.w3.org/2000/svg">
    <style>.metric-label{font:700 10px ui-sans-serif,system-ui,sans-serif;fill:#5e6f79}.metric-value{font:800 14px ui-sans-serif,system-ui,sans-serif;fill:#103f57}.axis{font:600 10px ui-sans-serif,system-ui,sans-serif;fill:#5e6f79}.legend{font:700 11px ui-sans-serif,system-ui,sans-serif;fill:#18242e}.note{font:500 10px ui-sans-serif,system-ui,sans-serif;fill:#5e6f79}</style>
    <rect width="${width}" height="${height}" rx="14" fill="#ffffff"/>
    ${metricSvg}
    <g transform="translate(50,94)"><rect width="720" height="210" rx="10" fill="#fbfdfd" stroke="#d8e4e7"/><path d="${htmlEscape(queryPath)}" fill="none" stroke="#16768a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity=".86"/><path d="${htmlEscape(referencePath)}" fill="none" stroke="#d9824b" stroke-width="2.5" stroke-dasharray="7 5" stroke-linecap="round" stroke-linejoin="round" opacity=".72"/>${!referencePath ? `<text x="360" y="104" text-anchor="middle" class="note">Reference coordinates are not present in this local resource plane; locked alignment metrics are retained above.</text>` : ""}</g>
    <g transform="translate(50,112)"><line x1="0" y1="0" x2="20" y2="0" stroke="#16768a" stroke-width="3"/><text x="27" y="4" class="legend">Query structure</text><line x1="145" y1="0" x2="165" y2="0" stroke="#d9824b" stroke-width="3" stroke-dasharray="7 5"/><text x="172" y="4" class="legend">${htmlEscape(referenceName)}</text></g>
    <g transform="translate(50,302)"><text x="0" y="-9" class="axis">Domain architecture</text>${domainRects}<line x1="0" y1="20" x2="720" y2="20" stroke="#b7c7cb"/><text x="0" y="35" class="axis">1</text><text x="700" y="35" class="axis">${htmlEscape(length)}</text></g>
  </svg>`;
}

function findStructureInputPaths(evidenceBundlePath: string, jevOutputDir: string, targetId: string): { sequence: string[]; structure: string[] } {
  const bundleDir = dirname(resolve(evidenceBundlePath));
  const outputParent = dirname(resolve(jevOutputDir));
  const configuredRoot = process.env.FARMER_REPORT_INPUT_ROOT;
  const inputRoots = configuredRoot ? [configuredRoot] : [];
  return {
    sequence: [
      join(bundleDir, "..", "input", "sequence.fasta"),
      join(bundleDir, "..", "..", "inputs", `${targetId}.fasta`),
      join(outputParent, "..", "inputs", `${targetId}.fasta`),
      ...inputRoots.map((root) => join(root, targetId, "sequence.fasta")),
    ],
    structure: [
      join(bundleDir, "..", "input", "structure.pdb"),
      join(bundleDir, "..", "..", "inputs", `${targetId}.pdb`),
      join(outputParent, "..", "inputs", `${targetId}.pdb`),
      ...inputRoots.map((root) => join(root, targetId, "structure.pdb")),
    ],
  };
}

async function readFirstExisting(paths: string[]): Promise<{ path: string; value: string } | null> {
  for (const path of paths) {
    try {
      return { path, value: await readFile(path, "utf8") };
    } catch {
      // Try the next explicitly configured or bundle-relative path.
    }
  }
  return null;
}

function chooseReferenceHit(dossier: JsonObject): JsonObject | null {
  const hits = objects(isObject(dossier.direct) ? dossier.direct.structure_hits : {});
  const pdbFull = hits.filter((hit) => String(hit.scope ?? "") === "full_length" && String(hit.reference_database ?? "").toLowerCase() === "pdb");
  const full = pdbFull.length > 0 ? pdbFull : hits.filter((hit) => String(hit.scope ?? "") === "full_length");
  return [...full].sort((left, right) => Number(right.alignment_tm_score ?? 0) - Number(left.alignment_tm_score ?? 0))[0] ?? null;
}

function boundDatabase(path: unknown): string {
  return typeof path === "string" && path.length > 0 ? resolve(root, path) : "";
}

function findFoldseekBinary(): string | null {
  const candidates = [
    process.env.FOLDSEEK_BIN,
    join(root, "resources", "tools", "bin", "foldseek"),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return true; } catch { return false; }
  }) ?? null;
}

function findBlastDbCmd(): string | null {
  const candidates = [
    process.env.BLASTDBCMD_BIN,
    join(root, "resources", "tools", "bin", "blastdbcmd"),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return true; } catch { return false; }
  }) ?? null;
}

function canonicalAccession(value: unknown): string {
  const raw = String(value ?? "");
  const parts = raw.split("|").filter(Boolean);
  return parts.length >= 2 ? parts[1] : raw;
}

async function extractBlastSubjectSequence(runtime: JsonObject, hit: JsonObject): Promise<string | null> {
  const database = boundDatabase(runtime.blast_database);
  const binary = findBlastDbCmd();
  const accession = canonicalAccession(hit.accession ?? hit.hit_id);
  if (!database || !binary || !accession) return null;
  try {
    const result = await execFileAsync(binary, ["-db", database, "-entry", accession, "-outfmt", "%s"], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
    const sequence = result.stdout.replace(/\s+/g, "").toUpperCase().replace(/[^A-Z]/g, "");
    return sequence || null;
  } catch {
    return null;
  }
}

async function foldseekSuperpose(binary: string, queryPath: string, referencePath: string, outputPath: string, assetDir: string, projectRoot: string): Promise<{ value: string; rmsd: number | null } | null> {
  const stem = `foldseek_view_${process.pid}_${Date.now()}`;
  const queryDb = join(assetDir, `${stem}_query`);
  const referenceDb = join(assetDir, `${stem}_reference`);
  const prefilterDb = join(assetDir, `${stem}_prefilter`);
  const alignmentDb = join(assetDir, `${stem}_alignment`);
  const easyTmp = join(assetDir, `${stem}_easy_tmp`);
  const valuesPath = join(assetDir, `${stem}_values.tsv`);
  const temporaryPrefixes = [queryDb, referenceDb, prefilterDb, alignmentDb, easyTmp, valuesPath];
  try {
    await execFileAsync(binary, ["createdb", queryPath, queryDb, "-v", "0"], { timeout: 120_000 });
    await execFileAsync(binary, ["createdb", referencePath, referenceDb, "-v", "0"], { timeout: 120_000 });
    await execFileAsync(binary, ["prefilter", queryDb, referenceDb, prefilterDb, "-v", "0"], { timeout: 120_000 });
    await execFileAsync(binary, ["tmalign", queryDb, referenceDb, prefilterDb, alignmentDb, "-a", "1", "-v", "0"], { timeout: 120_000 });
    await execFileAsync(binary, ["convertalis", queryDb, referenceDb, alignmentDb, valuesPath, "--format-output", "query,target,alntmscore,rmsd,t,u", "-v", "0"], { timeout: 120_000 });
    let values = (await readFile(valuesPath, "utf8")).trim().split(/\r?\n/)[0]?.split("\t") ?? [];
    // A one-query/one-reference temporary database can produce an empty
    // `tmalign` result even though Foldseek can align the same structures via
    // its public easy-search path.  Do not fall back to the old offset-based
    // Kabsch fit in that situation: its coordinates can have a large RMSD and
    // make the report look superposed when it is not.  easy-search returns the
    // same t/u transform fields used by the locked Foldseek alignment plane.
    if (values.length < 6) {
      await execFileAsync(binary, [
        "easy-search", queryPath, referencePath, valuesPath, easyTmp,
        "-a", "1", "--alignment-type", "1",
        "--format-output", "query,target,alntmscore,rmsd,t,u",
        "-e", "1000000", "-s", "9.5", "-v", "0",
      ], { timeout: 120_000 });
      values = (await readFile(valuesPath, "utf8")).trim().split(/\r?\n/)[0]?.split("\t") ?? [];
    }
    if (values.length < 6) return null;
    const rmsd = finiteNumber(values[3]);
    const translation = values[4];
    const rotation = values[5];
    if (!translation || !rotation) return null;
    const script = join(projectRoot, "src", "reporting", "python", "apply_pdb_transform.py");
    await execFileAsync("python3", [script, referencePath, outputPath, translation, rotation], { timeout: 120_000 });
    return { value: await readFile(outputPath, "utf8"), rmsd };
  } catch {
    return null;
  } finally {
    for (const prefix of temporaryPrefixes) {
      for (const suffix of ["", ".dbtype", ".index", ".lookup", ".source", ".0", ".1", ".2", ".3", ".4", ".5", ".6", ".7", ".8", ".9", ".10", ".11", ".12", ".13", ".14", ".15"]) await rm(`${prefix}${suffix}`, { force: true }).catch(() => undefined);
    }
    for (const name of await readdir(assetDir)) {
      if (name.startsWith(stem)) await rm(join(assetDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function safeAssetSlug(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return slug.slice(0, 100) || "reference";
}

/**
 * Materialize one structure hit from the bound Foldseek resource plane.
 *
 * Both the PDB100 and AFDB/Swiss-Prot Foldseek databases carry coordinates,
 * so the same extraction path is used for either database.  The previous
 * renderer wrote every hit to `reference.pdb`; that made a report capable of
 * displaying only whichever hit happened to be extracted last.  Each call
 * now receives a stable asset key and writes an independent coordinate file.
 */
async function extractReferencePdb(
  runtime: JsonObject,
  hit: JsonObject,
  outputDir: string,
  queryStructurePath: string | null,
  projectRoot: string,
  assetKey: string,
): Promise<{ path: string; value: string; superposed: boolean } | null> {
  const databaseKind = String(hit.reference_database ?? "").toLowerCase();
  const database = databaseKind === "pdb"
    ? boundDatabase(runtime.foldseek_pdb_database)
    : databaseKind === "swissprot"
    ? boundDatabase(runtime.foldseek_swissprot_database)
    : "";
  const accession = String(hit.accession ?? "").toLowerCase();
  const target = String(hit.target ?? "");
  if (!database || !target || !findFoldseekBinary()) return null;
  let lookup = "";
  for (const lookupPath of [`${database}.lookup.tsv`, `${database}.lookup`]) {
    try { lookup = await readFile(lookupPath, "utf8"); break; } catch { /* try the other Foldseek lookup suffix */ }
  }
  if (!lookup) return null;
  const targetLower = target.toLowerCase();
  const chainMatch = target.match(/(?:_|-)(?:\d+)?([A-Za-z])$/);
  const chain = (chainMatch?.[1] ?? "A").toLowerCase();
  const assemblyMatch = target.match(/-assembly(\d+)/i);
  const assemblyIndex = assemblyMatch ? Math.max(0, Number(assemblyMatch[1]) - 1) : 0;
  // PDB100 lookup names use both `entry_A` and `entry_0A` forms depending on
  // whether the Foldseek target came from a plain chain or an assembly.
  const expectedPdbKeys = new Set([
    `${accession}_${chain}`,
    `${accession}_${assemblyIndex}${chain}`,
    `${accession}_${assemblyIndex}_${chain}`,
  ]);
  const candidates = lookup.split(/\r?\n/).filter((line) => {
    const fields = line.split("\t");
    if (fields.length < 2) return false;
    const lookupName = fields[1].toLowerCase();
    if (databaseKind === "swissprot") return lookupName === targetLower;
    return expectedPdbKeys.has(lookupName) || lookupName === targetLower;
  });
  const key = candidates[0]?.split("\t")[0];
  if (!key) return null;
  const assetDir = join(outputDir, "structure_assets");
  await mkdir(assetDir, { recursive: true });
  const slug = safeAssetSlug(assetKey);
  const subset = join(assetDir, `reference_subset_${slug}`);
  const keysFile = join(assetDir, `reference_keys_${slug}.txt`);
  const convertedDir = join(assetDir, `reference_pdb_${slug}`);
  const rawPath = join(assetDir, `reference_${slug}_raw.pdb`);
  const finalPath = join(assetDir, `reference_${slug}.pdb`);
  await writeFile(keysFile, `${key}\n`, "utf8");
  try {
    const binary = findFoldseekBinary()!;
    await execFileAsync(binary, ["createsubdb", keysFile, database, subset, "-v", "0"], { timeout: 120_000 });
    // Mode 0 writes a single multi-model PDB file.  Mode 1 looks up local
    // database ids in the temporary subset's lookup table; those ids are not
    // guaranteed to be preserved by createsubdb for large AFDB databases and
    // can therefore fail even when the coordinate record is present.  The
    // one-record subset is exactly what this report needs, so use the robust
    // single-file form and retain the title embedded by Foldseek.
    await execFileAsync(binary, ["convert2pdb", subset, convertedDir, "--pdb-output-mode", "0", "-v", "0"], { timeout: 120_000 });
    let convertedPath = convertedDir;
    let convertedValue: string;
    try {
      convertedValue = await readFile(convertedPath, "utf8");
    } catch {
      const convertedNames: string[] = await readdir(convertedDir, { encoding: "utf8" }).catch(() => [] as string[]);
      const preferredNames = [
        `${target}.pdb`,
        `${target.replace(/-assembly\d+/, "-assembly1")}.pdb`,
        `${accession}-assembly1_${chain}.pdb`,
      ];
      const chosenName = preferredNames.find((name) => convertedNames.includes(name))
        ?? convertedNames.find((name) => name.toLowerCase().endsWith(".pdb"));
      if (!chosenName) return null;
      convertedPath = join(convertedDir, chosenName);
      convertedValue = await readFile(convertedPath, "utf8");
    }
    const fallback = { path: convertedPath, value: convertedValue };
    await writeFile(rawPath, fallback.value, "utf8");
    let renderedValue = fallback.value;
    let superposed = false;
    const superposeScript = join(projectRoot, "src", "reporting", "python", "superpose_pdb.py");
    if (queryStructurePath) {
      try {
        const foldseekResult = await foldseekSuperpose(findFoldseekBinary()!, queryStructurePath, rawPath, finalPath, assetDir, projectRoot);
        if (foldseekResult) {
          renderedValue = foldseekResult.value;
          superposed = true;
        } else {
          await execFileAsync("python3", [superposeScript, queryStructurePath, rawPath, finalPath], { timeout: 120_000 });
          renderedValue = await readFile(finalPath, "utf8");
          superposed = true;
        }
      } catch {
        await writeFile(finalPath, fallback.value, "utf8");
      }
    } else {
      await writeFile(finalPath, fallback.value, "utf8");
    }
    return { path: finalPath, value: renderedValue, superposed };
  } catch {
    return null;
  } finally {
    for (const name of await readdir(assetDir).catch(() => [] as string[])) {
      if (name.startsWith(`reference_subset_${slug}`) || name === `reference_keys_${slug}.txt`) {
        await rm(join(assetDir, name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await rm(subset, { recursive: true, force: true }).catch(() => undefined);
    await rm(convertedDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(keysFile, { force: true }).catch(() => undefined);
  }
}

export async function prepareReportAssets(evidenceBundlePath: string, jevOutputDir: string, outputDir: string, dossier: JsonObject, projectRoot: string, extractDisplayReferences = true): Promise<ReportAssets> {
  const id = String(dossier.protein?.protein_id ?? "");
  const targetId = /^[a-zA-Z0-9_.-]+$/.test(id) && id !== "." && id !== ".."
    ? id : basename(resolve(jevOutputDir));
  const paths = findStructureInputPaths(evidenceBundlePath, jevOutputDir, targetId);
  const [sequenceFile, candidateStructureFile] = await Promise.all([
    readFirstExisting(paths.sequence),
    dossier.protein?.structure_available === false ? null : readFirstExisting(paths.structure),
  ]);
  const sequence = sequenceFile ? readSequenceFasta(sequenceFile.value) : null;
  if (sequence && dossier.protein?.sequence_sha256 && createHash("sha256").update(sequence).digest("hex") !== dossier.protein.sequence_sha256)
    throw new Error("FASTA sequence does not match the evidence bundle");
  let structureFile = candidateStructureFile;
  const expectedStructureHash = dossier.protein?.structure_input_sha256;
  if (structureFile && expectedStructureHash) {
    const normalizedHash = createHash("sha256").update(structureFile.value.trimEnd() + "\n").digest("hex");
    let boundRawHashMatches = false;
    try {
      const binding = await readJson(resolve(dirname(evidenceBundlePath), "..", "evidence_manifest.json"));
      boundRawHashMatches = binding.bundle_sha256 === await sha256File(evidenceBundlePath)
        && binding.target?.structure_sha256 === await sha256File(structureFile.path);
    } catch { /* Bundle-normalized hash remains authoritative when no manifest exists. */ }
    if (normalizedHash !== expectedStructureHash && !boundRawHashMatches) structureFile = null;
  }
  const referenceHit = chooseReferenceHit(dossier);
  const binding = isObject(dossier.resourceBinding) ? dossier.resourceBinding : {};
  const runtime = isObject(binding.runtime) ? binding.runtime : binding;
  const direct = isObject(dossier.direct) ? dossier.direct : {};
  const allStructureHits = objects(direct.structure_hits).filter((item) => item.query_like !== true);
  const prioritizedStructureHits = referenceHit
    ? [referenceHit, ...allStructureHits.filter((item) => item !== referenceHit)]
    : allStructureHits;
  const structureHits = extractDisplayReferences ? prioritizedStructureHits.slice(0, 8) : [];
  const structureReferences: ReportAssets["structureReferences"] = {};
  const sequenceReferences: ReportAssets["sequenceReferences"] = {};
  const sequenceHits = objects(direct.sequence_hits).filter((item) => item.query_like !== true).slice(0, 8);
  for (const hit of sequenceHits) {
    const evidenceId = String(hit.evidence_id ?? `SEQ-${Object.keys(sequenceReferences).length + 1}`);
    sequenceReferences[evidenceId] = await extractBlastSubjectSequence(runtime, hit);
  }
  const extractionCache = new Map<string, { path: string; value: string; superposed: boolean } | null>();
  for (const hit of structureHits) {
    const evidenceId = String(hit.evidence_id ?? `STR-${Object.keys(structureReferences).length + 1}`);
    const database = String(hit.reference_database ?? "").toLowerCase();
    const target = String(hit.target ?? hit.accession ?? evidenceId);
    const cacheKey = `${database}:${target}`;
    if (!extractionCache.has(cacheKey)) {
      const stableKey = `${database}_${target}`;
      extractionCache.set(cacheKey, await extractReferencePdb(runtime, hit, outputDir, structureFile?.path ?? null, projectRoot, stableKey));
    }
    const extracted = extractionCache.get(cacheKey) ?? null;
    structureReferences[evidenceId] = {
      evidenceId,
      label: `${String(hit.accession ?? "structure reference").toUpperCase()} · ${target}`,
      target,
      database,
      path: extracted?.path ?? null,
      value: extracted?.value ?? null,
      superposed: extracted?.superposed ?? false,
    };
  }
  const referenceFile = referenceHit
    ? structureReferences[String(referenceHit.evidence_id ?? "")] ?? null
    : null;
  return {
    targetId,
    sequence,
    queryPdb: structureFile?.value ?? null,
    referencePdb: referenceFile?.value ?? null,
    referenceLabel: referenceFile?.label ?? (referenceHit ? `${String(referenceHit.accession ?? "PDB reference").toUpperCase()} · ${String(referenceHit.target ?? "")}` : null),
    referenceHit,
    queryStructurePath: structureFile?.path ?? null,
    referenceStructurePath: referenceFile?.path ?? null,
    referenceSuperposed: referenceFile?.superposed ?? false,
    sequenceReferences,
    structureReferences,
  };
}

function aspectInterpretationCss(): string {
  return `.aspect-interpretation-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:18px 0 0}.aspect-interpretation-card{min-width:0;padding:16px 17px;border:1px solid #dce7e8;border-top:4px solid #78aeb3;border-radius:13px;background:#fbfdfd}.aspect-interpretation-card.aspect-molecular_function{border-top-color:#8766b2}.aspect-interpretation-card.aspect-biological_process{border-top-color:#398b72}.aspect-interpretation-card.aspect-cellular_component{border-top-color:#4c78b2}.aspect-interpretation-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.aspect-interpretation-kicker{display:block;color:#71858b;font:850 10px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em}.aspect-interpretation-head h3{margin:4px 0 0;color:#173f50;font:650 17px/1.15 ui-serif,Georgia,serif}.aspect-interpretation-role{padding:4px 7px;border:1px solid #d7e5e6;border-radius:999px;color:#5e7a81;background:#f5fafa;font-size:9px;white-space:nowrap}.aspect-interpretation-statement{margin:12px 0 10px;color:#345764;font-size:11px;line-height:1.5}.aspect-go-chip-row{display:flex;flex-wrap:wrap;gap:6px}.aspect-go-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:5px 7px;border:1px solid #d7e5e6;border-radius:8px;background:#fff;color:#315c68;font-size:10px}.aspect-go-chip code{color:#6f858b;font-size:9px}.aspect-interpretation-claims{margin:11px 0 0;padding-left:16px;color:#5e747b;font-size:10px;line-height:1.45}.aspect-interpretation-claims li+li{margin-top:4px}.cross-aspect-summary{margin-top:14px;padding:13px 15px;border-left:4px solid #2e838c;border-radius:0 10px 10px 0;background:#f1f8f8}.cross-aspect-summary p{margin:5px 0 0;color:#345764;font-size:12px;line-height:1.5}@media(max-width:940px){.aspect-interpretation-grid{grid-template-columns:1fr}}`;
}

function reportCss(): string {
  return `${INTEGRATED_REPORT_CSS}.protein-id{font:700 20px/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--navy);overflow-wrap:anywhere;margin:4px 0 10px}.alignment-svg{display:block;width:100%;height:auto;border:0}.structure-alignment-stage>.alignment-svg{width:100%;height:100%;object-fit:contain}.structure-download{display:inline-flex;align-items:center;justify-content:center}.hit-selector-card .database-link{margin-left:0}.metrics-only-notice{display:flex;align-items:flex-start;gap:12px;padding:14px 16px;margin:0 0 14px;border:1px solid #e1e8e9;border-radius:12px;background:linear-gradient(135deg,#fbfdfd,#f5f8f8);color:#52656d}.metrics-only-notice strong{display:block;color:#1a4656;font-size:12px;letter-spacing:.03em}.metrics-only-notice p{margin:4px 0 0;font-size:12px;line-height:1.5}.metrics-only-icon{display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:#dcebed;color:#287989;font-size:20px;line-height:1}.other-analysis-groups{display:grid;gap:18px}.other-analysis-group{border-top:1px solid #e0e9ea;padding-top:16px}.other-analysis-group:first-child{border-top:0;padding-top:0}.other-analysis-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:10px}.other-analysis-head h3{margin:0;color:#173f50;font-size:15px}.other-analysis-head span{color:#71848b;font-size:11px}.other-analysis-caption{margin:6px 0 0;color:#71848b;font-size:11px;line-height:1.45}.embedding-chart{display:grid;gap:8px}.embedding-row{display:grid;grid-template-columns:minmax(100px,180px) minmax(120px,1fr) 54px;align-items:center;gap:10px}.embedding-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#294e5d;font:700 11px/1.2 ui-sans-serif,system-ui,sans-serif}.embedding-track{height:8px;border-radius:99px;background:#e7eff0;overflow:hidden}.embedding-fill{display:block;height:100%;width:calc(var(--embedding-score,0) * 100%);border-radius:inherit;background:linear-gradient(90deg,#227d8c,#69b3b0);transform-origin:left center;animation:embedding-grow .8s ease both}.embedding-score{font:800 11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#1d6472;text-align:right}.embedding-meta{grid-column:2 / 4;color:#7b8d92;font-size:10px;margin-top:-4px}.search-funnel{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));align-items:stretch;gap:8px}.search-stage{position:relative;padding:12px 10px;border:1px solid #dce7e8;border-radius:10px;background:#fbfdfd;min-height:68px}.search-stage:not(:last-child)::after{content:'›';position:absolute;right:-8px;top:23px;color:#9bb1b5;font-size:20px;z-index:1}.search-stage-label{display:block;color:#71848b;font-size:10px;line-height:1.2}.search-stage-count{display:block;color:#174b5b;font:800 20px/1.05 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin-top:7px}.compact-evidence-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:0;padding:0;list-style:none}.compact-evidence-item{padding:12px 14px;border-left:3px solid #75aeb0;border-radius:0 9px 9px 0;background:#f7faf9}.compact-evidence-item span{display:block;color:#72868d;font-size:10px;letter-spacing:.06em;text-transform:uppercase}.compact-evidence-item strong{display:block;color:#244c5b;font-size:12px;line-height:1.45;margin-top:4px}.compact-evidence-item .citation-row{margin-top:7px}.ontology-chip-row{display:flex;flex-wrap:wrap;gap:7px}.ontology-chip{display:inline-flex;align-items:center;gap:7px;padding:7px 9px;border:1px solid #d7e4e6;border-radius:999px;background:#f8fbfb;color:#285466;font-size:11px}.ontology-chip code{color:#6d858d;font-size:10px}.prediction-signal-row{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 2px}.prediction-subtitle{margin:12px 0 0;color:#688088;font-size:12px;line-height:1.5}.prediction-clue-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;margin-top:14px}.prediction-clue{padding:11px 12px;border:1px solid #dce7e8;border-radius:10px;background:#fbfdfd}.prediction-clue-label{display:block;color:#71858b;font-size:10px;letter-spacing:.06em;text-transform:uppercase}.prediction-clue p{margin:5px 0 0;color:#294d5a;font-size:11px;line-height:1.45}.prediction-meter{height:5px;border-radius:99px;background:#e7eff0;overflow:hidden;margin-top:12px}.prediction-meter i{display:block;height:100%;width:var(--confidence-fill,50%);background:linear-gradient(90deg,#d8a258,#2d8b87);border-radius:inherit}.more-evidence{margin-top:12px}.more-evidence summary{cursor:pointer;color:#397483;font-size:11px;font-weight:700}.compact-summary-grid{display:grid;gap:10px}.compact-summary-grid p{margin:0;color:#45626c;font-size:12px;line-height:1.5}@keyframes embedding-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}@media(max-width:940px){.search-funnel{grid-template-columns:repeat(2,minmax(0,1fr))}.search-stage:not(:last-child)::after{display:none}.prediction-clue-grid,.compact-evidence-list{grid-template-columns:1fr}.embedding-row{grid-template-columns:minmax(90px,130px) minmax(100px,1fr) 48px}}${reportRefinementCss()}${goAspectCss()}${goTermFoldCss()}${aspectInterpretationCss()}`;
}

function goAspectCss(): string {
  return `.go-predictions-card{overflow:visible}.go-aspect-workspace{margin-top:20px}.go-aspect-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-bottom:18px}.go-aspect-tab{--go-accent:#2e838c;--go-tint:#eef8f8;appearance:none;position:relative;display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:14px;min-width:0;min-height:118px;padding:20px 21px;border:1px solid #d7e3e5;border-top:4px solid var(--go-accent);border-radius:16px;background:#fff;color:#214b5a;text-align:left;cursor:pointer;transition:transform .18s ease,border-color .18s ease,box-shadow .18s ease,background .18s ease}.go-aspect-tab:hover{transform:translateY(-2px);border-color:var(--go-accent);box-shadow:0 10px 24px rgba(20,61,77,.09)}.go-aspect-tab[aria-selected="true"]{background:var(--go-tint);border-color:var(--go-accent);box-shadow:0 0 0 2px rgba(33,80,91,.06),0 12px 28px rgba(20,61,77,.11);transform:translateY(-1px)}.go-aspect-tab:focus-visible{outline:3px solid #79b5bb;outline-offset:3px}.go-aspect-tab.aspect-molecular_function{--go-accent:#8766b2;--go-tint:#f7f3fb}.go-aspect-tab.aspect-biological_process{--go-accent:#398b72;--go-tint:#f1f8f5}.go-aspect-tab.aspect-cellular_component{--go-accent:#4c78b2;--go-tint:#f2f6fb}.go-aspect-tab-mark{display:grid;place-items:center;width:48px;height:48px;border-radius:13px;background:var(--go-accent);color:#fff;font:850 14px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.04em}.go-aspect-tab-copy{display:grid;gap:5px;min-width:0}.go-aspect-tab-copy strong{font:650 20px/1.15 ui-serif,Georgia,serif;color:#173f50;overflow-wrap:anywhere}.go-aspect-tab-copy span{color:#61777f;font-size:13px;line-height:1.35}.go-aspect-tab-action{display:grid;gap:4px;justify-items:end;color:var(--go-accent);font-size:12px;font-weight:800;white-space:nowrap}.go-aspect-tab-action b{font-size:20px;line-height:1}.go-aspect-panel{border:1px solid #d7e3e5;border-radius:17px;overflow:hidden;background:#fff;box-shadow:0 10px 26px rgba(20,61,77,.08)}.go-aspect-panel[hidden]{display:none}.go-aspect-panel-head{display:flex;align-items:flex-end;justify-content:space-between;gap:22px;padding:24px 26px;border-bottom:1px solid #e0e9ea;background:#fbfdfd}.go-aspect-panel-head h3{margin:4px 0 5px;color:#173f50;font:650 clamp(25px,2.4vw,32px)/1.15 ui-serif,Georgia,serif}.go-aspect-panel-head p{margin:0;color:#657b82;font-size:14px;line-height:1.45}.go-aspect-kicker{color:#70858b;font-size:11px;font-weight:850;letter-spacing:.11em;text-transform:uppercase}.go-aspect-stat{display:grid;justify-items:end;gap:2px;flex:0 0 auto}.go-aspect-stat strong{color:#173f50;font:750 30px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.go-aspect-stat span{color:#75888e;font-size:12px}.go-aspect-panel-body{padding:0 16px 16px;overflow-x:auto}.go-aspect-panel-body .table-wrap{border:0;border-radius:0}.go-aspect-panel-body table{min-width:760px;font-size:13px}.go-aspect-panel-body th{padding:13px 14px;font-size:12px}.go-aspect-panel-body td{padding:14px;font-size:13px}.go-aspect-panel-body td:first-child code{font-size:12px}.go-aspect-panel-body td:first-child strong{font-size:14px;line-height:1.35}.go-aspect-panel-body .role-chip{font-size:12px;padding:4px 9px}.go-aspect-panel-body .score-note{font-size:13px}@media(max-width:940px){.go-aspect-tabs{grid-template-columns:1fr;gap:10px}.go-aspect-tab{min-height:92px;padding:16px 17px}.go-aspect-tab-copy strong{font-size:18px}.go-aspect-panel-head{padding:20px 19px}.go-aspect-panel-body{padding:0 10px 12px}.go-aspect-panel-body table{min-width:720px}}`;
}

function goTermFoldCss(): string {
  return `.go-term-fold{position:relative;margin-top:2px}.go-term-fold-scroll{position:relative;max-height:0;overflow-x:auto;overflow-y:hidden;transition:max-height .42s cubic-bezier(.22,.61,.36,1)}.go-term-fold-scroll .table-wrap{border:1px solid #e1e9ea;border-radius:12px;overflow:visible}.go-term-fold-scroll table{min-width:760px}.go-term-fold-fade{position:absolute;left:0;right:0;bottom:0;height:76px;pointer-events:none;background:linear-gradient(to bottom,rgba(255,255,255,0),#fff 82%);opacity:1;transition:opacity .24s ease}.go-term-fold[data-expanded="true"] .go-term-fold-fade{opacity:0}.go-term-fold-toggle{display:flex;align-items:center;justify-content:space-between;width:100%;margin-top:8px;padding:11px 4px 3px;border:0;border-top:1px solid #dfe9ea;background:transparent;color:#246875;font:800 13px/1.3 ui-sans-serif,system-ui,sans-serif;text-align:left;cursor:pointer}.go-term-fold-toggle:hover{color:#174f5d}.go-term-fold-toggle:focus-visible{outline:3px solid #79b5bb;outline-offset:3px}.go-term-fold-toggle b{display:grid;place-items:center;width:25px;height:25px;border:1px solid #a8c8cb;border-radius:50%;font-size:18px;line-height:1;font-weight:500;transition:transform .24s ease}.go-term-fold[data-expanded="true"] .go-term-fold-toggle b{transform:rotate(180deg)}@media print{.go-aspect-tabs{display:none}.go-aspect-panel[hidden]{display:block;margin-top:18px}.go-term-fold-scroll{max-height:none!important;overflow:visible}.go-term-fold-fade,.go-term-fold-toggle{display:none}}`;
}

function reportRefinementCss(): string {
  return `.report-header .section-label{letter-spacing:.09em;text-transform:uppercase}.report-flow{gap:24px}.card{transition:border-color .18s ease,box-shadow .18s ease,transform .18s ease}.card:hover{border-color:#b8d0d3;box-shadow:0 16px 40px rgba(16,63,87,.11)}.prediction-overview{border-top-width:5px}.prediction-summary-head{padding-bottom:4px}.prediction-summary h2{letter-spacing:-.012em}.prediction-signal-row{margin-top:15px}.confidence-source{font-size:10px;color:var(--muted)}.structure-match-summary{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:5px 16px;align-items:end;border:1px solid #dce8e9;border-left:4px solid var(--teal);border-radius:12px;background:linear-gradient(135deg,#f7fbfb,#fff);padding:12px 14px;margin-bottom:14px}.structure-match-summary>div{min-width:0}.structure-match-summary strong{display:block;color:var(--navy);font-size:14px;line-height:1.35;margin-top:3px;overflow-wrap:anywhere}.structure-match-meta{color:var(--muted);font-size:10px;text-align:right;overflow-wrap:anywhere}.structure-match-summary p{grid-column:1/-1;margin:3px 0 0;color:#60757d;font-size:11px;line-height:1.45}.hit-selector-card{transition:background .18s ease,box-shadow .18s ease,transform .18s ease}.hit-selector-card:hover:not(.selected){background:#f1f8f8;transform:translateX(2px)}.hit-selector-card.selected{box-shadow:inset 5px 0 0 var(--teal),0 3px 12px rgba(16,63,87,.05)}.hit-select-button:active{transform:translateX(2px)}.evidence-explorer{align-items:stretch}.evidence-panel-stack{display:grid;align-items:stretch;min-width:0;width:100%}.evidence-panel-stack>.evidence-visual{grid-area:1 / 1;width:100%;height:auto!important;min-width:0;min-height:460px;box-sizing:border-box}.evidence-panel-stack>[hidden]{display:none!important}.structure-alignment-shell{box-shadow:0 8px 22px rgba(16,63,87,.06)}.structure-alignment-stage{background:radial-gradient(circle at 50% 42%,#fff,#f4f9f9)}.structure-domain-context{display:block;width:100%;box-sizing:border-box;padding:24px 26px;margin:0}.structure-context-list{width:100%;box-shadow:0 4px 14px rgba(16,63,87,.04)}.plm-evidence{overflow:visible}.other-analysis-groups{width:100%}.other-analysis-group{transition:background .18s ease}.other-analysis-group:hover{background:#fcfefe}.sequence-alignment-figure{margin-top:16px;padding:14px;border:1px solid #d7e4e6;border-radius:12px;background:#fbfdfd;overflow-x:auto}.sequence-alignment-caption{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;color:#71858b;font-size:10px;margin-bottom:9px}.sequence-alignment-caption strong{color:var(--navy);font-size:12px}.sequence-alignment-figure .alignment-block{margin-top:10px;min-width:700px}.sequence-alignment-figure .alignment-block:first-of-type{margin-top:0}.clue-source-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:8px}.clue-source-chip{padding:4px 8px;border-radius:999px;background:#eaf5f5;color:#2b6e78;font-size:9px;font-weight:800;letter-spacing:.02em}.clue-source-count{color:#7b8d92;font-size:9px}.evidence-source-chip{display:inline-flex;align-items:center;padding:4px 7px;border:1px solid #d7e7e8;border-radius:999px;background:#f1f8f8;color:#3b6f78;font-size:9px;font-weight:750;line-height:1.2}.plm-constellation{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}.plm-query-node{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border:1px dashed #9fc2c5;border-radius:12px;background:#f1f8f8;color:#245566}.plm-query-node strong{font-size:12px}.plm-query-node span{color:#71858b;font-size:10px}.plm-donor-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.plm-donor-card{padding:12px 13px;border:1px solid #dce7e8;border-radius:12px;background:#fff;transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease}.plm-donor-card:hover{transform:translateY(-2px);border-color:#9fc4c6;box-shadow:0 8px 18px rgba(16,63,87,.08)}.plm-donor-head{display:flex;align-items:center;gap:9px}.plm-rank{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#e3f2f3;color:#257586;font:800 10px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.plm-donor-name{min-width:0;flex:1}.plm-donor-name strong,.plm-donor-name small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.plm-donor-name strong{color:#214c5c;font-size:12px}.plm-donor-name small{color:#7b8d92;font-size:9px;margin-top:2px}.plm-score-ring{display:grid;place-items:center;align-content:center;width:48px;height:48px;border-radius:50%;background:conic-gradient(#2a8991 calc(var(--plm-score,0) * 360deg),#e7eff0 0);position:relative;color:#1d6472}.plm-score-ring::after{content:'';position:absolute;inset:4px;border-radius:50%;background:#fff}.plm-score-ring b,.plm-score-ring small{position:relative;z-index:1}.plm-score-ring b{font:800 10px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.plm-score-ring small{font-size:7px;color:#788c92;margin-top:-1px}.plm-model-pills,.plm-aspect-pills{display:flex;flex-wrap:wrap;gap:5px;margin-top:9px}.plm-model-pill,.plm-aspect-pill{padding:4px 7px;border-radius:999px;font-size:9px;font-weight:750}.plm-model-pill{background:#f0effa;color:#68558d}.plm-aspect-pill{background:#edf7f7;color:#2a6570}.plm-donor-foot{margin-top:9px;padding-top:8px;border-top:1px solid #edf2f3;color:#7b8d92;font-size:9px}.go-accordion{display:grid;gap:10px}.go-accordion-item{border:1px solid var(--line);border-radius:14px;overflow:hidden;background:#fff;transition:border-color .18s ease,box-shadow .18s ease}.go-accordion-item.aspect-molecular_function,.go-accordion-item.aspect-biological_process,.go-accordion-item.aspect-cellular_component{background:#fff}.go-accordion-item:hover{border-color:#a9c8cc;box-shadow:0 6px 18px rgba(16,63,87,.07)}.go-accordion-item>summary{display:flex;align-items:center;gap:12px;list-style:none;cursor:pointer;padding:15px 17px;user-select:none;background:linear-gradient(90deg,#fbfdfd,#fff)}.go-accordion-item>summary::-webkit-details-marker{display:none}.go-accordion-item>summary:focus-visible{outline:3px solid #85bec7;outline-offset:-3px}.go-accordion-title{display:flex;align-items:center;gap:9px;color:var(--navy);font-weight:850}.go-accordion-title i{display:block;width:10px;height:10px;border-radius:50%;background:var(--teal);box-shadow:0 0 0 4px #e4f2f3}.aspect-molecular_function .go-accordion-title i{background:var(--mf);box-shadow:0 0 0 4px #f0eafa}.aspect-biological_process .go-accordion-title i{background:var(--bp);box-shadow:0 0 0 4px #e7f4ef}.aspect-cellular_component .go-accordion-title i{background:var(--cc);box-shadow:0 0 0 4px #eaf0fb}.go-accordion-count{margin-left:auto;color:var(--muted);font-size:11px;font-weight:750}.go-accordion-chevron{color:var(--teal);font-size:18px;line-height:1;transition:transform .18s ease}.go-accordion-item[open] .go-accordion-chevron{transform:rotate(180deg)}.go-accordion-body{padding:0 14px 15px;border-top:1px solid var(--line);background:#fff}.go-accordion-body .table-wrap{border:0;border-radius:0}.go-accordion-body table{min-width:780px}@media(max-width:940px){.evidence-panel-stack{display:block}.evidence-panel-stack>.evidence-visual{grid-area:auto}.go-accordion-item>summary{padding:14px}.go-accordion-count{font-size:10px}.structure-domain-context{padding:20px}.plm-donor-grid{grid-template-columns:minmax(0,1fr)}.card:hover{transform:none}.structure-match-summary{grid-template-columns:1fr}.structure-match-meta{text-align:left}}.structure-evidence .hit-selector-column{display:flex;flex-direction:column;min-height:0}.structure-evidence .hit-selector-list{flex:1;min-height:0;max-height:none;overflow-y:auto}.structure-evidence .evidence-panel-stack{min-height:100%;height:100%}.structure-evidence .evidence-panel-stack>.evidence-visual{min-height:100%}.plm-analysis-group{padding:20px 22px 24px}.plm-analysis-group .other-analysis-head{margin-bottom:16px}.plm-query-node{padding:17px 19px;border-style:solid;box-shadow:0 7px 20px rgba(16,63,87,.06)}.plm-query-node strong{font-size:16px;letter-spacing:.01em}.plm-query-node span{font-size:12px}.plm-donor-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.plm-donor-card{padding:17px 18px;border-radius:15px}.plm-donor-head{gap:13px}.plm-rank{width:32px;height:32px;font-size:13px;font-weight:850}.plm-donor-label{display:block;color:#7b8d92;font-size:10px;letter-spacing:.08em;text-transform:uppercase;margin-bottom:3px}.plm-donor-name strong{font-size:16px;line-height:1.3}.plm-donor-name small{font-size:11px;margin-top:3px}.plm-score-ring{width:68px;height:68px}.plm-score-ring::after{inset:5px}.plm-score-ring b{font-size:14px}.plm-score-ring small{font-size:9px}.plm-donor-metrics{display:flex;gap:22px;margin-top:14px;padding-top:11px;border-top:1px solid #edf2f3}.plm-donor-metrics span{display:grid;gap:2px}.plm-donor-metrics strong{color:#1d6472;font-size:17px;line-height:1}.plm-donor-metrics small{color:#71858b;font-size:10px}.plm-model-pills,.plm-aspect-pills{gap:7px;margin-top:12px}.plm-model-pill,.plm-aspect-pill{padding:5px 9px;font-size:10px}.plm-donor-foot{display:none}.plm-analysis-group .other-analysis-caption{font-size:12px;margin-top:14px}.structure-evidence .evidence-explorer{grid-template-columns:minmax(340px,37%) minmax(0,63%)}@media(max-width:940px){.structure-evidence .evidence-panel-stack{height:auto;min-height:0}.structure-evidence .evidence-panel-stack>.evidence-visual{min-height:460px}.plm-donor-grid{grid-template-columns:minmax(0,1fr)}}@media(max-width:560px){.plm-query-node{flex-direction:column;align-items:flex-start;gap:6px}.plm-donor-name strong{white-space:normal;overflow-wrap:anywhere}}.plm-more-donors{margin-top:14px;border-top:1px solid #edf2f3;padding-top:11px}.plm-more-donors summary{cursor:pointer;color:#2b6e78;font-size:12px;font-weight:800;list-style:none}.plm-more-donors summary::-webkit-details-marker{display:none}.plm-more-donors summary::before{content:'+';display:inline-grid;place-items:center;width:19px;height:19px;margin-right:7px;border:1px solid #b5d0d2;border-radius:50%;font-size:15px;line-height:1}.plm-more-donors[open] summary::before{content:'−'}.plm-more-donors[open] summary{margin-bottom:13px}.ontology-analysis-group{padding:20px 22px 24px}.ontology-context-hero{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:14px 16px;border:1px solid #dce8e9;border-radius:14px;background:linear-gradient(115deg,#edf8f8,#fbfdfd 68%,#f2effb);box-shadow:0 7px 18px rgba(16,63,87,.05)}.ontology-context-hero strong{color:#1b4e5b;font-size:16px;letter-spacing:.01em}.ontology-context-hero span{color:#70858b;font-size:11px}.ontology-term-board{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px;margin-top:13px}.ontology-term-card{display:grid;grid-template-columns:34px minmax(0,1fr) auto;align-items:center;gap:11px;padding:12px 13px;border:1px solid #dce7e8;border-radius:13px;background:linear-gradient(135deg,#fff,#f8fbfb);transition:border-color .18s ease,box-shadow .18s ease,transform .18s ease}.ontology-term-card:hover{border-color:#9fc4c6;box-shadow:0 7px 18px rgba(16,63,87,.07);transform:translateY(-1px)}.ontology-term-rank{display:grid;place-items:center;width:30px;height:30px;border-radius:10px;background:#e5f3f3;color:#287782;font:850 11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.ontology-term-main{min-width:0}.ontology-term-main strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#214d5c;font-size:13px;line-height:1.3}.ontology-term-main small{display:block;margin-top:4px;color:#789096;font-size:10px;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ontology-term-score{padding:5px 7px;border-radius:999px;background:#edf7f7;color:#2a6c77;font:800 11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.header-actions{margin-top:15px}.model-output-download{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid #b7d1d3;border-radius:999px;background:#f0f8f8;color:#226674;font-size:11px;font-weight:800;text-decoration:none;transition:background .18s ease,border-color .18s ease,transform .18s ease}.model-output-download::before{content:'↓';font-size:15px;line-height:1}.model-output-download:hover{background:#e2f2f2;border-color:#80afb3;transform:translateY(-1px)}@media(max-width:940px){.ontology-term-board{grid-template-columns:1fr}.ontology-context-hero{display:grid;gap:5px}.model-output-download{font-size:10px}}.structure-evidence .evidence-explorer{position:relative;min-height:430px}.structure-evidence .hit-selector-column{height:100%;max-height:100%;overflow:hidden}.structure-evidence .hit-selector-list{height:0;flex:1 1 auto;max-height:none!important;overflow-y:scroll;overscroll-behavior:contain;scrollbar-gutter:stable both-edges;scrollbar-width:thin;scrollbar-color:#9bbec1 #edf4f4}.structure-evidence .hit-selector-list::-webkit-scrollbar{width:9px}.structure-evidence .hit-selector-list::-webkit-scrollbar-track{background:#edf4f4;border-left:1px solid #dce8e9}.structure-evidence .hit-selector-list::-webkit-scrollbar-thumb{background:#9bbec1;border:2px solid #edf4f4;border-radius:999px}.structure-evidence .hit-selector-list::-webkit-scrollbar-thumb:hover{background:#6e9da2}.ontology-analysis-group{overflow:visible}.ontology-aspect-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:13px}.ontology-aspect-card{display:grid;grid-template-columns:38px minmax(0,1fr) auto;align-items:center;gap:10px;min-width:0;padding:12px 13px;border:1px solid #dce7e8;border-top:3px solid #78aeb3;border-radius:13px;background:#fff;box-shadow:0 5px 14px rgba(16,63,87,.05)}.ontology-aspect-card strong,.ontology-aspect-card small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ontology-aspect-card strong{color:#214d5c;font-size:12px}.ontology-aspect-card small{margin-top:3px;color:#789096;font-size:10px}.ontology-aspect-card>b{color:#2a6c77;font:850 12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.ontology-aspect-mark{display:grid;place-items:center;width:34px;height:29px;border-radius:9px;background:#edf7f7;color:#2a6c77;font:850 11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.ontology-aspect-molecular_function{border-top-color:#8b6bb8}.ontology-aspect-molecular_function .ontology-aspect-mark{background:#f2edfa;color:#76529f}.ontology-aspect-biological_process{border-top-color:#4f9d83}.ontology-aspect-biological_process .ontology-aspect-mark{background:#eaf7f1;color:#287f6a}.ontology-aspect-cellular_component{border-top-color:#668fc4}.ontology-aspect-cellular_component .ontology-aspect-mark{background:#edf2fb;color:#376fb1}.model-output-download{border:1px solid #d9b875;background:linear-gradient(135deg,#f7d48f,#e9ab58);color:#4d3416;border-radius:10px;padding:10px 15px;box-shadow:0 5px 14px rgba(105,67,20,.22);letter-spacing:.01em}.model-output-download::before{content:'⇩';display:grid;place-items:center;width:20px;height:20px;border-radius:6px;background:rgba(255,255,255,.42);font-size:15px;font-weight:900}.model-output-download:hover{background:linear-gradient(135deg,#ffe0a7,#efb86c);border-color:#c6964d;color:#3e2911;box-shadow:0 8px 18px rgba(105,67,20,.28);transform:translateY(-1px)}@media(max-width:940px){.ontology-aspect-strip{grid-template-columns:1fr}.structure-evidence .hit-selector-column{height:auto;max-height:none}.structure-evidence .hit-selector-list{height:auto;max-height:390px!important;overflow-y:auto}.model-output-download{padding:9px 12px}}.model-output-download{border:1px solid #9e968b;background:linear-gradient(135deg,#e8e3da,#d4cec3);color:#433f39;box-shadow:0 4px 12px rgba(61,54,45,.16)}.model-output-download::before{background:rgba(255,255,255,.48);color:#5b534a}.model-output-download:hover{background:linear-gradient(135deg,#f0ece5,#ddd7ce);border-color:#80776c;color:#312d28;box-shadow:0 7px 16px rgba(61,54,45,.22)}.plm-donor-record{display:inline-flex;align-items:center;justify-content:center;margin-top:14px;padding-top:10px;border-top:1px solid #edf2f3;color:#58747a;font-size:11px;font-weight:800;text-decoration:none}.plm-donor-record:hover{color:#1d6472;text-decoration:underline}.go-aspect-panels{grid-template-columns:1fr;align-items:stretch;gap:14px}.go-aspect-panels .go-accordion-item{border-top:4px solid var(--teal);border-radius:15px;box-shadow:0 6px 18px rgba(16,63,87,.06)}.go-aspect-panels .go-accordion-item.aspect-molecular_function{border-top-color:var(--mf)}.go-aspect-panels .go-accordion-item.aspect-biological_process{border-top-color:var(--bp)}.go-aspect-panels .go-accordion-item.aspect-cellular_component{border-top-color:var(--cc)}.go-aspect-panels .go-accordion-item>summary{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;gap:9px;padding:15px 14px}.go-accordion-badge{display:grid;place-items:center;width:34px;height:28px;border-radius:9px;background:#e8f5f6;color:var(--teal);font:850 11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.aspect-molecular_function .go-accordion-badge{background:#f1eafa;color:var(--mf)}.aspect-biological_process .go-accordion-badge{background:#e8f5ef;color:var(--bp)}.aspect-cellular_component .go-accordion-badge{background:#eaf0fb;color:var(--cc)}.go-aspect-panels .go-accordion-title{min-width:0}.go-aspect-panels .go-accordion-title span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.go-aspect-panels .go-accordion-count{font-size:10px;white-space:nowrap}.go-aspect-panels .go-accordion-lead{min-height:47px;padding:0 14px 13px;color:#6d8188;font-size:11px;line-height:1.4}.go-aspect-panels .go-accordion-body{padding:0 10px 12px;overflow-x:auto}.go-aspect-panels .go-accordion-body table{min-width:620px;font-size:11px}.go-aspect-panels .go-accordion-body th,.go-aspect-panels .go-accordion-body td{padding:9px 10px}@media(max-width:940px){.go-aspect-panels{grid-template-columns:1fr}.go-aspect-panels .go-accordion-body table{min-width:680px}}`;
}

function displayHitPercent(value: unknown): string {
  const number = finiteNumber(value);
  if (number === null) return "—";
  const percent = number <= 1 ? number * 100 : number;
  return `${percent.toFixed(1)}%`;
}

function percentFill(value: unknown): number | null {
  const number = finiteNumber(value);
  if (number === null) return null;
  const percent = number <= 1 ? number * 100 : number;
  return Math.max(0, Math.min(100, percent));
}

function metricVisual(label: string, value: string, glyph: string, fill: number | null, modifier = ""): string {
  const meter = fill === null ? "" : `<i class="metric-meter" style="--metric-fill:${fill.toFixed(1)}%" aria-hidden="true"><b></b></i>`;
  return `<span class="hit-metric ${modifier}"><i class="metric-glyph" aria-hidden="true">${htmlEscape(glyph)}</i><span><small>${htmlEscape(label)}</small><strong>${htmlEscape(value)}</strong>${meter}</span></span>`;
}

function displayEValue(value: unknown): string {
  const number = finiteNumber(value);
  return number === null ? "—" : number === 0 ? "0" : number.toExponential(2);
}

function sequenceHitMetrics(hit: JsonObject): string {
  return `<span class="hit-metric-grid" aria-label="Sequence alignment statistics">${metricVisual("E-value", displayEValue(hit.evalue), "E", null, "metric-evalue")}${metricVisual("Identity", displayHitPercent(hit.percent_identity ?? hit.identity ?? hit.sequence_identity), "%", percentFill(hit.percent_identity ?? hit.identity ?? hit.sequence_identity), "metric-identity")}${metricVisual("Query cover", displayHitPercent(hit.query_coverage), "Q", percentFill(hit.query_coverage), "metric-coverage")}${metricVisual("Bit score", displayNumber(hit.bitscore, 1), "B", null, "metric-bitscore")}</span>`;
}

function structureHitMetrics(hit: JsonObject): string {
  return `<span class="hit-metric-grid structure-hit-metric-grid" aria-label="Structure alignment statistics">${metricVisual("Alignment TM", displayNumber(hit.alignment_tm_score, 3), "T", percentFill(hit.alignment_tm_score), "metric-tm-score")}${metricVisual("Foldseek prob.", displayHitPercent(hit.probability), "P", percentFill(hit.probability), "metric-probability")}${metricVisual(hit.query_domain_range ? "Segment cover" : "Query cover", displayHitPercent(hit.query_coverage), hit.query_domain_range ? "S" : "Q", percentFill(hit.query_coverage), "metric-coverage")}${metricVisual("E-value", displayEValue(hit.evalue), "E", null, "metric-evalue")}</span>`;
}

function coverageRange(startValue: unknown, endValue: unknown, lengthValue: unknown, coverageValue: unknown): { start: number; end: number; length: number } {
  const length = Math.max(1, Math.round(finiteNumber(lengthValue) ?? 1));
  const coverage = Math.max(0, Math.min(1, finiteNumber(coverageValue) ?? 0));
  const start = Math.max(1, Math.min(length, Math.round(finiteNumber(startValue) ?? 1)));
  const inferredEnd = start + Math.max(1, Math.round(length * coverage)) - 1;
  const end = Math.max(start, Math.min(length, Math.round(finiteNumber(endValue) ?? inferredEnd)));
  return { start, end, length };
}

function coverageVisualForHit(hit: JsonObject, structure = false): string {
  const query = coverageRange(hit.query_start, hit.query_end, hit.query_length, hit.query_coverage);
  const target = coverageRange(
    hit.subject_start ?? hit.target_start,
    hit.subject_end ?? hit.target_end,
    hit.subject_length ?? hit.target_length,
    hit.subject_coverage ?? hit.target_coverage,
  );
  const scaleLength = Math.max(query.length, target.length);
  const width = Math.max(620, scaleLength * 3);
  const ticks: string[] = [`<span style="left:0">1</span>`];
  const step = scaleLength <= 120 ? 20 : scaleLength <= 600 ? 50 : scaleLength <= 1500 ? 100 : 250;
  for (let residue = step; residue <= scaleLength; residue += step) ticks.push(`<span style="left:${(residue - 1) * 3}px">${residue}</span>`);
  const row = (label: string, range: { start: number; end: number; length: number }, tone: "query" | "target"): string => {
    const left = (range.start - 1) * 3;
    const barWidth = Math.max(3, (range.end - range.start + 1) * 3);
    return `<div class="scaled-coverage-row"><div class="coverage-label"><span>${htmlEscape(label)}</span><span>${range.start}–${range.end} / ${range.length}</span></div><div class="scaled-protein-track ${tone}" style="width:${Math.max(width, range.length * 3)}px"><i class="coverage-fill ${tone}" style="left:${left}px;width:${barWidth}px"></i></div></div>`;
  };
  return `<div class="coverage-scroll" tabindex="0" aria-label="Query and hit coverage on one shared residue scale"><div class="shared-scale-canvas" style="width:${width}px"><div class="residue-ruler" aria-hidden="true">${ticks.join("")}</div>${row("Query", query, "query")}${row("Hit", target, "target")}</div></div>`;
}

function needlemanWunsch(query: string, target: string): { queryAligned: string; targetAligned: string } {
  const gap = -2;
  const match = 2;
  const mismatch = -1;
  const rows = query.length + 1;
  const cols = target.length + 1;
  const score: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  const trace: string[][] = Array.from({ length: rows }, () => Array<string>(cols).fill(""));
  for (let i = 1; i < rows; i += 1) { score[i][0] = i * gap; trace[i][0] = "U"; }
  for (let j = 1; j < cols; j += 1) { score[0][j] = j * gap; trace[0][j] = "L"; }
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const diagonal = score[i - 1][j - 1] + (query[i - 1] === target[j - 1] ? match : mismatch);
      const up = score[i - 1][j] + gap;
      const left = score[i][j - 1] + gap;
      if (diagonal >= up && diagonal >= left) { score[i][j] = diagonal; trace[i][j] = "D"; }
      else if (up >= left) { score[i][j] = up; trace[i][j] = "U"; }
      else { score[i][j] = left; trace[i][j] = "L"; }
    }
  }
  const queryOut: string[] = [];
  const targetOut: string[] = [];
  let i = query.length;
  let j = target.length;
  while (i > 0 || j > 0) {
    const direction = trace[i]?.[j] ?? (i > 0 ? "U" : "L");
    if (direction === "D") { queryOut.push(query[i - 1]); targetOut.push(target[j - 1]); i -= 1; j -= 1; }
    else if (direction === "U") { queryOut.push(query[i - 1]); targetOut.push("-"); i -= 1; }
    else { queryOut.push("-"); targetOut.push(target[j - 1]); j -= 1; }
  }
  return { queryAligned: queryOut.reverse().join(""), targetAligned: targetOut.reverse().join("") };
}

function residuePairsFromSequences(
  querySequence: string,
  targetSequence: string,
  queryRange: [number, number],
  targetRange: [number, number],
): Array<{ queryResidue: number; targetResidue: number }> {
  const query = querySequence.toUpperCase().replace(/[^A-Z]/g, "");
  const target = targetSequence.toUpperCase().replace(/[^A-Z]/g, "");
  if (!query || !target) return [];
  const queryStart = Math.max(1, Math.min(query.length, Math.round(queryRange[0])));
  const queryEnd = Math.max(queryStart, Math.min(query.length, Math.round(queryRange[1])));
  const targetStart = Math.max(1, Math.min(target.length, Math.round(targetRange[0])));
  const targetEnd = Math.max(targetStart, Math.min(target.length, Math.round(targetRange[1])));
  const aligned = needlemanWunsch(query.slice(queryStart - 1, queryEnd), target.slice(targetStart - 1, targetEnd));
  const pairs: Array<{ queryResidue: number; targetResidue: number }> = [];
  let queryResidue = queryStart;
  let targetResidue = targetStart;
  for (let index = 0; index < aligned.queryAligned.length; index += 1) {
    const queryLetter = aligned.queryAligned[index];
    const targetLetter = aligned.targetAligned[index];
    if (queryLetter !== "-" && targetLetter !== "-") pairs.push({ queryResidue, targetResidue });
    if (queryLetter !== "-") queryResidue += 1;
    if (targetLetter !== "-") targetResidue += 1;
  }
  return pairs;
}

function structureQueryCoordinates(queryLength: number, hit: JsonObject): number[] {
  const intervals = parseDomainIntervals(String(hit.query_domain_range ?? ""));
  const domainScoped = String(hit.scope ?? "").endsWith("_domains");
  if (domainScoped && intervals.length > 0) {
    return intervals.flatMap(([start, end]) => {
      const first = Math.max(1, Math.min(queryLength, Math.round(start)));
      const last = Math.max(first, Math.min(queryLength, Math.round(end)));
      return Array.from({ length: last - first + 1 }, (_, index) => first + index);
    });
  }
  return Array.from({ length: queryLength }, (_, index) => index + 1);
}

/**
 * Reconstruct residue pairs from the actual Foldseek alignment strings.
 *
 * `query_start` is relative to the searched query object.  For a domain hit,
 * that object starts at `query_domain_range`, so adding the domain's residue
 * map is required before sending residue numbers to the browser viewer.  The
 * previous renderer treated the domain-local start as a full-protein start,
 * shifting every highlighted residue and making the visual alignment appear
 * incorrect even when the coordinates were valid.
 */
function residuePairsFromStructureHit(
  querySequence: string,
  targetSequence: string,
  hit: JsonObject,
): { pairs: Array<{ queryResidue: number; targetResidue: number }>; queryRange: [number, number] | null; targetRange: [number, number] | null } {
  const query = querySequence.toUpperCase().replace(/[^A-Z]/g, "");
  const target = targetSequence.toUpperCase().replace(/[^A-Z]/g, "");
  if (!query || !target) return { pairs: [], queryRange: null, targetRange: null };
  const queryCoordinates = structureQueryCoordinates(query.length, hit);
  const queryAligned = String(hit.query_aligned ?? "");
  const targetAligned = String(hit.target_aligned ?? "");
  const queryStart = Math.max(1, Math.round(finiteNumber(hit.query_start) ?? 1));
  const targetStart = Math.max(1, Math.round(finiteNumber(hit.target_start ?? hit.subject_start) ?? 1));
  if (queryAligned.length > 0 && queryAligned.length === targetAligned.length) {
    const pairs: Array<{ queryResidue: number; targetResidue: number }> = [];
    let querySearchIndex = queryStart - 1;
    let targetSearchIndex = targetStart - 1;
    for (let index = 0; index < queryAligned.length; index += 1) {
      const queryLetter = queryAligned[index];
      const targetLetter = targetAligned[index];
      const queryResidue = queryCoordinates[querySearchIndex];
      const targetResidue = targetSearchIndex + 1;
      if (queryLetter !== "-" && targetLetter !== "-" && queryResidue >= 1 && queryResidue <= query.length && targetResidue >= 1 && targetResidue <= target.length) {
        pairs.push({ queryResidue, targetResidue });
      }
      if (queryLetter !== "-") querySearchIndex += 1;
      if (targetLetter !== "-") targetSearchIndex += 1;
    }
    return {
      pairs,
      queryRange: residueRangeFromPairs(pairs, "queryResidue"),
      targetRange: residueRangeFromPairs(pairs, "targetResidue"),
    };
  }
  const intervals = parseDomainIntervals(String(hit.query_domain_range ?? ""));
  const domainStart = String(hit.scope ?? "").endsWith("_domains") && intervals.length ? Math.min(...intervals.map((range) => range[0])) : 1;
  const queryEndSearch = Math.round(finiteNumber(hit.query_end) ?? queryStart);
  const targetEnd = Math.round(finiteNumber(hit.target_end ?? hit.subject_end) ?? targetStart);
  const queryRange: [number, number] = [
    Math.max(1, Math.min(query.length, domainStart + queryStart - 1)),
    Math.max(1, Math.min(query.length, domainStart + queryEndSearch - 1)),
  ];
  const targetRange: [number, number] = [
    Math.max(1, Math.min(target.length, targetStart)),
    Math.max(1, Math.min(target.length, targetEnd)),
  ];
  const pairs = residuePairsFromSequences(query, target, queryRange, targetRange);
  return { pairs, queryRange, targetRange };
}

function residueRangeFromPairs(pairs: Array<{ queryResidue: number; targetResidue: number }>, field: "queryResidue" | "targetResidue"): [number, number] | null {
  const values = pairs.map((pair) => pair[field]).filter((value) => Number.isFinite(value));
  if (!values.length) return null;
  return [Math.min(...values), Math.max(...values)];
}

function residueScaleStep(length: number): number {
  if (length <= 120) return 20;
  if (length <= 600) return 50;
  if (length <= 1500) return 100;
  return 250;
}

function interactiveResidueScaleTicks(length: number): string {
  const step = residueScaleStep(length);
  const ticks: string[] = [`<span style="left:0">1</span>`];
  for (let residue = step; residue <= length; residue += step) {
    ticks.push(`<span style="left:calc(${residue - 1} * var(--residue-width))">${residue}</span>`);
  }
  return ticks.join("");
}

function interactiveResidueCells(sequence: string): string {
  return [...sequence].map((residue, index) => `<span class="sequence-residue" data-residue-number="${index + 1}">${htmlEscape(residue)}</span>`).join("");
}

function interactiveSequenceLane(label: "Query" | "Hit", sequence: string, range: [number, number], kind: "query" | "target"): string {
  const start = Math.max(1, Math.min(sequence.length, Math.round(range[0])));
  const end = Math.max(start, Math.min(sequence.length, Math.round(range[1])));
  const row = `<div class="interactive-sequence-row"><div class="coverage-label"><strong>${label}</strong><span>${start}–${end} / ${sequence.length}</span></div><div class="interactive-sequence-track ${kind}" data-sequence-kind="${kind}" data-sequence-length="${sequence.length}" style="width:calc(${sequence.length} * var(--residue-width))"><i class="aligned-region ${kind}" style="left:calc(${start - 1} * var(--residue-width));width:calc(${end - start + 1} * var(--residue-width))"></i><div class="sequence-residues">${interactiveResidueCells(sequence)}</div></div></div>`;
  return `<div class="coverage-scroll sequence-lane-scroll" data-sequence-scroll="${kind}" tabindex="0" aria-label="${label} sequence on the shared residue scale"><div class="interactive-scale-canvas" style="width:max(620px,calc(${sequence.length} * var(--residue-width)))"><div class="residue-ruler" aria-hidden="true">${interactiveResidueScaleTicks(sequence.length)}</div>${row}</div></div>`;
}

function renderStructureSequenceNavigator(
  querySequence: string,
  targetSequence: string,
  queryRange: [number, number],
  targetRange: [number, number],
  residuePairs: Array<{ queryResidue: number; targetResidue: number }>,
  index: number,
): string {
  const query = querySequence.toUpperCase().replace(/[^A-Z]/g, "");
  const target = targetSequence.toUpperCase().replace(/[^A-Z]/g, "");
  if (!query || !target || residuePairs.length === 0) return "";
  const data = { index, querySequence: query, targetSequence: target, residuePairs };
  return `<div class="structure-sequence-navigator" data-structure-sequence-navigator="${index}" data-selection-enabled="false" data-scroll-behavior="independent" style="--residue-width:3px"><div class="sequence-navigator-head"><div><strong>Sequence–Structure Navigator</strong></div><div class="sequence-mode-controls" role="group" aria-label="Sequence viewing mode"><button type="button" data-sequence-mode="global" aria-pressed="true">Global Overview</button><button type="button" data-sequence-mode="local" aria-pressed="false">Local Detail</button></div></div><div class="independent-sequence-lanes">${interactiveSequenceLane("Query", query, queryRange, "query")}${interactiveSequenceLane("Hit", target, targetRange, "target")}</div><script type="application/json" id="structure-sequence-data-${index}">${safeJson(data)}</script></div>`;
}

function sequenceEvidenceLabel(hit: JsonObject, targetSequence: string): string {
  const accession = String(hit.accession ?? hit.hit_id ?? "sequence hit");
  const identity = displayHitPercent(hit.percent_identity ?? hit.identity ?? hit.sequence_identity);
  const coverage = displayHitPercent(hit.query_coverage);
  return targetSequence
    ? `Residue alignment reconstructed from the bound query and ${accession} sequences · ${identity} identity · ${coverage} query coverage`
    : `${accession} sequence was not available in the local resource plane · retained ${identity} identity · ${coverage} query coverage`;
}

function renderSequenceAlignmentVisual(querySequence: string, targetSequence: string, hit: JsonObject): string {
  const query = querySequence.toUpperCase().replace(/[^A-Z]/g, "");
  const target = targetSequence.toUpperCase().replace(/[^A-Z]/g, "");
  const coverage = coverageVisualForHit(hit);
  if (!query || !target) return `${coverage}<p class="visual-empty">Residue strings were not available for a letter-level alignment; the retained coverage and identity metrics are shown above.</p>`;
  const queryStart = Math.max(1, Math.round(finiteNumber(hit.query_start) ?? 1));
  const queryEnd = Math.min(query.length, Math.round(finiteNumber(hit.query_end) ?? query.length));
  const targetStart = Math.max(1, Math.round(finiteNumber(hit.subject_start) ?? 1));
  const targetEnd = Math.min(target.length, Math.round(finiteNumber(hit.subject_end) ?? target.length));
  const aligned = needlemanWunsch(query.slice(queryStart - 1, queryEnd), target.slice(targetStart - 1, targetEnd));
  const blocks: string[] = [];
  let qPosition = queryStart;
  let tPosition = targetStart;
  for (let offset = 0; offset < aligned.queryAligned.length; offset += 60) {
    const qChunk = aligned.queryAligned.slice(offset, offset + 60);
    const tChunk = aligned.targetAligned.slice(offset, offset + 60);
    const qStart = qPosition;
    const tStart = tPosition;
    qPosition += qChunk.replaceAll("-", "").length;
    tPosition += tChunk.replaceAll("-", "").length;
    const matchLine = [...qChunk].map((residue, index) => residue === "-" || tChunk[index] === "-" ? " " : residue === tChunk[index] ? "|" : "·").join("");
    blocks.push(`<div class="alignment-block"><div><b>Query</b><span>${qStart}</span><code>${htmlEscape(qChunk)}</code><span>${qPosition - 1}</span></div><div class="match-line"><b></b><span></span><code>${htmlEscape(matchLine)}</code><span></span></div><div><b>Hit</b><span>${tStart}</span><code>${htmlEscape(tChunk)}</code><span>${tPosition - 1}</span></div></div>`);
  }
  return `${coverage}<div class="pairwise-alignment sequence-alignment-figure" tabindex="0" role="region" aria-label="Residue-level alignment, scroll vertically to read more"><div class="sequence-alignment-caption"><strong>Residue-level alignment</strong><span>| exact match · non-identical position · – gap</span></div>${blocks.join("")}</div>`;
}

function evidenceRecordName(record: JsonObject, fallback: string): string {
  return String(record.description ?? record.protein_name ?? record.proteinName ?? record.target ?? record.accession ?? fallback);
}

function structuralHitName(hit: JsonObject, annotationByAccession: Map<string, JsonObject>): string {
  const accession = String(hit.annotation_accession ?? hit.accession ?? "");
  const annotation = accession ? annotationByAccession.get(accession) : undefined;
  const proteinName = String(annotation?.protein_name ?? annotation?.proteinName ?? "").trim();
  if (proteinName) return `${proteinName} · ${accession}`;
  return evidenceRecordName(hit, "Retained structure hit");
}

function structureDatabaseLink(hit: JsonObject): { href: string; label: string } | null {
  const database = String(hit.reference_database ?? "").trim().toLowerCase();
  const accession = String(hit.accession ?? "").trim();
  if (!accession) return null;
  if (database === "pdb") {
    return { href: `https://www.rcsb.org/structure/${encodeURIComponent(accession.slice(0, 4).toUpperCase())}`, label: "RCSB PDB ↗" };
  }
  if (database === "swissprot" || database === "alphafold" || database === "afdb" || database === "alphafold_db") {
    return { href: `https://alphafold.ebi.ac.uk/entry/${encodeURIComponent(accession)}`, label: "AlphaFold DB ↗" };
  }
  return null;
}

function evidenceContributionText(report: JsonObject, evidenceId: string): string | null {
  const aspectInterpretations = isObject(report.aspectInterpretations) ? report.aspectInterpretations : {};
  for (const aspect of ASPECTS) {
    const interpretation = isObject(aspectInterpretations[aspect]) ? aspectInterpretations[aspect] : {};
    for (const claim of objects(interpretation.evidenceClaims)) if (strings(claim.evidenceIds).includes(evidenceId)) return String(claim.claim ?? "");
    for (const clue of objects(interpretation.mechanisticClues)) if (strings(clue.evidenceIds).includes(evidenceId)) return String(clue.clue ?? "");
  }
  const synthesis = isObject(report.crossAspectSynthesis) ? report.crossAspectSynthesis : {};
  for (const claim of objects(synthesis.evidenceClaims)) if (strings(claim.evidenceIds).includes(evidenceId)) return String(claim.claim ?? "");
  for (const clue of objects(synthesis.mechanisticClues)) if (strings(clue.evidenceIds).includes(evidenceId)) return String(clue.clue ?? "");
  return null;
}

/**
 * The report renderer intentionally keeps the v3 page contract.  The
 * interpretation schema is now integrated across MF/BP/CC, so the old page
 * sections need a read-only compatibility view of the new fields.  This does
 * not alter the persisted report JSON or add a per-aspect grade.
 */
function renderSequenceEvidenceBand(report: JsonObject, dossier: JsonObject, assets: ReportAssets): string {
  const direct = isObject(dossier.direct) ? dossier.direct : {};
  const records = objects(direct.sequence_hits).filter((item) => item.query_like !== true).slice(0, 8);
  if (records.length === 0) return `<section class="card evidence-band sequence-evidence" aria-labelledby="sequence-evidence-title"><div class="evidence-band-head"><div><div class="section-label">Evidence 01</div><h2 id="sequence-evidence-title">Sequence Evidence</h2></div><span>No retained hits</span></div><p class="visual-empty evidence-empty-state">No high-similarity sequence alignment was retained in the bounded dossier.</p></section>`;
  const selectors = records.map((hit, index) => {
    const id = String(hit.evidence_id ?? `SEQ-${String(index + 1).padStart(2, "0")}`);
    const contribution = evidenceContributionText(report, id);
    return `<article class="hit-selector-card${index === 0 ? " selected" : ""}"><button type="button" id="sequence-hit-tab-${index}" class="hit-select-button" role="tab" aria-selected="${index === 0}" aria-controls="sequence-hit-panel-${index}" tabindex="${index === 0 ? "0" : "-1"}" data-evidence-tab><span class="hit-kind">Sequence Homology · Hit ${index + 1}</span><strong class="hit-name">${htmlEscape(evidenceRecordName(hit, "Retained sequence hit"))}</strong><code>${htmlEscape(String(hit.accession ?? hit.hit_id ?? id))}</code>${sequenceHitMetrics(hit)}${contribution ? `<span class="hit-contribution">${htmlEscape(compactText(contribution, 150))}</span>` : ""}</button><a class="database-link" href="https://www.uniprot.org/uniprotkb/${encodeURIComponent(String(hit.accession ?? ""))}/entry" target="_blank" rel="noopener noreferrer">UniProt Record ↗</a></article>`;
  }).join("");
  const panels = records.map((hit, index) => {
    const id = String(hit.evidence_id ?? `SEQ-${String(index + 1).padStart(2, "0")}`);
    const targetSequence = assets.sequenceReferences[id] ?? "";
    return `<section class="evidence-visual" id="sequence-hit-panel-${index}" role="tabpanel" aria-labelledby="sequence-hit-tab-${index}"${index === 0 ? "" : " hidden"}><div class="visual-title"><span>Sequence Alignment · ${htmlEscape(evidenceRecordName(hit, "sequence hit"))}</span><code>${htmlEscape(String(hit.accession ?? hit.hit_id ?? id))}</code></div>${renderSequenceAlignmentVisual(assets.sequence ?? "", targetSequence, hit)}<p class="evidence-trace">${htmlEscape(sequenceEvidenceLabel(hit, targetSequence))}</p></section>`;
  }).join("");
  return `<section class="card evidence-band sequence-evidence" aria-labelledby="sequence-evidence-title"><div class="evidence-band-head"><div><div class="section-label">Evidence 01</div><h2 id="sequence-evidence-title">Sequence Evidence</h2></div><span>${records.length} contributing ${records.length === 1 ? "hit" : "hits"}</span></div><div class="evidence-explorer" data-evidence-explorer="sequence"><aside class="hit-selector-column"><div class="hit-selector-list" role="tablist" aria-label="Sequence evidence hits">${selectors}</div></aside><div class="evidence-panel-stack">${panels}</div></div></section>`;
}

// The browser is bounded independently of the evidence submitted for interpretation.
// A summary may cite multiple searches of the same protein, including different domains.
export function structureDisplayHits(dossier: JsonObject, assets: Pick<ReportAssets, "referenceHit">,
  bundle: JsonObject = {}, summaryIds: string[] = []): JsonObject[] {
  const direct = isObject(dossier.direct) ? dossier.direct : {};
  const allStructureRecords = objects(direct.structure_hits).filter((item) => item.query_like !== true);
  const preferredByEvidenceId = assets.referenceHit
    ? allStructureRecords.find((item) => String(item.evidence_id ?? "") === String(assets.referenceHit?.evidence_id ?? ""))
    : null;
  const preferredReference = preferredByEvidenceId ?? (assets.referenceHit
    ? allStructureRecords.find((item) => String(item.scope ?? "") === "full_length" && String(item.target ?? "") !== "" && String(item.target ?? "") === String(assets.referenceHit?.target ?? ""))
    : null);
  const records = (preferredReference ? [preferredReference, ...allStructureRecords.filter((item) => item !== preferredReference)] : allStructureRecords).slice(0, 8);
  const seen = new Set(records.map(hit => hit.evidence_id));
  const cited = new Set(summaryIds);
  for (const hit of objects(bundle.structure_hits)) {
    if (cited.has(hit.evidence_id) && !seen.has(hit.evidence_id)) {
      records.push(hit);
      seen.add(hit.evidence_id);
    }
  }
  return records;
}

function renderStructureEvidenceBand(report: JsonObject, dossier: JsonObject, assets: ReportAssets): string {
  const direct = isObject(dossier.direct) ? dossier.direct : {};
  const annotationByAccession = new Map(
    [...objects(direct.uniprot_annotations), ...objects(direct.pdb_annotations)]
      .map((annotation) => [String(annotation.accession ?? ""), annotation] as const)
      .filter(([accession]) => accession.length > 0),
  );
  const records = assets.displayStructureHits ?? structureDisplayHits(dossier, assets);
  if (records.length === 0) return `<section class="card evidence-band structure-evidence" aria-labelledby="structure-evidence-title"><div class="evidence-band-head"><div><div class="section-label">Evidence 02</div><h2 id="structure-evidence-title">Structure Evidence</h2></div><span>No retained hits</span></div><p class="visual-empty evidence-empty-state">No high-similarity structural alignment was retained in the bounded dossier.</p></section>`;
  const selectors = records.map((hit, index) => {
    const id = String(hit.evidence_id ?? `STR-${String(index + 1).padStart(2, "0")}`);
    const accession = String(hit.target ?? hit.accession ?? id);
    const link = structureDatabaseLink(hit);
    return `<article class="hit-selector-card${index === 0 ? " selected" : ""}"><button type="button" id="structure-hit-tab-${index}" class="hit-select-button" role="tab" aria-selected="${index === 0}" aria-controls="structure-hit-panel-${index}" tabindex="${index === 0 ? "0" : "-1"}" data-evidence-tab><span class="hit-kind">Structure Similarity · Hit ${index + 1}</span><strong class="hit-name">${htmlEscape(structuralHitName(hit, annotationByAccession))}</strong><code>${htmlEscape(accession)}</code>${structureHitMetrics(hit)}</button>${link ? `<a class="database-link" href="${htmlEscape(link.href)}" target="_blank" rel="noopener noreferrer">${htmlEscape(link.label)}</a>` : ""}</article>`;
  }).join("");
  const panels = records.map((hit, index) => {
    const id = String(hit.evidence_id ?? `STR-${String(index + 1).padStart(2, "0")}`);
    if (assets.displayStructureHits) {
      // The frozen-coordinate renderer fills this slot without any live search.
      return `<section class="evidence-visual" id="structure-hit-panel-${index}" role="tabpanel" aria-labelledby="structure-hit-tab-${index}"${index === 0 ? "" : " hidden"}><!--frozen-hit-${index}--><p class="visual-empty">Coordinate preview unavailable.</p><!--/frozen-hit-${index}--></section>`;
    }
    const referenceAsset = assets.structureReferences[id] ?? null;
    const isOverlay = Boolean(assets.queryPdb && referenceAsset?.value);
    const queryLength = Math.max(1, assets.sequence?.length ?? finiteNumber((dossier.protein as JsonObject | undefined)?.sequence_length) ?? 1);
    const targetSequence = readPdbSequence(referenceAsset?.value ?? null);
    const targetLength = Math.max(1, targetSequence.length || finiteNumber(hit.subject_length ?? hit.target_length) || queryLength);
    const queryCoordinates = structureQueryCoordinates(queryLength, hit);
    const querySearchStart = Math.max(1, Math.round(finiteNumber(hit.query_start) ?? 1));
    const querySearchEnd = Math.max(querySearchStart, Math.round(finiteNumber(hit.query_end) ?? querySearchStart));
    const queryStart = queryCoordinates[Math.min(queryCoordinates.length - 1, querySearchStart - 1)] ?? 1;
    const queryEnd = queryCoordinates[Math.min(queryCoordinates.length - 1, querySearchEnd - 1)] ?? queryStart;
    const explicitTargetStart = finiteNumber(hit.subject_start ?? hit.target_start);
    const explicitTargetEnd = finiteNumber(hit.subject_end ?? hit.target_end);
    const targetStart = Math.max(1, Math.round(explicitTargetStart ?? 1));
    const targetEnd = Math.max(targetStart, Math.min(targetLength, Math.round(explicitTargetEnd ?? targetLength)));
    const structureAlignment = isOverlay
      ? residuePairsFromStructureHit(assets.sequence ?? "", targetSequence, hit)
      : { pairs: [], queryRange: null, targetRange: null };
    const residuePairs = structureAlignment.pairs;
    const displayQueryRange = structureAlignment.queryRange ?? [queryStart, queryEnd] as [number, number];
    const displayTargetRange = structureAlignment.targetRange ?? [targetStart, targetEnd] as [number, number];
    const alignmentData = {
      queryPdbBase64: b64(assets.queryPdb),
      targetPdbBase64: b64(referenceAsset?.value ?? null),
      queryRange: displayQueryRange,
      targetRange: displayTargetRange,
      residuePairs,
      querySequence: assets.sequence ?? "",
      targetSequence,
    };
    const accession = String(hit.target ?? hit.accession ?? id);
    const overlay = isOverlay
      ? `${renderStructureSequenceNavigator(assets.sequence ?? "", targetSequence, displayQueryRange, displayTargetRange, residuePairs, index)}<div class="visual-title"><span>Interactive Structure Superposition · Query and hit coordinates</span><code>${htmlEscape(referenceAsset?.label ?? String(hit.target ?? "reference"))}</code></div><div class="structure-alignment-shell" data-viewer-interaction="residue-hover-click"><div class="alignment-selection-summary"><strong>Structure focus</strong><span data-alignment-selection-status>Hover a residue to identify it · click a residue for local contacts and focus</span></div><div class="structure-alignment-stage" id="structure-alignment-stage-${index}" role="img" aria-label="Interactive superposition of query and structure hit"><div class="viewer-loading">Loading structural alignment</div><span class="structure-residue-hover-label" data-label-rendering="browser-text" data-residue-hover-label hidden aria-hidden="true"></span></div><div class="alignment-legend"><span><i class="query-color"></i>Query</span><span><i class="target-color"></i>Structure hit</span><span><i class="hover-color"></i>Hovered residue</span><span>Drag to rotate · scroll to zoom · hover or click a residue</span><span class="alignment-actions"><button type="button" data-alignment-reset="${index}">Reset View</button></span></div><script type="application/json" id="structure-alignment-data-${index}">${safeJson(alignmentData)}</script></div>`
      : `<div class="metrics-only-notice"><span class="metrics-only-icon" aria-hidden="true">⌁</span><div><strong>Metrics-only structure evidence</strong><p>This hit was retained by Jev, but no local coordinate companion was available for this database record. The locked Foldseek metrics remain available below.</p></div></div>${coverageVisualForHit(hit, true)}<div class="pairwise-alignment"><div class="alignment-block"><div><b>Query</b><span>${htmlEscape(hit.query_start ?? "—")}</span><code>${htmlEscape(String(hit.query_domain_range ?? "full-length query region"))}</code><span>${htmlEscape(hit.query_end ?? "—")}</span></div><div class="match-line"><b></b><span></span><code>${htmlEscape(`TM-score ${displayNumber(hit.alignment_tm_score, 3)} · ${displayHitPercent(hit.query_coverage)} query coverage`)}</code><span></span></div><div><b>Hit</b><span>${htmlEscape(hit.subject_start ?? "—")}</span><code>${htmlEscape(String(hit.target ?? hit.accession ?? "structure reference"))}</code><span>${htmlEscape(hit.subject_end ?? "—")}</span></div></div></div>`;
    return `<section class="evidence-visual" id="structure-hit-panel-${index}" role="tabpanel" aria-labelledby="structure-hit-tab-${index}"${index === 0 ? "" : " hidden"}>${overlay}</section>`;
  }).join("");
  return `<section class="card evidence-band structure-evidence" aria-labelledby="structure-evidence-title"><div class="evidence-band-head"><div><div class="section-label">Evidence 02</div><h2 id="structure-evidence-title">Structure Evidence</h2></div><span>${records.length} displayed ${records.length === 1 ? "alignment" : "alignments"}</span></div><div class="evidence-explorer" data-evidence-explorer="structure"><aside class="hit-selector-column"><div class="hit-selector-list" role="tablist" aria-label="Structure evidence hits">${selectors}</div></aside><div class="evidence-panel-stack">${panels}</div></div></section>`;
}

function renderPLMEvidenceBand(dossier: JsonObject): string {
  const direct = isObject(dossier.direct) ? dossier.direct : {};
  const annotationByAccession = new Map(
    [...objects(direct.uniprot_annotations), ...objects(direct.pdb_annotations)]
      .map((annotation) => [String(annotation.accession ?? ""), annotation] as const)
      .filter(([accession]) => accession.length > 0),
  );
  const linksByDonor = new Map<string, JsonObject[]>();
  for (const link of objects(direct.biolm_candidate_links)) {
    const token = String(link.donorToken ?? link.donor_token ?? "");
    if (!token) continue;
    const rows = linksByDonor.get(token) ?? [];
    rows.push(link);
    linksByDonor.set(token, rows);
  }
  const donorPool = objects(direct.biolm_donor_contexts)
    .map((donor) => {
      const donorToken = String(donor.donorToken ?? donor.donor_token ?? "");
      const rawGoEvidence = objects(donor.goEvidence ?? donor.go_evidence);
      const linkedFromCandidates = linksByDonor.get(donorToken) ?? [];
      const seen = new Set<string>();
      const goEvidence = [...rawGoEvidence, ...linkedFromCandidates].filter((item) => {
        const goId = String(item.goId ?? item.go_id ?? "");
        if (!goId) return false;
        const key = `${goId}:${String(item.aspect ?? "")}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { donor, donorToken, goEvidence, score: finiteNumber(donor.maxCosine) ?? 0 };
    })
    .sort((left, right) => right.score - left.score);
  // The PLM panel is an evidence view, so prioritize donors for which a
  // GO link is actually retained.  Raw nearest donors without a GO record
  // remain available only when the entire donor set lacks linked terms.
  const linkedDonorPool = donorPool.filter((item) => item.goEvidence.length > 0);
  const donorContexts = (linkedDonorPool.length ? linkedDonorPool : donorPool).slice(0, 20);
  const donorCardRows = donorContexts.map(({ donor, goEvidence, score }, index) => {
    const accession = String(donor.canonicalAccession ?? donor.donorToken ?? "donor");
    const annotation = annotationByAccession.get(accession);
    const donorName = usableDonorName(donor.proteinName, accession);
    const annotationName = usableDonorName(annotation?.protein_name ?? annotation?.proteinName, accession);
    const name = donorName || annotationName || `Protein record ${accession}`;
    const donorLink = /^[A-Z0-9_.-]+$/i.test(accession)
      ? `https://www.uniprot.org/uniprotkb/${encodeURIComponent(accession)}/entry` : "";
    const modelNames: Record<string, string> = { esm2: "ESM-2", esmc: "ESMC", protrek: "ProTrek" };
    const models = [...new Set(strings(donor.bioLMModels))].map(model =>
      `<span class="compact-plm-model">${htmlEscape(modelNames[model] ?? model)}</span>`).join("");
    const counts = ASPECTS.map((aspect, i) => {
      const count = goEvidence.filter(item => (item.aspect ?? item.aspectName) === aspect).length;
      return count ? `<span class="compact-plm-aspect">${["MF", "BP", "CC"][i]} ${count}</span>` : "";
    }).join("");
    const link = donorLink
      ? `<a class="compact-plm-accession" href="${htmlEscape(donorLink)}" target="_blank" rel="noopener noreferrer">${htmlEscape(accession)} ↗</a>`
      : `<span class="compact-plm-accession">${htmlEscape(accession)}</span>`;
    return `<article class="compact-plm-card" data-donor-accession="${htmlEscape(accession)}">
      <div class="compact-plm-head"><span class="compact-plm-rank">${String(index + 1).padStart(2, "0")}</span>
      <div><div class="compact-plm-name">${htmlEscape(name)}</div>${link}</div>
      <div class="compact-plm-score"><small>Cosine</small>${score.toFixed(3)}</div></div>
      <div class="compact-plm-footer">${models}${counts}<span class="compact-plm-count">${goEvidence.length} GO ${goEvidence.length === 1 ? "term" : "terms"}</span></div></article>`;
  });
  const initial = donorCardRows.slice(0, 4).join("");
  const more = donorCardRows.slice(4);
  return `<section class="card evidence-band plm-evidence" aria-labelledby="plm-evidence-title">
    <div class="evidence-band-head"><div><div class="section-label">Evidence 03</div><h2 id="plm-evidence-title">PLM Evidence</h2></div><span>${donorContexts.length} donor records</span></div>
    <p class="compact-plm-subtitle"><strong>PLM donor similarity</strong> · Retrieved donors and their linked GO annotations</p>
    <div class="compact-plm-grid">${initial || '<p class="muted">No PLM donor similarity records were retained.</p>'}</div>
    ${more.length ? `<details class="compact-plm-more"><summary>Show ${more.length} more donor${more.length === 1 ? "" : "s"}</summary><div class="compact-plm-grid">${more.join("")}</div></details>` : ""}
  </section>`;
}

// Use the board ranks. Re-sorting by score would undo near-tie decisions.
function compareFrozenRanks(a: LandscapeTerm, b: LandscapeTerm): number {
  return (a.globalRank ?? Number.MAX_SAFE_INTEGER) - (b.globalRank ?? Number.MAX_SAFE_INTEGER)
    || (a.localRank ?? Number.MAX_SAFE_INTEGER) - (b.localRank ?? Number.MAX_SAFE_INTEGER);
}

function visibleGoTerms(terms: LandscapeTerm[]): LandscapeTerm[] {
  return [...terms].sort(compareFrozenRanks).slice(0, 10);
}

function renderJevGoRows(terms: LandscapeTerm[], supportingIds: Set<string>): string {
  return visibleGoTerms(terms).map((term) => {
    const role = supportingIds.has(term.goId) ? "Supporting term" : term.childrenInPrediction.length ? "Ontology context" : "Ranked term";
    const roleClass = supportingIds.has(term.goId) ? "direct" : "ancestor";
    const evidence = term.evidenceSummary;
    const count = (value: number | undefined, label: string) =>
      `${htmlEscape(String(value ?? 0))} ${label}${value === 1 ? "" : "s"}`;
    const counts = [
      count(evidence.independentDonorCount, "donor record"),
      count(evidence.sequenceHitCount, "sequence hit"),
      count(evidence.structureHitCount, "structure hit"),
      count(evidence.biolmLinkCount, "PLM link"),
    ].join(" · ");
    return `<tr><td><code>${htmlEscape(term.goId)}</code><strong>${htmlEscape(term.termName)}</strong></td><td><span class="role-chip ${roleClass}">${htmlEscape(role)}</span></td><td>${counts}</td><td class="record-count">${htmlEscape(term.evidenceIds.length)}</td><td class="numeric score">${term.probability === null ? "—" : displayHitPercent(term.probability)}</td></tr>`;
  }).join("");
}

function renderJevGoTableFrame(terms: LandscapeTerm[], supportingIds: Set<string>): string {
  return `<div class="table-wrap"><table><thead><tr><th>GO term</th><th>Interpretive role</th><th>Supporting evidence</th><th class="record-count">Evidence IDs</th><th>Jev score</th></tr></thead><tbody>${renderJevGoRows(terms, supportingIds)}</tbody></table></div>`;
}

function renderJevGoTable(terms: LandscapeTerm[], supportingIds: Set<string>, aspectLabel = "this aspect"): string {
  const sorted = visibleGoTerms(terms);
  if (sorted.length === 0) return `<div class="empty-panel"><strong>No GO labels in this aspect.</strong><span>The frozen ranking contains no terms for this aspect.</span></div>`;
  if (sorted.length <= GO_TERM_PREVIEW_LIMIT) return renderJevGoTableFrame(sorted, supportingIds);
  const remaining = sorted.length - GO_TERM_PREVIEW_LIMIT;
  return `<div class="go-term-fold" data-go-term-fold data-preview-count="${GO_TERM_PREVIEW_LIMIT}" data-total-count="${sorted.length}"><div class="go-term-fold-scroll" data-go-term-scroll>${renderJevGoTableFrame(sorted, supportingIds)}<div class="go-term-fold-fade" aria-hidden="true"></div></div><button type="button" class="go-term-fold-toggle" data-go-term-toggle aria-expanded="false"><span data-go-term-toggle-label>Show ${htmlEscape(remaining)} more ${htmlEscape(aspectLabel)} terms</span><b data-go-term-toggle-icon aria-hidden="true">⌄</b></button></div>`;
}

function renderEvidenceExplorerScript(): string {
  return `<script>(function(){document.querySelectorAll('[data-evidence-explorer]').forEach(function(explorer){var tabs=[].slice.call(explorer.querySelectorAll('[data-evidence-tab]'));var isStructure=explorer.getAttribute('data-evidence-explorer')==='structure';function syncStructureScroll(){if(!isStructure)return;var stack=explorer.querySelector('.evidence-panel-stack');var panel=stack&&stack.querySelector('.evidence-visual:not([hidden])');var column=explorer.querySelector('.hit-selector-column');var list=explorer.querySelector('.hit-selector-list');if(!panel||!column||!list)return;if(window.matchMedia&&window.matchMedia('(max-width: 940px)').matches){column.style.height='';list.style.maxHeight='390px';return}var panelHeight=Math.ceil(panel.getBoundingClientRect().height);if(panelHeight<1)return;column.style.height=panelHeight+'px';list.style.maxHeight=Math.max(160,panelHeight)+'px'}function select(tab,focus){var nextPanel=document.getElementById(tab.getAttribute('aria-controls')||'');if(nextPanel)document.dispatchEvent(new CustomEvent('report-panel-will-show',{detail:{panel:nextPanel}}));tabs.forEach(function(candidate){var active=candidate===tab;candidate.setAttribute('aria-selected',active?'true':'false');candidate.setAttribute('tabindex',active?'0':'-1');var card=candidate.closest('.hit-selector-card');if(card)card.classList.toggle('selected',active);var panel=document.getElementById(candidate.getAttribute('aria-controls')||'');if(panel)panel.hidden=!active});if(nextPanel)document.dispatchEvent(new CustomEvent('report-panel-shown',{detail:{panel:nextPanel}}));if(isStructure)window.requestAnimationFrame(syncStructureScroll);if(focus)tab.focus()}tabs.forEach(function(tab,index){tab.addEventListener('click',function(){select(tab,false)});tab.addEventListener('keydown',function(event){if(!['ArrowDown','ArrowUp','ArrowRight','ArrowLeft','Home','End'].includes(event.key))return;event.preventDefault();var next=index;if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else if(event.key==='ArrowDown'||event.key==='ArrowRight')next=(index+1)%tabs.length;else next=(index-1+tabs.length)%tabs.length;select(tabs[next],true)})});if(isStructure){window.requestAnimationFrame(syncStructureScroll);if(window.ResizeObserver){var observer=new ResizeObserver(syncStructureScroll);var stack=explorer.querySelector('.evidence-panel-stack');if(stack)observer.observe(stack)}}})})();</script>`;
}

function renderGoAspectScript(): string {
  return `<script>(function(){document.querySelectorAll('[data-go-aspect-workspace]').forEach(function(workspace){var tabs=[].slice.call(workspace.querySelectorAll('[data-go-aspect-tab]'));var panels=[].slice.call(workspace.querySelectorAll('[data-go-aspect-panel]'));function select(tab,focus){if(!tab)return;var aspect=tab.getAttribute('data-go-aspect-tab');var nextPanel=null;tabs.forEach(function(candidate){var active=candidate===tab;candidate.setAttribute('aria-selected',active?'true':'false');candidate.setAttribute('tabindex',active?'0':'-1');});panels.forEach(function(panel){var active=panel.getAttribute('data-go-aspect-panel')===aspect;panel.hidden=!active;if(active)nextPanel=panel;});if(nextPanel)document.dispatchEvent(new CustomEvent('go-aspect-panel-shown',{detail:{panel:nextPanel}}));if(focus)tab.focus();}tabs.forEach(function(tab,index){tab.addEventListener('click',function(){select(tab,false)});tab.addEventListener('keydown',function(event){if(!['ArrowRight','ArrowDown','ArrowLeft','ArrowUp','Home','End'].includes(event.key))return;event.preventDefault();var next=index;if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else if(event.key==='ArrowRight'||event.key==='ArrowDown')next=(index+1)%tabs.length;else next=(index-1+tabs.length)%tabs.length;select(tabs[next],true);});});var initial=tabs.find(function(tab){return tab.getAttribute('aria-selected')==='true';})||tabs[0];select(initial,false);});})();</script>`;
}

function renderGoTermFoldScript(): string {
  return `<script>(function(){function initialize(fold){var viewport=fold.querySelector('[data-go-term-scroll]');var toggle=fold.querySelector('[data-go-term-toggle]');var label=fold.querySelector('[data-go-term-toggle-label]');var icon=fold.querySelector('[data-go-term-toggle-icon]');var table=viewport&&viewport.querySelector('table');if(!viewport||!toggle||!table)return;var previewCount=Number(fold.getAttribute('data-preview-count'))||6;var totalCount=Number(fold.getAttribute('data-total-count'))||0;var expanded=false;function collapsedHeight(){var previous=viewport.style.maxHeight;viewport.style.maxHeight='none';var head=table.tHead&&table.tHead.getBoundingClientRect().height||0;var rows=table.tBodies[0]?Array.prototype.slice.call(table.tBodies[0].rows,0,previewCount):[];var height=Math.ceil(head+rows.reduce(function(sum,row){return sum+row.getBoundingClientRect().height;},0)+2);viewport.style.maxHeight=previous;return height;}function update(expand,animate){expanded=expand;fold.setAttribute('data-expanded',expanded?'true':'false');toggle.setAttribute('aria-expanded',expanded?'true':'false');if(label)label.textContent=expanded?'Show fewer terms':'Show '+Math.max(0,totalCount-previewCount)+' more terms';if(icon)icon.textContent=expanded?'⌃':'⌄';if(!animate)viewport.style.transition='none';viewport.style.maxHeight=(expanded?viewport.scrollHeight:collapsedHeight())+'px';if(!animate)window.requestAnimationFrame(function(){viewport.style.transition='';});}toggle.addEventListener('click',function(){update(!expanded,true);});document.addEventListener('go-aspect-panel-shown',function(event){var panel=event.detail&&event.detail.panel;if(panel&&panel.contains(fold))window.requestAnimationFrame(function(){if(!expanded)update(false,false);});});window.addEventListener('resize',function(){if(expanded)viewport.style.maxHeight=viewport.scrollHeight+'px';else viewport.style.maxHeight=collapsedHeight()+'px';});window.requestAnimationFrame(function(){update(false,false);});}document.querySelectorAll('[data-go-term-fold]').forEach(initialize);})();</script>`;
}

function renderHtmlV5(report: JsonObject, landscape: Landscape, dossier: JsonObject, assets: ReportAssets,
  threeDmolSource: string, agentSubmission: JsonObject | null = null,
  plddt = queryPlddt(assets, dossier.protein ?? {})): string {
  const meanPlddt = plddt?.mean ?? null;
  const conclusion = isObject(report.conclusion) ? report.conclusion : {};
  const protein = isObject(dossier.protein) ? dossier.protein : {};
  const allTerms = landscape.aspects.flatMap((aspect) => visibleGoTerms(aspect.terms));
  const aspectInterpretations = isObject(report.aspectInterpretations) ? report.aspectInterpretations : {};
  const supporting = ASPECTS.flatMap((aspect) => {
    const interpretation = isObject(aspectInterpretations[aspect]) ? aspectInterpretations[aspect] : {};
    return objects(interpretation.supportingGoTerms);
  });
  const supportingIds = new Set(supporting.map((term) => String(term.goId ?? "")));
  const conclusionView = conclusionPresentation(conclusion);
  const categoryBadge = interpretationBadge(report.functionalClaims?.resolution ?? conclusion.resolution);
  const claimSupportModel = Boolean(report.functionalClaims?.assessmentModel);
  const confidence = String(conclusion.confidence ?? "insufficient");
  const confidenceFill = confidence === "high" ? 94 : confidence === "medium" ? 68 : confidence === "low" ? 38 : 18;
  const confidencePanel = claimSupportModel || report.agentAudit?.mode !== "live" ? ""
    : `<div class="prediction-signal-row"><span class="meta-chip"><strong>Confidence</strong> ${htmlEscape(confidence)}</span></div><div class="prediction-meter" aria-label="Qualitative confidence signal"><i style="--confidence-fill:${confidenceFill}%"></i></div>`;
  const sequenceLength = assets.sequence?.length ?? finiteNumber(protein.sequence_length) ?? "—";
  const goAspectTabs = ASPECTS.map((aspect, index) => {
    const terms = visibleGoTerms(landscape.aspects.find((item) => item.aspect === aspect)?.terms ?? []);
    const directCount = terms.filter((term) => supportingIds.has(term.goId)).length;
    const shortAspect = aspect === "molecular_function" ? "MF" : aspect === "biological_process" ? "BP" : "CC";
    const active = index === 0;
    return `<button type="button" class="go-aspect-tab aspect-${aspect}" id="go-aspect-tab-${aspect}" role="tab" aria-selected="${active ? "true" : "false"}" aria-controls="go-aspect-panel-${aspect}" data-go-aspect-tab="${aspect}" tabindex="${active ? "0" : "-1"}"><span class="go-aspect-tab-mark">${shortAspect}</span><span class="go-aspect-tab-copy"><strong>${htmlEscape(displayAspect(aspect))}</strong><span>${htmlEscape(terms.length)} ranked terms · ${htmlEscape(directCount)} evidence-linked</span></span><span class="go-aspect-tab-action" aria-hidden="true">View <b>↗</b></span></button>`;
  }).join("");
  const donorNote = dossier.donorPolicy === "canonical"
    ? "Donor records combine hits with the same reference accession across searches."
    : dossier.donorPolicy === "per_source"
      ? "Sequence and structure hits share a donor record per accession. PLM donors count separately."
      : "Donor records follow the grouping used for ranking.";
  const goAspectPanels = ASPECTS.map((aspect, index) => {
    const terms = visibleGoTerms(landscape.aspects.find((item) => item.aspect === aspect)?.terms ?? []);
    const shortAspect = aspect === "molecular_function" ? "MF" : aspect === "biological_process" ? "BP" : "CC";
    const active = index === 0;
    return `<section class="go-aspect-panel aspect-${aspect}" id="go-aspect-panel-${aspect}" role="tabpanel" aria-labelledby="go-aspect-tab-${aspect}" data-go-aspect-panel="${aspect}"${active ? "" : " hidden"}><div class="go-aspect-panel-head"><div><div class="go-aspect-kicker">${shortAspect} aspect</div><h3>${htmlEscape(displayAspect(aspect))}</h3><p>Jev scores express relative support within this aspect. ${donorNote} PLM links connect retrieved references to GO terms.</p></div><div class="go-aspect-stat"><strong>${htmlEscape(terms.length)}</strong><span>ranked terms</span></div></div><div class="go-aspect-panel-body">${renderJevGoTable(terms, supportingIds, displayAspect(aspect))}</div></section>`;
  }).join("");
  const reportPdb = assets.queryPdb ? `data:text/plain;base64,${b64(assets.queryPdb)}` : "";
  const safeQueryPdb = b64(assets.queryPdb);
  const viewerScript = threeDmolSource ? `<script>${threeDmolSource}</script>` : "";
  const confidenceLegend = meanPlddt === null ? "" : `<div class="plddt-legend" aria-label="pLDDT color legend"><span><i class="plddt-very-high"></i>Very High (&gt;90)</span><span><i class="plddt-confident"></i>Confident (70–90)</span><span><i class="plddt-low"></i>Low (50–70)</span><span><i class="plddt-very-low"></i>Very Low (≤50)</span></div><p class="score-note">Mean pLDDT: <strong>${htmlEscape(meanPlddt.toFixed(1))}</strong>.</p>`;
  const queryViewerData = { pdbBase64: safeQueryPdb, residueCount: sequenceLength, meanPlddt,
    plddtSource: plddt?.source ?? null, residuePlddt: plddt?.scores ?? null };
  const viewerDataScript = `<script type="application/json" id="structure-viewer-data">${safeJson(queryViewerData)}</script>`;
  const queryViewerScript = threeDmolSource && assets.queryPdb ? `<script>${OLD_QUERY_VIEWER_SCRIPT}</script>` : `<script>(function(){var node=document.getElementById('structure-viewer-loading');if(node)node.textContent='Interactive structure viewer unavailable in this report runtime.'})();</script>`;
  const hasStructureReference = Object.values(assets.structureReferences).some((item) => Boolean(item.value));
  const alignmentViewerScript = threeDmolSource && assets.queryPdb && hasStructureReference ? `<script>${OLD_ALIGNMENT_VIEWER_SCRIPT}</script>` : "";
  const navigatorScript = assets.sequence && hasStructureReference ? STRUCTURE_SEQUENCE_NAVIGATOR_SCRIPT : "";
  const copyScript = `<script>(function(){var button=document.getElementById('copy-sequence');var box=document.getElementById('protein-sequence');if(button&&box)button.onclick=function(){if(navigator.clipboard){navigator.clipboard.writeText(box.value).then(function(){button.textContent='Copied'}).catch(function(){box.select()})}else box.select()}})();</script>`;
  const languageModelOutput = agentSubmission ?? report;
  const languageModelOutputHref = `data:application/json;base64,${b64(JSON.stringify(languageModelOutput, null, 2))}`;
  const languageModelOutputName = `${assets.targetId}_interpretation.json`;
  const reviewWarning = (report.predictionMode === "mock" ? '<div class="review-warning">The prediction run used simulated scores.</div>' : "") + (report.status === "no_candidates"
    ? '<div class="review-warning">No transferable GO candidates. No interpretation model was called.</div>'
    : "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline'; img-src data: blob:; worker-src blob:; connect-src data: blob:; base-uri 'none'; form-action 'none'">
<title>${htmlEscape(assets.targetId)} · Protein function report</title>
<style>${reportCss()}${EVIDENCE_SUMMARY_CSS}${FUNCTIONAL_INTERPRETATION_CSS}${DETAIL_CSS}</style>
<noscript><style>
.evidence-explorer .evidence-panel-stack,.evidence-explorer .evidence-visual[hidden],.go-aspect-panel[hidden]{display:block!important}
.evidence-explorer .evidence-visual+.evidence-visual{margin-top:24px}
.evidence-explorer .hit-selector-column{max-height:none;overflow:visible}
</style></noscript>
</head>
<body data-report-template="${claimSupportModel ? "jev-function-report.v5-evidence-layout" : report.functionalClaims ? "jev-function-report.v4-claims-layout" : "jev-function-report.v3-integrated-layout"}">
<a class="skip-link" href="#report-main">Skip To Report</a><div class="top-line"></div>
<div class="shell">
<header class="report-header">
  <div class="header-row"><div><div class="section-label">FARMER</div><h1>Protein Function Prediction Report</h1><div class="meta"><span>Target <code>${htmlEscape(assets.targetId)}</code></span><span>${htmlEscape(sequenceLength)} Amino Acids</span><span>${htmlEscape(protein.structure_available || assets.queryPdb ? "Sequence and structure" : "Sequence only")}</span><span>Evidence-linked interpretation</span></div><div class="header-actions"><a class="model-output-download" href="${htmlEscape(languageModelOutputHref)}" download="${htmlEscape(languageModelOutputName)}">Download interpretation JSON</a></div></div></div>
  ${reviewWarning}
</header>
<main id="report-main" class="report-flow">
<section class="card prediction-overview" aria-labelledby="prediction-summary-title">
  <div class="prediction-summary" aria-labelledby="prediction-summary-title"><div class="prediction-summary-head"><div><div class="section-label">Function Prediction</div><h2 id="prediction-summary-title">${htmlEscape(conclusionView.title)}</h2>${categoryBadge}${report.evidenceSummary ? "" : `<p class="prediction-subtitle">${htmlEscape(conclusionView.description)}</p>`}</div></div>${confidencePanel}</div>
  ${report.evidenceSummary ? renderEvidenceSummaryHtml(report.evidenceSummary, report.functionalClaims, landscape.aspects.flatMap(a => a.terms), assets.targetId) : ""}
  <div class="query-overview" aria-labelledby="query-overview-title"><div class="query-overview-head"><div class="section-label">Query Basis</div><h2 id="query-overview-title">Query Overview</h2></div><div class="protein-id">${htmlEscape(assets.targetId)}</div>${assets.queryPdb ? `<div id="structure-card" class="structure-viewer" data-viewer-style="${meanPlddt === null ? "3dmol-cartoon" : "3dmol-plddt-cartoon"}" data-viewer-interaction="residue-hover-click-local-detail" data-click-focus="all-atom-local-environment" data-focus-renderer="independent-atomic-overlay"><div class="viewer-head"><div><div class="section-label">3D Structure</div><h2>Interactive Structure View</h2></div><a class="structure-download" href="${htmlEscape(reportPdb)}" download="${htmlEscape(assets.targetId)}.pdb">Download PDB</a></div><div class="viewer-stage" id="structure-viewer-stage" role="img" aria-label="Interactive protein structure${plddt ? " colored by pLDDT confidence" : ""}"><div id="structure-viewer-loading" class="viewer-loading">Loading 3D structure</div><span class="structure-residue-hover-label" data-label-rendering="browser-text" data-residue-hover-label hidden aria-hidden="true"></span></div><div id="structure-viewer-selection" class="viewer-selection">Hover a residue to identify it and highlight its local structure · Click for selected-residue atoms and putative contacts · Drag to rotate</div><div class="local-environment-legend" aria-label="Local atomic environment legend"><span><i class="local-selected"></i>Selected residue · light ball-and-stick</span><span><i class="local-neighbor"></i>Putative contact residues only</span><span><i class="local-contact"></i>Distance-defined contact ≤3.5 Å</span></div><div class="viewer-controls"><button type="button" id="structure-viewer-reset">Reset View</button><button type="button" id="structure-viewer-spin" aria-pressed="false">Auto Rotate</button><button type="button" id="structure-viewer-fullscreen">Full Screen</button></div>${confidenceLegend}${viewerDataScript}</div>` : '<p class="muted">No matching structure file is available for display.</p>'}<div class="sequence-panel"><div class="sequence-head"><div><div class="section-label">Primary sequence</div><h2>${htmlEscape(assets.sequence ? `${assets.sequence.length} residues · sequence used by the evidence bundle` : "Sequence unavailable")}</h2></div>${assets.sequence ? '<button id="copy-sequence" type="button">Copy sequence</button>' : ""}</div><textarea id="protein-sequence" readonly>${htmlEscape(assets.sequence ?? "No matching FASTA file is available for display.")}</textarea></div></div>
</section>
${report.evidenceSummary ? `<details class="card evidence-detail-fold"><summary>Detailed evidence and functional interpretation</summary>` : ""}
${renderSequenceEvidenceBand(report, dossier, assets)}
${renderStructureEvidenceBand(report, dossier, assets)}
${renderPLMEvidenceBand(dossier)}
${report.functionalClaims ? renderFunctionalClaimsHtml(report.functionalClaims, new Map(landscape.aspects.flatMap(a => a.terms.map(t => [t.goId, t.termName] as const)))) : ""}
${report.evidenceSummary ? "</details>" : ""}
<section class="card go-predictions-card" aria-labelledby="go-title"><div class="section-head"><div><div class="section-label">Gene Ontology</div><h2 id="go-title">Top GO Predictions</h2></div><span class="muted">${htmlEscape(allTerms.length)} retained terms</span></div><div class="go-aspect-workspace" data-go-aspect-workspace><div class="go-aspect-tabs" role="tablist" aria-label="Gene Ontology aspect views">${goAspectTabs}</div><div class="go-aspect-panel-stack">${goAspectPanels}</div></div></section>
</main>
<footer class="report-footer"><p>Protein Function Prediction Report · ${htmlEscape(assets.targetId)}</p></footer>
</div>
${viewerScript}${queryViewerScript}${navigatorScript}${alignmentViewerScript}${renderEvidenceExplorerScript()}${renderGoAspectScript()}${renderGoTermFoldScript()}${copyScript}
</body>
</html>\n`;
}

export async function renderJevFunctionHtml(report: JsonObject, landscape: Landscape, dossier: JsonObject, assets: ReportAssets, threeDmolSource = ""): Promise<string> {
  return renderHtmlV5(report, landscape, dossier, assets, threeDmolSource);
}

export async function runJevFunctionReport(
  options: JevFunctionReportOptions,
  interpretClaims: typeof runFunctionalClaims = runFunctionalClaims,
): Promise<JsonObject> {
  if (options.mode !== undefined && options.mode !== "live") throw new Error("Unsupported report mode");
  const evidenceBundlePath = resolve(options.evidenceBundlePath);
  const jevOutputDir = resolve(options.jevOutputDir);
  const ontologyPath = resolve(options.ontologyPath);
  const outputDir = resolve(options.outputDir);
  if (outputDir === jevOutputDir) throw new Error("Report output must be separate from the prediction directory");
  if ((await readdir(jevOutputDir)).includes("prediction.lock")) throw new Error("Prediction is incomplete or still running");
  const [bundle, aggregation, ranked, jevManifest, ontology] = await Promise.all([
    readJson(evidenceBundlePath),
    readJson(join(jevOutputDir, "go_level_evidence_aggregation.json")),
    readJson(join(jevOutputDir, "go_level_ranked_predictions.json")),
    readJson(join(jevOutputDir, "run_manifest.json")),
    readJson(ontologyPath),
  ]);
  if (String(ranked.aggregationHash) !== String(aggregation.aggregationHash)) throw new Error("Jev ranked output and aggregation hash differ");
  if (String(jevManifest.aggregationHash) !== String(aggregation.aggregationHash)) throw new Error("Jev run manifest and aggregation hash differ");
  if (!Array.isArray(ranked.rows) || !Array.isArray(aggregation.cards)) throw new Error("Expected ranking rows and evidence cards");
  if (typeof aggregation.aggregationHash !== "string" || !aggregation.aggregationHash) throw new Error("Missing aggregation hash");
  if (jevManifest.status && !["complete", "completed", "no_candidates", "no_transferable_go"].includes(jevManifest.status))
    throw new Error(`Ranking did not complete: ${jevManifest.status}`);
  if (jevManifest.predictionHash && jevManifest.predictionHash !== hashCanonical(ranked.rows))
    throw new Error("Ranked predictions differ from the prediction manifest");
  if (aggregation.schemaVersion) {
    const { aggregationHash, ...content } = aggregation;
    if (aggregationHash !== "sha256:" + hashCanonical(content))
      throw new Error("Aggregation content differs from the recorded hash");
  }
  for (const [aspect, count] of Object.entries(jevManifest.aspectCounts ?? {})) {
    if (objects(ranked.rows).filter(row => row.aspect === aspect).length !== count)
      throw new Error("Incomplete ranking for " + aspect);
  }
  const rows = objects(ranked.rows);
  const cardById = new Map(objects(aggregation.cards).map(c => [c.goId, c]));
  if (rows.length !== ranked.rows.length || new Set(rows.map(row => row.goId)).size !== rows.length)
    throw new Error("Invalid or duplicate ranked row");
  for (const row of rows) {
    const card = cardById.get(row.goId);
    if (!card || !ASPECTS.includes(row.aspect) || card.aspect !== row.aspect || row.cardToken !== card.cardToken)
      throw new Error("Ranked candidate does not match its frozen card");
    if (!/^GO:\d{7}$/.test(row.goId) || !Number.isInteger(row.localRank) || row.localRank <= 0
        || !Number.isFinite(row.globalProbability ?? row.localProbability)) throw new Error("Malformed ranked row");
  }
  if (aggregation.ontology?.snapshotHash && aggregation.ontology.snapshotHash !== ontology.canonicalHash)
    throw new Error("Ontology canonical hash differs from the aggregation");
  if (jevManifest.status === "no_candidates" && rows.length) throw new Error("Inconsistent no-candidates result");
  const mode = rows.length ? "live" : "no_candidates";
  const preliminaryGoIds = new Set(rows.map((row) => String(row.goId ?? "")));
  const index = buildEvidenceIndex(bundle, aggregation, preliminaryGoIds);
  const rawEvidence = new Map<string, JsonObject>();
  for (const section of ["sequence_hits", "structure_hits", "uniprot_annotations", "pdb_annotations", "domain_segments", "negative_search_evidence", "intrinsic_evidence", "biolm_candidate_links", "biolm_donor_contexts"]) {
    for (const record of objects(bundle[section])) {
      const id = recordId(record);
      if (id && index.has(id)) rawEvidence.set(id, record);
      if (section === "biolm_donor_contexts") for (const annotation of objects(record.goEvidence)) {
        const annotationId = String(annotation.evidenceId ?? "");
        if (index.has(annotationId)) rawEvidence.set(annotationId, { ...annotation, donorAccession: record.canonicalAccession,
          donorName: record.proteinName, maxCosine: record.maxCosine, bioLMModels: record.bioLMModels, source: record.source });
      }
    }
  }
  const { landscape, rowByGoId, lockedGoIds } = makeLandscape(ranked, aggregation, ontology, index);
  if (rowByGoId.size !== lockedGoIds.size) throw new Error("Jev rows contain an inconsistent GO identity set");

  const sourceHashes = {
    evidenceBundle: await sha256File(evidenceBundlePath),
    aggregation: await sha256File(join(jevOutputDir, "go_level_evidence_aggregation.json")),
    ranked: await sha256File(join(jevOutputDir, "go_level_ranked_predictions.json")),
    jevManifest: await sha256File(join(jevOutputDir, "run_manifest.json")),
    ontology: await sha256File(ontologyPath),
  };
  for (const [name, expected, actual] of [
    ["Evidence bundle", jevManifest.evidenceBundleSha256, sourceHashes.evidenceBundle],
    ["Ontology", jevManifest.ontologySha256, sourceHashes.ontology],
  ] as const) {
    if (expected != null && String(expected).replace(/^sha256:/, "") !== actual)
      throw new Error(`${name} SHA-256 differs from the prediction manifest`);
  }
  // Leave the report directory reusable if credentials have not been set yet.
  if (rows.length && interpretClaims === runFunctionalClaims) validateReportTransport();
  await mkdir(outputDir, { recursive: true });
  if ((await readdir(outputDir)).length) throw new Error("Use an empty report output directory");
  const donorNames = await resolvePLMDonorNames(bundle, outputDir);
  const dossier = buildEvidenceDossier(bundle, landscape, index, donorNames);
  const lockedDir = join(outputDir, "locked_jev");
  await mkdir(lockedDir, { recursive: true });
  for (const file of ["go_level_evidence_aggregation.json", "go_level_ranked_predictions.json", "run_manifest.json"]) await copyFile(join(jevOutputDir, file), join(lockedDir, file));
  await copyFile(evidenceBundlePath, join(lockedDir, "evidence_bundle.json"));
  await copyFile(ontologyPath, join(lockedDir, "go_ontology_snapshot.json"));
  await writeJson(join(outputDir, "ontology_landscape.json"), landscape);
  await writeJson(join(outputDir, "evidence_dossier.json"), dossier);

  const interpret = async () => {
    if (mode === "no_candidates") return noCandidatesResult();
    return interpretClaims({
      outputDir, projectRoot: options.projectRoot, landscape, dossier, aggregation, evidence: index, rawEvidence,
      acceptedClaims: options.reviseClaimsFrom ? await readJson(options.reviseClaimsFrom) : undefined,
      acceptedClaimsPath: options.reviseClaimsFrom,
    });
  };
  let agentResult = await interpret();
  try {
    validateSubmission(agentResult.submission, landscape, index);
  } catch (error) {
    if (mode !== "live") throw error;
    // A completed submission can be revised once. Transport failures propagate.
    agentResult = await interpret();
    validateSubmission(agentResult.submission, landscape, index);
  }
  const report = enrichSubmission(agentResult.submission, landscape, sourceHashes, agentResult.audit);
  report.status = rows.length ? "completed" : "no_candidates";
  report.predictionMode = jevManifest.mode;
  if (report.functionalClaims && mode === "live") {
    report.evidenceSummary = await buildEvidenceSummary({ outputDir,
      caseId: String(bundle.protein?.protein_id ?? basename(outputDir)), claims: report.functionalClaims,
      dossier, evidence: index, rawEvidence });
    const block = renderEvidenceSummaryHtml(report.evidenceSummary, report.functionalClaims,
      landscape.aspects.flatMap(a => a.terms), String(bundle.protein?.protein_id ?? basename(outputDir)));
    await writeFile(join(outputDir, "evidence_summary.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><title>Evidence to function</title><style>body{margin:0;padding:24px;background:white;max-width:1280px}${EVIDENCE_SUMMARY_CSS}</style>${block}</html>`, "utf8");
  }
  const markdownText = (report.predictionMode === "mock" ? "> The ranking used simulated scores.\n\n" : "")
    + renderJevFunctionMarkdown(report, landscape);
  await writeJson(join(outputDir, "interpretation_agent_submission.json"), agentResult.submission);
  await writeJson(join(outputDir, "interpretation_agent_audit.json"), agentResult.audit);
  await writeJson(join(outputDir, "function_prediction_report.json"), report);
  await writeFile(join(outputDir, "function_prediction_report.md"), markdownText, "utf8");
  const assets = await prepareReportAssets(evidenceBundlePath, jevOutputDir, outputDir, dossier, options.projectRoot, !report.functionalClaims);
  let threeDmolSource = "";
  if (assets.queryPdb) {
    const asset = (filename: string) => readFile(join(options.projectRoot, "assets", filename), "utf8");
    threeDmolSource = "/*!\n" + await asset("3Dmol.LICENSE.txt") + "\n*/\n"
      + await asset("3Dmol-min.js.LICENSE.txt") + "\n" + await asset("3Dmol.min.js");
  }
  await writeJson(join(outputDir, "structure_visualization_manifest.json"), {
    schemaVersion: "jev-function-structure-visualization.v1",
    targetId: assets.targetId,
    queryStructurePath: assets.queryStructurePath,
    referenceStructurePath: assets.referenceStructurePath,
    referenceSuperposed: assets.referenceSuperposed,
    referenceHit: assets.referenceHit,
    structureReferences: Object.values(assets.structureReferences).map((item) => ({
      evidenceId: item.evidenceId,
      label: item.label,
      target: item.target,
      database: item.database,
      structurePath: item.path,
      coordinatesEmbedded: Boolean(item.value),
      superposed: item.superposed,
    })),
    note: "Coordinates are embedded for visualization only. They do not alter Jev aggregation, ranking, or evidence citations.",
  });
  const displayAssets: ReportAssets = { ...assets, queryConfidence: options.queryConfidence, targetId: options.displayName?.trim() || assets.targetId };
  const displayDossier = { ...dossier, direct: { ...dossier.direct }, donorPolicy: jevManifest.donorPolicy };
  const confidence = queryPlddt(displayAssets, dossier.protein);
  if (report.functionalClaims && mode === "live") {
    displayAssets.displayStructureHits = structureDisplayHits(dossier, assets, bundle,
      strings(report.evidenceSummary?.structure?.evidenceIds));
    // Apply the display cap after sorting the complete donor pool. The model dossier
    // has its own independent limits and is never modified by this view.
    displayDossier.direct.uniprot_annotations = bundle.uniprot_annotations;
    displayDossier.direct.pdb_annotations = bundle.pdb_annotations;
    displayDossier.direct.biolm_candidate_links = objects(bundle.biolm_candidate_links).filter(row => lockedGoIds.has(String(row.goId)));
    displayDossier.direct.biolm_donor_contexts = objects(bundle.biolm_donor_contexts).map(donor => ({
      ...donor, proteinName: usableDonorName(donor.proteinName, donor.canonicalAccession)
        || donorNames.get(canonicalAccession(donor.canonicalAccession)),
    }));
  }
  await writeFile(join(outputDir, "function_prediction_report.html"), renderHtmlV5(report, landscape, displayDossier, displayAssets, threeDmolSource, agentResult.submission, confidence), "utf8");
  if (report.functionalClaims && mode === "live") {
    const inputManifestPath = resolve(dirname(evidenceBundlePath), "..", "evidence_manifest.json");
    let inputBinding: JsonObject | null = null;
    let alignmentSha256: string | undefined;
    try {
      const inputManifest = await readJson(inputManifestPath);
      if (inputManifest.outputs?.sha256 === sourceHashes.evidenceBundle) {
        alignmentSha256 = inputManifest.outputs?.structureAlignmentsSha256;
      }
      if (inputManifest.bundle_sha256 === sourceHashes.evidenceBundle && inputManifest.target?.structure_sha256) {
        inputBinding = { manifestPath: inputManifestPath, manifestSha256: await sha256File(inputManifestPath),
          queryStructureSha256: inputManifest.target.structure_sha256, bundleSha256: inputManifest.bundle_sha256 };
      }
    } catch { /* Normalized input hashes in the bundle remain the default binding. */ }
    const sidecarPath = join(dirname(evidenceBundlePath), "structure_alignments.json");
    if (alignmentSha256 && existsSync(sidecarPath)) {
      const copy = join(lockedDir, "structure_alignments.json");
      await copyFile(sidecarPath, copy);
      if (await sha256File(copy) !== alignmentSha256) throw new Error("Structure alignment SHA-256 mismatch");
    }
    await writeJson(join(outputDir, "report_render_inputs.json"), {
      structureHitIds: displayAssets.displayStructureHits?.map(hit => hit.evidence_id),
      alignmentSha256, queryStructurePath: assets.queryStructurePath, sequence: assets.sequence,
      usePlddt: confidence !== null, queryConfidence: confidence,
      targetId: assets.targetId, inputBinding,
    });
    await renderReport(options.projectRoot, outputDir, options.displayName);
  }
  const displayManifest = report.functionalClaims && mode === "live"
    ? await readJson(join(outputDir, "report_display.json")) : null;
  const runManifest = {
    schemaVersion: "jev-function-report-run.v3",
    mode,
    requestedMode: "live", status: report.status,
    predictionMode: jevManifest.mode,
    model: mode === "live" ? `${CODEX_PROVIDER}/${CODEX_MODEL}` : null,
    transport: mode === "live" ? (process.env.FARMER_REPORT_TRANSPORT ?? "responses") : null,
    sourceJevOutputDir: jevOutputDir,
    sourceEvidenceBundle: evidenceBundlePath,
    sourceOntology: ontologyPath,
    lockedJevDir: lockedDir,
    aggregationHash: aggregation.aggregationHash,
    sourceHashes,
    landscapeTermCount: landscape.aspects.reduce((sum, aspect) => sum + aspect.termCount, 0),
    citedEvidenceCount: new Set([
      ...ASPECTS.flatMap((aspect) => {
        const interpretation = isObject(agentResult.submission.aspectInterpretations?.[aspect]) ? agentResult.submission.aspectInterpretations[aspect] : {};
        return [
          ...objects(interpretation.evidenceClaims).flatMap((item) => strings(item.evidenceIds)),
          ...objects(interpretation.alternatives).flatMap((item) => strings(item.evidenceIds)),
          ...objects(interpretation.conflicts).flatMap((item) => strings(item.evidenceIds)),
        ];
      }),
      ...(isObject(agentResult.submission.crossAspectSynthesis) ? [
        ...objects(agentResult.submission.crossAspectSynthesis.mechanisticClues).flatMap((item) => strings(item.evidenceIds)),
        ...objects(agentResult.submission.crossAspectSynthesis.evidenceClaims).flatMap((item) => strings(item.evidenceIds)),
        ...objects(agentResult.submission.crossAspectSynthesis.alternatives).flatMap((item) => strings(item.evidenceIds)),
        ...objects(agentResult.submission.crossAspectSynthesis.conflicts).flatMap((item) => strings(item.evidenceIds)),
      ] : []),
    ]).size,
    visualization: {
      htmlRenderer: report.functionalClaims && mode === "live" ? "jev-function-report.v7-detailed-evidence" : "jev-function-report.v3-integrated-layout",
      queryStructureEmbedded: Boolean(assets.queryPdb),
      referenceStructureEmbedded: displayManifest ? displayManifest.overlayAvailable : Boolean(assets.referencePdb),
      structureReferenceCount: displayManifest ? displayManifest.detailOverlays
        : Object.values(assets.structureReferences).filter((item) => Boolean(item.value)).length,
      staticAlignmentOverlay: displayManifest ? displayManifest.overlayPreviewAvailable : Boolean(assets.queryPdb && assets.referencePdb),
      fourModuleDisplay: displayManifest ? { manifest: "report_display.json", overlayAvailable: displayManifest.overlayAvailable,
        queryPreviewAvailable: displayManifest.queryPreviewAvailable, limitations: displayManifest.presentationLimitations } : null,
    },
    validation: { jevOutputUnchanged: true, noNewGoIds: true, citedEvidenceIdsValidated: true },
  };
  const finalHashes = {
    evidenceBundle: await sha256File(evidenceBundlePath),
    aggregation: await sha256File(join(jevOutputDir, "go_level_evidence_aggregation.json")),
    ranked: await sha256File(join(jevOutputDir, "go_level_ranked_predictions.json")),
    jevManifest: await sha256File(join(jevOutputDir, "run_manifest.json")),
    ontology: await sha256File(ontologyPath),
  };
  if (JSON.stringify(finalHashes) !== JSON.stringify(sourceHashes)) throw new Error("Frozen report inputs changed during generation");
  const workflowFiles = [
    ...["jev_function_report.ts", "functional_claims.ts", "evidence_summary.ts",
      "codex_runtime.ts", "pi_model.ts", "interpretation_labels.json", "interpretation_labels.ts", "report_terminology.ts",
      "integrated_structure_scripts.ts", "integrated_report_css.ts", "python/apply_pdb_transform.py",
      "python/superpose_pdb.py"].map(file => "src/reporting/" + file),
    "scripts/jev_function_report.ts", "scripts/report_responses_transport.py", "src/reporting/python/render_function_report.py",
    "src/reporting/python/report_geometry.py", "src/reporting/python/alphafold_archive.py",
    "src/reporting/python/pdb_backbone.py", "src/reporting/python/report_regions.py", "src/reporting/python/report_panels.py",
    "assets/function-report/detail.css", "assets/function-report/hit_viewer.js", "assets/function-report/report.css", "assets/function-report/ribbon_viewer.js",
    "assets/3Dmol.min.js", "assets/3Dmol.LICENSE.txt", "assets/3Dmol-min.js.LICENSE.txt",
    "skills/farmer-function-report/SKILL.md", "skills/farmer-function-report/references/report-presentation.md"];
  const workflowHashes: JsonObject = {};
  for (const path of workflowFiles) workflowHashes[path] = await sha256File(join(options.projectRoot, path));
  await writeJson(join(outputDir, "report_workflow_manifest.json"), {
    schemaVersion: "jev-report-workflow.v7", projectRoot: options.projectRoot, model: runManifest.model,
    files: workflowHashes, scientificInputs: sourceHashes,
  });
  await writeJson(join(outputDir, "run_manifest.json"), runManifest);
  return report;
}
