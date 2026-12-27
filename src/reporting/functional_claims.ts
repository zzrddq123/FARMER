import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { reportTerminology } from "./report_terminology.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { CODEX_MODEL, CODEX_PROVIDER, createAgentSession, DefaultResourceLoader,
  defineTool, getAgentDir, SessionManager, runCodexJson, reportReasoningEffort } from "./codex_runtime.js";
import { resolveDefaultCodexModel } from "./pi_model.js";

type Json = Record<string, any>;
const aspects = ["molecular_function", "biological_process", "cellular_component"];
const ids = (pattern: string, minItems = 0) => Type.Array(Type.String({ pattern }), { minItems, maxItems: 12, uniqueItems: true });
const claimSchema = Type.Object({
  id: Type.String({ pattern: "^claim_[a-z0-9_]+$" }),
  role: Type.Union(["primary", "supporting_clue", "context", "alternative", "not_retained"].map(x => Type.Literal(x))),
  statement: Type.String({ minLength: 12, maxLength: 600 }),
  goIds: ids("^GO:[0-9]{7}$", 1),
  evidenceIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 12, uniqueItems: true }),
  supportExplanation: Type.String({ minLength: 20, maxLength: 900 }),
  specificity: Type.Union(["family", "biological_process", "molecular_activity", "substrate_specific", "localization", "mechanism", "unresolved"].map(x => Type.Literal(x))),
  openQuestions: Type.Array(Type.String({ minLength: 8, maxLength: 500 }), { maxItems: 6 }),
}, { additionalProperties: false });

export const functionalClaimsSchema = Type.Object({
  displayTitle: Type.String({ minLength: 8, maxLength: 120 }),
  displayDescription: Type.String({ minLength: 30, maxLength: 360 }),
  statement: Type.String({ minLength: 20, maxLength: 600 }),
  resolution: Type.Union(["specific", "provisional_specific", "family_only", "broad", "unresolved"].map(x => Type.Literal(x))),
  claims: Type.Array(claimSchema, { maxItems: 12 }),
  candidateComparisons: Type.Array(Type.Object({
    goId: Type.String({ pattern: "^GO:[0-9]{7}$" }),
    disposition: Type.Union(["lead_branch", "auxiliary", "alternative", "not_adopted"].map(x => Type.Literal(x))),
    reason: Type.String({ minLength: 20, maxLength: 800 }),
  }, { additionalProperties: false }), { maxItems: 18 }),
  relationships: Type.Array(Type.Object({
    fromClaim: Type.String(), toClaim: Type.String(),
    relationship: Type.Union(["supports", "compatible_context", "hypothesized_mechanism", "unknown", "conflicts"].map(x => Type.Literal(x))),
    explanation: Type.String({ minLength: 20, maxLength: 700 }),
    evidenceIds: Type.Array(Type.String(), { maxItems: 10, uniqueItems: true }),
  }, { additionalProperties: false }), { maxItems: 12 }),
  openQuestions: Type.Array(Type.String({ minLength: 8, maxLength: 500 }), { maxItems: 10 }),
}, { additionalProperties: false });

export function leadingCandidates(terms: Map<string, Json>): Json[] {
  return aspects.flatMap(aspect => [...terms.values()].filter(t => t.aspect === aspect)
    .sort((a, b) => (a.globalRank ?? 1e6) - (b.globalRank ?? 1e6) || (a.localRank ?? 1e6) - (b.localRank ?? 1e6))
    .slice(0, 3).filter(t => Number(t.probability ?? 0) > 0));
}

