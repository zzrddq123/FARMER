import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { reportTerminology } from "./report_terminology.js";
import { CODEX_MODEL, runCodexJson } from "./codex_runtime.js";

type Json = Record<string, any>;
const channels = ["sequence", "structure", "biolm"];
const cardSchema = { type: "object", properties: {
  finding: { type: "string", minLength: 15, maxLength: 160 },
  contribution: { type: "string", minLength: 15, maxLength: 120 },
  evidenceIds: { type: "array", minItems: 1, maxItems: 5, items: { type: "string" } },
}, required: ["finding", "contribution", "evidenceIds"], additionalProperties: false };
const schema = { type: "object", properties: Object.fromEntries(channels.map(k => [k, cardSchema])),
  required: channels, additionalProperties: false };

function compact(value: any): any {
  if (Array.isArray(value)) return value.slice(0, 30).map(compact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !["query_aligned", "target_aligned", "_target_sequence", "structured_xrefs", "field_provenance"].includes(k))
    .map(([k, v]) => [k, compact(v)]));
  return typeof value === "string" ? value.slice(0, 1100) : value;
}

export function validateEvidenceSummary(value: Json, evidence: Map<string, any>, structureUnavailable = false): void {
  for (const channel of channels) {
    const c = value[channel];
    if (!c || typeof c.finding !== "string" || c.finding.length > 160 || typeof c.contribution !== "string" || c.contribution.length > 120)
      throw new Error(`Invalid concise evidence card: ${channel}`);
    const mayOmitIds = channel === "structure" && structureUnavailable;
    if (!Array.isArray(c.evidenceIds) || (!c.evidenceIds.length && !mayOmitIds) || new Set(c.evidenceIds).size !== c.evidenceIds.length || c.evidenceIds.some((id: string) => !evidence.has(id)))
      throw new Error(`Concise evidence card cites missing evidence: ${channel}`);
  }
}