/** Descriptive provenance only: never a calibrated confidence or a new GO score. */
export function assessClaimSources(value: Json, cards: Map<string, Json>, rawEvidence = new Map<string, any>()): Json {
  return { ...value, assessmentModel: "claim-source-support.v2", claims: value.claims.map((claim: Json) => {
    const sources = new Set<string>();
    const donors = new Set<string>();
    const codes = new Set<string>();
    for (const go of claim.goIds) {
      const card = cards.get(go);
      if (!card) continue;
      if (card.sequenceHitCount > 0) sources.add("sequence");
      if (card.structureHitCount > 0) sources.add("structure");
      if (card.biolmLinkCount > 0) sources.add("biolm");
      for (const code of Object.keys(card.evidenceCodeCounts ?? {})) if (code !== "MODEL") codes.add(code);
      for (const donor of card.donors ?? []) {
        const key = String(donor.donorKey ?? "");
        if (key.startsWith("candidate:") || !key) continue;
        const accession = key.startsWith("accession:") ? key.slice(10)
          : rawEvidence.get(key.replace(/^biolm:/, ""))?.canonicalAccession;
        donors.add(accession ? `accession:${accession}` : key);
      }
    }
    const retrievalSources = [...sources].sort();
    const pattern = sources.size >= 2 ? "multiple_retrieval_sources" : sources.size && donors.size > 1
      ? "multiple_donors_one_retrieval_source" : sources.size ? "single_retrieval_source" : "exploratory_annotation";
    const names: Record<string, string> = { sequence: "Sequence", structure: "Structure", biolm: "PLM" };
    const label = sources.size >= 2 ? `${retrievalSources.map(s => names[s]).join(" + ")} support`
      : sources.size ? `${names[retrievalSources[0]]} support from ${donors.size > 1 ? "multiple donors" : "a donor"}` : "Exploratory annotation clue";
    return { ...claim, sourceSupport: { pattern, label, retrievalSources, distinctDonorRecords: donors.size,
      evidenceCodes: [...codes].sort(), basis: "Frozen GO-card support; donor records are not independent experiments or a correctness probability." } };
  }) };
}

export function validateFunctionalClaims(value: Json, terms: Map<string, Json>, evidence: Map<string, any>, inspected?: Set<string>, evidenceByGo?: Map<string, Set<string>>, acceptedPrimaryGoIds?: Set<string>): void {
  if (!Check(functionalClaimsSchema, value)) throw new Error("Functional claims do not match the required schema");
  const claimIds = new Set<string>();
  for (const c of value.claims) {
    if (claimIds.has(c.id)) throw new Error(`Duplicate claim ID: ${c.id}`);
    claimIds.add(c.id);
    for (const id of c.goIds) if (!terms.has(id)) throw new Error(`Claim adds an unlocked GO: ${id}`);
    for (const id of c.evidenceIds) if (!evidence.has(id)) throw new Error(`Claim cites unknown evidence: ${id}`);
    if (c.role === "primary" && inspected && !c.evidenceIds.some((id: string) => inspected.has(id)))
      throw new Error(`Primary claim ${c.id} requires inspected evidence, not GO scores alone`);
    if (c.role === "primary" && evidenceByGo) for (const go of c.goIds) {
      if (!c.evidenceIds.some((id: string) => evidenceByGo.get(go)?.has(id)))
        throw new Error(`Primary claim ${c.id} has no GO-linked evidence for ${go}`);
    }
  }
  if (value.resolution !== "unresolved" && !value.claims.some((c: Json) => c.role === "primary"))
    throw new Error("A resolved report requires a primary functional claim");
  if (acceptedPrimaryGoIds) {
    const current = new Set<string>(value.claims.filter((c: Json) => c.role === "primary").flatMap((c: Json) => c.goIds));
    if (current.size !== acceptedPrimaryGoIds.size || [...current].some(id => !acceptedPrimaryGoIds.has(id)))
      throw new Error("Assessment revision must preserve the accepted primary GO direction");
  }
  const compared = new Set<string>();
  for (const comparison of value.candidateComparisons) {
    if (!terms.has(comparison.goId) || compared.has(comparison.goId)) throw new Error("Candidate comparison is unknown or duplicated");
    compared.add(comparison.goId);
  }
  for (const term of leadingCandidates(terms)) if (!compared.has(term.goId))
    throw new Error(`A leading Jev candidate was omitted from comparison: ${term.goId}`);
  for (const r of value.relationships) {
    if (!claimIds.has(r.fromClaim) || !claimIds.has(r.toClaim) || r.fromClaim === r.toClaim)
      throw new Error("Relationship references missing or identical claims");
    for (const id of r.evidenceIds) if (!evidence.has(id)) throw new Error(`Relationship cites unknown evidence: ${id}`);
    if (["supports", "conflicts"].includes(r.relationship) && !r.evidenceIds.length)
      throw new Error("An evidence-bearing claim relationship needs citations");
  }
  for (const id of new Set(JSON.stringify(value).match(/GO:[0-9]{7}/g) ?? []))
    if (!terms.has(id)) throw new Error(`Claim text adds an unlocked GO: ${id}`);
}

/** Keep the established renderer's evidence panels without forcing aspect synthesis. */
export function claimsToSubmission(value: Json, terms: Map<string, Json>): Json {
  const active = value.claims.filter((c: Json) => !["alternative", "not_retained"].includes(c.role));
  const alternatives = value.claims.filter((c: Json) => c.role === "alternative").map((c: Json) => ({
    label: c.statement, rationale: c.supportExplanation, evidenceIds: c.evidenceIds, relatedGoIds: c.goIds,
  }));
  const aspectInterpretations = Object.fromEntries(aspects.map(aspect => {
    const cs = active.filter((c: Json) => c.goIds.some((id: string) => terms.get(id)?.aspect === aspect));
    return [aspect, {
      statement: cs.map((c: Json) => c.statement).join(" ").slice(0, 600)
        || "No aspect-specific claim is needed for the primary interpretation; the original GO predictions remain available.",
      supportingGoTerms: [...new Set<string>(cs.flatMap((c: Json) => c.goIds).filter((id: string) => terms.get(id)?.aspect === aspect))]
        .map(id => ({ goId: id, role: cs.some((c: Json) => c.role === "primary" && c.goIds.includes(id)) ? "lead" : "context",
          rationale: cs.find((c: Json) => c.goIds.includes(id)).supportExplanation })),
      evidenceClaims: cs.map((c: Json) => ({ claim: c.statement, evidenceIds: c.evidenceIds, modalities: ["claim-linked donor evidence"] })),
      alternatives: alternatives.filter((c: Json) => c.relatedGoIds.some((id: string) => terms.get(id)?.aspect === aspect)),
      conflicts: [], limitations: [...new Set(cs.flatMap((c: Json) => c.openQuestions ?? c.limitations ?? []))].slice(0, 12),
    }];
  }));
  return { displayTitle: value.displayTitle, displayDescription: value.displayDescription,
    statement: value.statement, resolution: value.resolution,
    ...(value.assessmentModel ? {} : { confidence: value.confidence }),
    functionalClaims: value, aspectInterpretations,
    crossAspectSynthesis: { statement: value.statement, mechanisticClues: [],
      evidenceClaims: active.map((c: Json) => ({ claim: c.statement, evidenceIds: c.evidenceIds, modalities: ["claim-linked donor evidence"] })),
      alternatives, conflicts: [], limitations: value.openQuestions ?? value.limitations ?? [] } };
}

function compact(value: any): any {
  if (Array.isArray(value)) return value.slice(0, 40).map(compact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !["query_aligned", "target_aligned", "_target_sequence", "structured_xrefs", "field_provenance"].includes(k))
    .map(([k, v]) => [k, compact(v)]));
  return typeof value === "string" ? value.slice(0, 2200) : value;
}

function termOverview(t: Json): Json {
  return { goId: t.goId, termName: t.termName, aspect: t.aspect, localRank: t.localRank,
    globalRank: t.globalRank, probability: t.probability, ontologyDepth: t.ontologyDepth,
    parentsInPrediction: t.parentsInPrediction, childrenInPrediction: t.childrenInPrediction,
    evidenceSummary: t.evidenceSummary };
}