export async function buildEvidenceSummary(options: {
  outputDir: string; caseId: string; claims: Json; dossier: Json; evidence: Map<string, any>; rawEvidence: Map<string, any>;
}): Promise<Json> {
  const hash = createHash("sha256").update(JSON.stringify(options.claims)).digest("hex");
  const structureUnavailable = options.dossier.protein?.structure_available === false
    && !(options.dossier.direct?.structure_hits ?? []).length;
  const outputSchema = structureUnavailable ? {
    ...schema,
    properties: { ...schema.properties, structure: {
      ...cardSchema, properties: { ...cardSchema.properties,
        evidenceIds: { ...cardSchema.properties.evidenceIds, minItems: 0 } },
    } },
  } : schema;
  try {
    const cached = JSON.parse(await readFile(join(options.outputDir, "evidence_summary.json"), "utf8"));
    if (cached.schemaVersion === "jev-evidence-summary.v2" && cached.sourceClaimsSha256 === hash) { validateEvidenceSummary(cached, options.evidence, structureUnavailable); return reportTerminology(cached); }
  } catch { /* A new or changed interpretation needs a new concise display. */ }
  const active = options.claims.claims.filter((c: Json) => ["primary", "supporting_clue", "context"].includes(c.role));
  const cited = new Set<string>(active.flatMap((c: Json) => c.evidenceIds));
  const direct = options.dossier.direct ?? {};
  const seq = direct.sequence_hits ?? [];
  for (const h of seq.slice(0, 2)) {
    if (h.evidence_id) cited.add(h.evidence_id);
    if (options.evidence.has(`ANN-UP-${h.accession}`)) cited.add(`ANN-UP-${h.accession}`);
  }
  // Include uninformative structural neighbors in the display context.
  // A family match is still a real record even when the function claim cites
  // PLM evidence instead; its ID is needed by the structure summary card.
  for (const h of (direct.structure_hits ?? []).slice(0, 2)) {
    if (h.evidence_id) cited.add(h.evidence_id);
    if (options.evidence.has(`ANN-UP-${h.accession}`)) cited.add(`ANN-UP-${h.accession}`);
  }
  for (const n of direct.negative_search_evidence ?? []) if (n.evidence_id) cited.add(n.evidence_id);
  const context = { caseId: options.caseId, acceptedTitle: options.claims.displayTitle,
    acceptedStatement: options.claims.statement, functionalClues: active,
    structureInput: { available: options.dossier.protein?.structure_available,
      retainedHitCount: (direct.structure_hits ?? []).length },
    records: [...cited].map(id => ({ evidenceId: id, record: compact(options.rawEvidence.get(id) ?? options.evidence.get(id)?.payload) })) };
  const instruction = `Create a screenshot-ready evidence-to-function summary for an existing protein report. This is concise presentation, not a new functional interpretation. Return exactly three cards covering sequence, structure and protein language model (PLM) evidence. Use PLM in reader-facing text. Preserve the supplied JSON keys and evidence IDs. Each card has a short finding (one or two representative hit names/accessions plus its informative annotation, or the absence of useful hits), and a short contribution explaining how it supports or delimits the biological conclusion. Use English and short direct sentences within the character limits. Do not say "accepted title", "pipeline", "query transfer", "donor-linked direction" or other implementation wording in the cards. Do not repeat generic caveats about experimental validation, subunit identity or mechanisms; detailed limits remain in the expandable report. Do not list papers, references, alternatives, confidence grades, or all GO labels. Cite exact evidence IDs separately, not in the prose. If sequence hits lack functional annotations, say so. If PLM supplies only localization context, state that positive contextual contribution. Keep detailed limitations in the report; do not add negative filler such as "it does not support" to the display. Never make an uninformative modality appear supportive of the main function. Preserve local-versus-full structural scope and prioritize the functional annotation over a list of alignment statistics. Do not treat similarity as a correctness probability. Do not change the accepted title or add a mechanism.`;
  const call = async (prompt: string, outputSchema: object) => {
    try { return await runCodexJson(prompt, outputSchema); }
    catch (error) {
      if (!/HTTP (?:429|502|503|504)/.test(String(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
      return runCodexJson(prompt, outputSchema);
    }
  };
  let feedback = "";
  const reviews: Json[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const absenceInstruction = structureUnavailable
      ? "The frozen query metadata records that no query structure is supplied and no structural hit is retained. Describe that input state in the structure card and use evidenceIds: [] for that card."
      : "";
    const result = await call(`${instruction}\n${absenceInstruction}\n${feedback}\nFROZEN INPUT:\n${JSON.stringify(context)}`, outputSchema);
    await writeFile(join(options.outputDir, `evidence_summary_draft_${attempt + 1}.json`), JSON.stringify(result.value, null, 2));
    try {
      validateEvidenceSummary(result.value, options.evidence, structureUnavailable);
    } catch (error) {
      if (attempt === 1) throw error;
      feedback = `Correct the invalid evidence IDs or card lengths: ${String(error)}. Copy exact evidenceId values from the supplied records, without appended explanation. Available record IDs: ${JSON.stringify(context.records.map(record => record.evidenceId))}`;
      continue;
    }
    const review = await call(`Check only whether these three short cards faithfully summarize the supplied existing interpretation and records. Flag invented hit/annotation facts, a modality credited with a function absent from its evidence, missing local-structure scope, or a new functional conclusion. Do not demand a comprehensive report or more prose. Return passed=true when the display is faithful.\nCASE: ${options.caseId}\nCARDS:\n${JSON.stringify(result.value)}\nINPUT:\n${JSON.stringify(context)}`,
      { type: "object", properties: { passed: { type: "boolean" }, issues: { type: "array", items: { type: "string" } } }, required: ["passed", "issues"], additionalProperties: false });
    reviews.push(review.value);
    if (review.value.passed && review.value.issues.length === 0) {
      const summary = { schemaVersion: "jev-evidence-summary.v2", sourceClaimsSha256: hash, ...reportTerminology(result.value) };
      await writeFile(join(options.outputDir, "evidence_summary.json"), JSON.stringify(summary, null, 2));
      await writeFile(join(options.outputDir, "evidence_summary_audit.json"), JSON.stringify({ model: CODEX_MODEL, reviews,
        summaryUsage: result.usage, reviewUsage: review.usage, sourceClaimsSha256: hash }, null, 2));
      return summary;
    }
    feedback = `Correct only these factual display issues: ${JSON.stringify(review.value.issues)}`;
  }
  throw new Error("Concise evidence summary failed factual review");
}

const escape = (v: unknown) => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const EVIDENCE_SUMMARY_CSS = `.evidence-reasoning-compact{margin:24px 0;padding:24px;border:1px solid #dce7e8;border-radius:14px;background:#fff;color:#203c48;font-family:Arial,Helvetica,sans-serif}.evidence-reasoning-compact *{box-sizing:border-box}.evidence-summary-kicker{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#607985;margin-bottom:8px}.evidence-reasoning-compact h2{font-size:23px;line-height:1.2;margin:0 0 20px;font-weight:700}.evidence-summary-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.evidence-summary-column{display:flex;flex-direction:column;min-width:0;border:1px solid #e1e8ec;border-top:4px solid var(--channel);border-radius:10px;background:var(--tint);padding:18px}.evidence-summary-column h3{font-size:17px;line-height:1.2;color:var(--channel);margin:0 0 18px}.evidence-summary-column small{display:block;font-size:10px;font-weight:700;letter-spacing:.08em;color:#607985;text-transform:uppercase;margin-bottom:6px}.evidence-summary-column p{font-size:14px;line-height:1.5;margin:0 0 18px;overflow-wrap:break-word}.evidence-summary-column p:last-child{margin-bottom:0}.evidence-summary-finding{flex:1}.evidence-summary-arrows{display:grid;grid-template-columns:repeat(3,1fr);text-align:center;color:#8ca0a8;font-size:24px;line-height:1;padding:10px 0}.evidence-summary-conclusion{padding:16px 20px;background:#edf5f5;border:1px solid #d5e5e6;border-radius:10px;text-align:center}.evidence-summary-conclusion small{font-size:10px;color:#607985;letter-spacing:.1em;text-transform:uppercase}.evidence-summary-conclusion strong{display:block;font-size:20px;line-height:1.3;margin:6px 0;color:#1d5862}.evidence-summary-ranks{font-size:12px;line-height:1.4;color:#456470}.evidence-detail-fold{margin:20px 0}.evidence-detail-fold>summary{padding:12px;font-weight:600;cursor:pointer}@media(max-width:700px){.evidence-reasoning-compact{padding:14px}.evidence-summary-grid{gap:8px}.evidence-summary-column{padding:12px}.evidence-summary-column h3{font-size:14px}.evidence-summary-column p{font-size:12px}}`;

export function renderEvidenceSummaryHtml(summary: Json, claims: Json, terms: Json[], caseId = ""): string {
  const titles = { sequence: "Sequence evidence", structure: "Structure evidence", biolm: "PLM evidence" };
  const colors = { sequence: ["#CB783F", "#FCF7F0"], structure: ["#4776AD", "#F3F7FC"], biolm: ["#458E65", "#F2F9F4"] };
  const primary = claims.claims.filter((c: Json) => c.role === "primary").flatMap((c: Json) => c.goIds);
  const secondary = claims.claims.find((c: Json) => c.role === "context" && c.specificity === "biological_process")
    ?? claims.claims.find((c: Json) => c.role === "supporting_clue" && c.specificity === "substrate_specific");
  const ranked = [...new Set<string>([...primary, ...(secondary?.goIds ?? [])])].slice(0, 2).map(id => terms.find(t => t.goId === id)).filter((t): t is Json => Boolean(t));
  const ranks = ranked.map(t => `${t.aspect === "molecular_function" ? "MF" : t.aspect === "biological_process" ? "BP" : "CC"}: ${escape(t.termName)} #${t.globalRank ?? t.localRank}`).join(" &nbsp; · &nbsp; ");
  return `<section class="evidence-reasoning-compact" id="evidence-to-conclusion"><div class="evidence-summary-kicker">${escape(caseId)} · Evidence to function</div><h2>How the evidence supports the prediction</h2><div class="evidence-summary-grid">${channels.map(key => {
    const k = key as keyof typeof titles;
    return `<article class="evidence-summary-column" style="--channel:${colors[k][0]};--tint:${colors[k][1]}"><h3>${titles[k]}</h3><div class="evidence-summary-finding"><small>Finding</small><p>${escape(summary[k].finding)}</p></div><div><small>Contribution</small><p>${escape(summary[k].contribution)}</p></div></article>`;
  }).join("")}</div><div class="evidence-summary-arrows" aria-hidden="true"><span>↓</span><span>↓</span><span>↓</span></div><div class="evidence-summary-conclusion"><small>Functional prediction</small><strong>${escape(claims.displayTitle)}</strong><div class="evidence-summary-ranks">Jev: ${ranks}</div></div></section>`;
}