export async function runFunctionalClaims(options: {
  outputDir: string; projectRoot: string; landscape: Json; dossier: Json; aggregation: Json;
  evidence: Map<string, any>; rawEvidence?: Map<string, any>;
  acceptedClaims?: Json; acceptedClaimsPath?: string;
}): Promise<{ submission: Json; audit: Json }> {
  const skillPath = join(options.projectRoot, "skills", "farmer-function-report", "SKILL.md");
  const skill = await readFile(skillPath, "utf8");
  const terms = new Map<string, Json>(options.landscape.aspects.flatMap((a: Json) => a.terms.map((t: Json) => [t.goId, t])));
  const cards = new Map<string, Json>(options.aggregation.cards.map((c: Json) => [c.goId, c]));
  const acceptedClaims = options.acceptedClaims && reportTerminology(options.acceptedClaims);
  const acceptedPrimaryGoIds = acceptedClaims
    ? new Set<string>(acceptedClaims.claims.filter((c: Json) => c.role === "primary").flatMap((c: Json) => c.goIds)) : undefined;
  const evidenceByGo = new Map<string, Set<string>>();
  for (const [go, card] of cards) {
    const accessions = new Set(card.donors.filter((d: Json) => String(d.donorKey).startsWith("accession:")).map((d: Json) => d.donorKey.slice(10)));
    const ids = new Set<string>(card.evidenceIds);
    for (const [id, ref] of options.evidence) {
      const record = options.rawEvidence?.get(id) ?? ref.payload;
      if (accessions.has(record?.accession) || record?.goId === go || record?.go_id === go) ids.add(id);
    }
    evidenceByGo.set(go, ids);
  }
  const inspected = new Set<string>();
  const inspectionLog: Json[] = [];
  let candidate: Json | undefined;
  let reads = 0;
  const getEvidence = (id: string) => options.rawEvidence?.get(id) ?? options.evidence.get(id)?.payload;
  const inspect = (kind: string, ids: string[], records: unknown) => {
    if (++reads > 8) throw new Error("Inspection budget exhausted; submit claims using inspected records");
    inspectionLog.push({ kind, ids });
    return { content: [{ type: "text" as const, text: JSON.stringify(compact(records)) }], details: { count: ids.length } };
  };
  const tools = [
    defineTool({ name: "inspect_go_branch", label: "Inspect a frozen GO branch", description: "Read ranked GO hypotheses; no score modification.",
      parameters: Type.Object({ aspect: Type.String(), limit: Type.Integer({ minimum: 1, maximum: 40 }) }, { additionalProperties: false }),
      async execute(_id, p) { const a = options.landscape.aspects.find((a: Json) => a.aspect === p.aspect);
        return inspect("branch", [p.aspect], (a?.terms ?? []).slice().sort((x: Json, y: Json) => (x.globalRank ?? 1e6) - (y.globalRank ?? 1e6) || x.localRank-y.localRank).slice(0, p.limit).map(termOverview)); } }),
    defineTool({ name: "inspect_go_term", label: "Inspect GO donor support", description: "Read up to four frozen GO cards with donor identities, annotations, and exact evidence IDs.",
      parameters: Type.Object({ goIds: ids("^GO:[0-9]{7}$", 1) }, { additionalProperties: false }),
      async execute(_id, p) { if (p.goIds.length > 4) throw new Error("Inspect at most four GO cards per request");
        return inspect("go_term", p.goIds, p.goIds.map(id => {
          if (!terms.has(id)) throw new Error(`Unknown GO: ${id}`);
          const c = cards.get(id)!;
          const accessions = c.donors.filter((d: Json) => String(d.donorKey).startsWith("accession:")).map((d: Json) => d.donorKey.slice(10));
          const refs = [...options.evidence.values()].filter((r: Json) => accessions.includes(r.payload?.accession)).map((r: Json) => r.evidenceId);
          return { term: termOverview(terms.get(id)!), card: c, donorRawEvidenceIds: refs };
        })); } }),
    defineTool({ name: "inspect_evidence", label: "Read exact frozen evidence", description: "Read up to eight raw donor records and preserve provenance. Required before submitting a primary claim.",
      parameters: Type.Object({ evidenceIds: Type.Array(Type.String(), { minItems: 1, maxItems: 8, uniqueItems: true }) }, { additionalProperties: false }),
      async execute(_id, p) { const records = p.evidenceIds.map(id => {
          if (!options.evidence.has(id)) throw new Error(`Unknown evidence: ${id}`);
          return { evidenceId: id, record: getEvidence(id) };
        });
        const result = inspect("evidence", p.evidenceIds, records);
        for (const id of p.evidenceIds) inspected.add(id);
        return result;
      } }),
    defineTool({ name: "submit_functional_claims", label: "Submit traceable functional claims", description: "Submit primary function, separate clues/context, alternatives, and explicit claim relationships.",
      parameters: functionalClaimsSchema, async execute(_id, p) {
        validateFunctionalClaims(p as Json, terms, options.evidence, inspected, evidenceByGo, acceptedPrimaryGoIds); candidate = p as Json;
        return { content: [{ type: "text" as const, text: "Claims received for independent semantic review." }], details: {}, terminate: true };
      } }),
  ];
  const system = `${skill}\nUse only the frozen inputs and the allowlisted read tools. At most eight inspection calls are available. Do not add GO predictions. Submit using submit_functional_claims.`;
  const loader = new DefaultResourceLoader({ cwd: options.projectRoot, agentDir: getAgentDir(), noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPromptOverride: () => system, appendSystemPromptOverride: () => [] });
  await loader.reload();
  const { modelRuntime, model } = await resolveDefaultCodexModel();
  const { session } = await createAgentSession({ cwd: options.projectRoot, modelRuntime, model,
    resourceLoader: loader, tools: tools.map(t => t.name), customTools: tools, thinkingLevel: reportReasoningEffort(),
    sessionManager: SessionManager.create(options.projectRoot, join(options.outputDir, "pi_sessions", "functional_claims")) });
  const overview = options.landscape.aspects.map((a: Json) => ({ aspect: a.aspect, total: a.termCount,
    terms: a.terms.slice().sort((x: Json, y: Json) => (x.globalRank ?? 1e6)-(y.globalRank ?? 1e6) || x.localRank-y.localRank).slice(0, 10).map(termOverview) }));
  const reviewSchema = { type: "object", properties: {
    passed: { type: "boolean" }, issues: { type: "array", maxItems: 10, items: { type: "string" } },
    rationale: { type: "string" } }, required: ["passed", "issues", "rationale"], additionalProperties: false };
  const reviews: Json[] = [];
  let reviewUsage = { input: 0, output: 0, totalTokens: 0 };
  try {
    await session.prompt(`Explain how the frozen evidence leads to the reported functional direction. Read the overview, inspect relevant donor records, and write connected observations, analysis and biological judgment. In each supportExplanation, name the informative donor and annotation, state the query match with its correct scope, and explain its contribution to the claim. Compare material candidates using query-to-donor relevance and annotation quality. Account for every requiredLeadingCandidate in candidateComparisons. Express the supported biological level directly; put focused substrate, mechanism, partner and localization questions in openQuestions. Keep provenance details in structured fields and avoid repeating generic cautions or defensive contrasts in the prose. Several functions or contexts may coexist. Use relationship labels that reflect the supplied evidence and leave out an overall confidence grade. If acceptedPrimaryGoIds are supplied, refine the detailed reasoning around those accepted primary directions. Preserve any supplied acceptedSummary title and description, and use acceptedClaimDraft as the scope of this editorial revision.\n${JSON.stringify({ overview, requiredLeadingCandidates: leadingCandidates(terms).map(termOverview), protein: options.dossier.protein,
      acceptedPrimaryGoIds: acceptedPrimaryGoIds ? [...acceptedPrimaryGoIds] : undefined,
      acceptedSummary: acceptedClaims ? { displayTitle: acceptedClaims.displayTitle, displayDescription: acceptedClaims.displayDescription } : undefined,
      acceptedClaimDraft: acceptedClaims?.claims.map((c: Json) => ({ id: c.id, role: c.role, statement: c.statement, goIds: c.goIds, evidenceIds: c.evidenceIds })),
      sequenceSearchSummary: options.dossier.direct?.sequence_hits?.map((h: Json) => ({ evidenceId: h.evidence_id, accession: h.accession, description: h.description, identity: h.percent_identity, queryCoverage: h.query_coverage })),
      negativeSearch: options.dossier.direct?.negative_search_evidence, limitations: options.dossier.limitations })}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!candidate) throw new Error("Report agent did not submit functional claims");
      validateFunctionalClaims(candidate, terms, options.evidence, inspected, evidenceByGo, acceptedPrimaryGoIds);
      await writeFile(join(options.outputDir, `functional_claims_draft_${attempt + 1}.json`), JSON.stringify(candidate, null, 2));
      const cited = [...new Set<string>([...candidate.claims.flatMap((c: Json) => c.evidenceIds), ...candidate.relationships.flatMap((r: Json) => r.evidenceIds)])];
      const reviewCardIds = [...new Set<string>([
        ...leadingCandidates(terms).map(t => t.goId),
        ...candidate.claims.flatMap((c: Json) => c.goIds),
        ...candidate.candidateComparisons.map((c: Json) => c.goId),
      ])];
      const reviewCards = reviewCardIds.map(id => cards.get(id)).filter(Boolean);
      await writeFile(join(options.outputDir, `functional_claims_review_context_${attempt + 1}.json`), JSON.stringify({ citedEvidenceIds: cited, inspectedEvidenceIds: [...inspected], cards: reviewCards }, null, 2));
      const review = await runCodexJson(`Review the functional interpretation against the frozen records and GO cards. Check that observations, query-to-donor relevance, candidate comparisons and the resulting biological scope form a coherent evidence-to-conclusion chain. Verify named donors, numerical denominators, annotation codes, specificity and relationships. Material errors include invented facts, donor experiments presented as query experiments, unsupported substrate or complex assignments, omitted leading candidates, and causal links asserted from co-occurring annotations alone. Source correlation and embedding similarity must be interpreted accurately. Several biological clues may coexist; a process-level interpretation can stand while its mechanism remains a follow-up question. Judge the scientific content rather than requiring cautionary boilerplate, repeated disclaimers or an overall confidence grade. Accept affirmative prose when its scope matches the evidence. When identifying an issue, name the concrete unsupported statement and evidence discrepancy so the author can correct that passage. Return passed=true when there is no material support error.\nREPORT_CASE: ${options.dossier.protein?.protein_id}\nCLAIMS:\n${JSON.stringify(candidate)}\nCITED RECORDS:\n${JSON.stringify(cited.map(id => ({ evidenceId: id, record: compact(getEvidence(id)) })))}\nINSPECTED RECORDS (read by the author; not necessarily all cited):\n${JSON.stringify([...inspected].filter(id => !cited.includes(id)).map(id => ({ evidenceId: id, record: compact(getEvidence(id)) })))}\nFROZEN GO CARDS (include donor identities, linked annotations, and evidence codes):\n${JSON.stringify(reviewCards.map(compact))}\nLEADING CANDIDATES AND SUPPORT:\n${JSON.stringify(leadingCandidates(terms).map(termOverview))}\nLOCKED CLAIM TERMS:\n${JSON.stringify([...new Set<string>(candidate.claims.flatMap((c: Json) => c.goIds))].map(id => termOverview(terms.get(id)!)))}`, reviewSchema);
      reviewUsage.input += review.usage.input; reviewUsage.output += review.usage.output; reviewUsage.totalTokens += review.usage.totalTokens;
      reviews.push(review.value);
      await writeFile(join(options.outputDir, "functional_claims_review.json"), JSON.stringify(reviews, null, 2));
      if (review.value.passed && review.value.issues.length === 0) break;
      if (attempt === 1) throw new Error("Functional report failed semantic review after one revision");
      candidate = undefined;
      await session.prompt(`Correct the identified factual or inferential errors using the frozen evidence. Retain the connected evidence-to-conclusion explanation, state the supported functional scope directly, and place specific follow-up questions in openQuestions. Preserve the accepted primary direction and any supplied accepted summary.\n${JSON.stringify(review.value)}`);
    }
    const stats = session.getSessionStats();
    const audit = { mode: "live", interpretationMethod: "functional-claims.v2", supportAssessment: "deterministic source provenance; no overall confidence grade", modelProvider: CODEX_PROVIDER,
      acceptedPrimaryGoIds: acceptedPrimaryGoIds ? [...acceptedPrimaryGoIds] : null,
      acceptedClaimsPath: options.acceptedClaimsPath ?? null,
      acceptedClaimsSha256: options.acceptedClaimsPath ? createHash("sha256").update(await readFile(options.acceptedClaimsPath)).digest("hex") : null,
      modelId: CODEX_MODEL, skillPath, skillSha256: createHash("sha256").update(skill).digest("hex"),
      thinkingLevel: reportReasoningEffort() ?? null, inspectionLog, inspectedEvidenceIds: [...inspected], reviews,
      stats: { toolCalls: stats.toolCalls, inputTokens: stats.tokens.input, outputTokens: stats.tokens.output,
        totalTokens: stats.tokens.total, reviewerUsage: reviewUsage } };
    const assessed = assessClaimSources(reportTerminology(candidate!), cards, options.rawEvidence);
    await writeFile(join(options.outputDir, "functional_claims_model_submission.json"), JSON.stringify(candidate, null, 2));
    await writeFile(join(options.outputDir, "functional_claims.json"), JSON.stringify(assessed, null, 2));
    await writeFile(join(options.outputDir, "functional_claims_audit.json"), JSON.stringify(audit, null, 2));
    return { submission: claimsToSubmission(assessed, terms), audit };
  } finally { session.dispose(); }
}

const escape = (x: unknown) => String(x ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const FUNCTIONAL_INTERPRETATION_CSS = `
.narrative-interpretation{min-width:0;overflow-wrap:anywhere}
.narrative-interpretation .interpretation-reasoning{margin:24px 0}
.narrative-interpretation .interpretation-reasoning h3{font-size:17px;line-height:1.5;color:#405c70;margin:0 0 10px}
.narrative-interpretation .interpretation-reasoning p{font-size:15px;line-height:1.8;color:#334c5e;max-width:105ch;margin:10px 0}
.narrative-interpretation .detail-group{padding:16px 0;border-top:1px solid #e1e7ed}
.narrative-interpretation summary{font-size:14px;font-weight:600;color:#456075;cursor:pointer}
.narrative-interpretation .interpretation-table-scroll{overflow-x:auto;margin-top:14px}
.narrative-interpretation table{width:100%;border-collapse:collapse;min-width:650px;font-size:13px;line-height:1.65}
.narrative-interpretation th,.narrative-interpretation td{padding:12px 14px;text-align:left;vertical-align:top;border-bottom:1px solid #e8edf1}
.narrative-interpretation th{background:#f4f7fa;color:#526b7d}
.narrative-interpretation td:first-child{width:27%;font-weight:600}
.narrative-interpretation td:nth-child(2){width:17%;color:#7c6195}
.narrative-interpretation .priority-questions li{font-size:14px;line-height:1.7;padding:7px 0}
`;

const comparisonRoles: Record<string, string> = {
  lead_branch: "Main direction", auxiliary: "Additional clue / context",
  alternative: "Other candidate", not_adopted: "Not selected",
};

/** Keep the evidence references machine-readable without repeating source lists in the narrative. */
export function renderFunctionalClaimsHtml(value: Json, terms?: Map<string, string>): string {
  const claims: Json[] = value.claims;
  const relationships: Json[] = value.relationships ?? [];
  const primary = claims.filter(c => c.role === "primary");
  const context = claims.filter(c => c.role === "supporting_clue" || c.role === "context");
  const alternatives = claims.filter(c => c.role === "alternative" || c.role === "not_retained");
  const alternativeIds = new Set(alternatives.map(c => c.id));
  const evidence = (c: Json) => `data-evidence-ids="${escape(JSON.stringify(c.evidenceIds ?? []))}"`;
  const paragraphs = (group: Json[]) => group.map(c =>
    `<div data-claim-id="${escape(c.id)}" data-go-ids="${escape(JSON.stringify(c.goIds))}" ${evidence(c)}>` +
    `<p><strong>${escape(c.statement)}</strong></p><p>${escape(c.supportExplanation)}</p></div>`).join("");
  const reasoning = (heading: string, body: string) => body
    ? `<div class="interpretation-reasoning"><h3>${heading}</h3>${body}</div>` : "";

  // Keep a qualification next to the interpretation it qualifies. Relationships involving
  // an alternative belong with that alternative inside the candidate comparison.
  let support = "", limits = "", comparisons = "";
  for (const r of relationships) {
    const paragraph = `<p data-from-claim="${escape(r.fromClaim)}" data-to-claim="${escape(r.toClaim)}" ${evidence(r)}>${escape(r.explanation)}</p>`;
    if (alternativeIds.has(r.fromClaim) || alternativeIds.has(r.toClaim)) comparisons += paragraph;
    else if (r.relationship === "supports" || r.relationship === "compatible_context") support += paragraph;
    else limits += paragraph;
  }
  const main = primary.length ? paragraphs(primary) : `<p>${escape(value.statement)}</p>`;
  const narrative = reasoning("Evidence and functional judgment", main + (context.length ? "" : support))
    + reasoning("Supporting clues and cellular context", paragraphs(context) + (context.length ? support : ""))
    + reasoning("Scope and limitations", limits);
  const otherCandidates = reasoning("Alternative interpretations", paragraphs(alternatives.filter(c => c.role === "alternative")))
    + reasoning("Candidates set aside", paragraphs(alternatives.filter(c => c.role === "not_retained")))
    + reasoning("Comparison with the main interpretation", comparisons);
  const rows = (value.candidateComparisons ?? []).map((item: Json) =>
    `<tr data-go-id="${escape(item.goId)}"><td>${escape(terms?.get(item.goId) || item.goId)}</td>` +
    `<td>${escape(comparisonRoles[item.disposition] ?? item.disposition)}</td><td>${escape(item.reason)}</td></tr>`).join("");
  const table = rows ? `<div class="interpretation-table-scroll" role="region" aria-label="GO candidate comparison" tabindex="0">
    <table><thead><tr><th scope="col">GO candidate</th><th scope="col">Role in the report</th><th scope="col">Evidence and judgment</th></tr></thead>
    <tbody>${rows}</tbody></table></div>` : "";
  const questions = [...new Set<string>(value.openQuestions ?? value.limitations ?? [])].slice(0, 3);
  return `<section class="card functional-claims narrative-interpretation" data-interpretation-method="${value.assessmentModel ? "functional-claims.v2" : "functional-claims.v1"}">
    <h2>Functional interpretation</h2><div class="interpretation-narrative">${narrative}</div>
    ${otherCandidates || table ? `<details class="detail-group interpretation-comparisons"><summary>How the GO candidates contribute to the interpretation</summary>${otherCandidates}${table}</details>` : ""}
    ${questions.length ? `<details class="detail-group priority-questions"><summary>Priority follow-up questions</summary><ol>${questions.map(q => `<li>${escape(q)}</li>`).join("")}</ol></details>` : ""}
  </section>`;
}

export function functionalClaimsMarkdown(value: Json): string {
  return ["## Functional claims", "", ...value.claims.flatMap((c: Json) => [
    `### ${c.role.replaceAll("_", " ")}: ${c.statement}`, "", c.supportExplanation, "",
    `GO: ${c.goIds.join(", ")}`, `Evidence: ${c.evidenceIds.join(", ")}`, ...(c.sourceSupport ? [`Evidence sources: ${c.sourceSupport.label}; ${c.sourceSupport.distinctDonorRecords} donor records.`, `Specificity: ${c.specificity}.`] : []),
    ...(c.openQuestions ?? c.limitations ?? []).map((x: string) => `- Open question: ${x}`), ""]), "## Relationships between claims", "",
    ...value.relationships.map((r: Json) => `- ${r.relationship}: ${r.explanation}`), "", "## Leading-candidate comparison", "",
    ...value.candidateComparisons.map((c: Json) => `- ${c.goId} (${c.disposition}): ${c.reason}`), "",
    "## Open questions", "", ...(value.openQuestions ?? value.limitations ?? []).map((x: string) => `- ${x}`), ""].join("\n");
}
