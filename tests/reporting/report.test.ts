import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashCanonical } from "../../src/hash.js";
import { prepareReportAssets, renderJevFunctionHtml, renderJevFunctionMarkdown, runJevFunctionReport, structureDisplayHits } from "../../src/reporting/jev_function_report.js";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = async (file: string) => JSON.parse(await readFile(file, "utf8"));
const sha = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");

async function fixture(t: TestContext, count = 12) {
  const dir = await mkdtemp(join(tmpdir(), "farmer-report-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jevOutputDir = join(dir, "prediction");
  const outputDir = join(dir, "report");
  const ontologyPath = join(dir, "ontology.json");
  const evidenceBundlePath = join(dir, "evidence.json");
  await mkdir(jevOutputDir);
  const aspect = "molecular_function";
  // Synthetic cards use a reversed local order. The first global score is
  // exactly zero, which must survive the choice of global versus local score.
  const rows = Array.from({ length: count }, (_, i) => ({
    aspect, cardToken: "card_" + i, goId: "GO:" + String(i + 1).padStart(7, "0"),
    termName: "Example term " + i, localRank: count - i, localProbability: 0.25,
    globalRank: i + 1, globalProbability: i === 0 ? 0 : 0.5, confidence: 0.8,
  }));
  const cards = rows.map(({ aspect, cardToken, goId }) => ({
    aspect, cardToken, goId, evidenceIds: ["ANN-1"], donors: [],
  }));
  const content = { schemaVersion: "farmer-go-level-aggregation.v1", cards };
  const aggregationHash = "sha256:" + hashCanonical(content);
  await writeFile(evidenceBundlePath, JSON.stringify({
    protein: { protein_id: "synthetic", sequence_length: 4, structure_available: false },
    intrinsic_evidence: [{ evidence_id: "ANN-1", description: "Synthetic record" }],
  }));
  await writeFile(ontologyPath, JSON.stringify({ terms: [], altIdToId: {} }));
  await writeFile(join(jevOutputDir, "go_level_evidence_aggregation.json"), JSON.stringify({ ...content, aggregationHash }));
  await writeFile(join(jevOutputDir, "go_level_ranked_predictions.json"), JSON.stringify({ rows, aggregationHash }));
  await writeFile(join(jevOutputDir, "run_manifest.json"), JSON.stringify({
    aggregationHash, predictionHash: hashCanonical(rows), mode: "mock", status: count ? "complete" : "no_candidates",
    evidenceBundleSha256: await sha(evidenceBundlePath), ontologySha256: await sha(ontologyPath),
  }));
  return { projectRoot, evidenceBundlePath, jevOutputDir, ontologyPath, outputDir };
}

// Test doubles stop at the interpretation boundary. All provenance checks,
// ranking order, report rendering and file writes use the production path.
async function fixtureInterpretation() {
  return {
    submission: {
      displayTitle: "Synthetic interpretation",
      displayDescription: "Test-only interpretation of a synthetic frozen ranking.",
      statement: "The synthetic ranking is unresolved.",
      resolution: "unresolved",
      confidence: "insufficient",
      aspectInterpretations: {
        molecular_function: {
          supportingGoTerms: [{ goId: "GO:0000001", role: "lead", rationale: "Fixture term" }],
          evidenceClaims: [{ claim: "Fixture evidence", evidenceIds: ["ANN-1"] }],
        },
        biological_process: {},
        cellular_component: {},
      },
      crossAspectSynthesis: { statement: "Fixture summary" },
    },
    audit: { mode: "live", modelId: "test-only" },
  };
}

async function unexpectedInterpretation(): Promise<never> {
  throw new Error("This test must stop before model interpretation");
}

test("reports retain all frozen rows and show ten terms in board order", async t => {
  const opts = await fixture(t);
  const ranking = join(opts.jevOutputDir, "go_level_ranked_predictions.json");
  const before = await sha(ranking);
  const interpret = t.mock.fn(fixtureInterpretation);
  const result = await runJevFunctionReport(opts, interpret);
  assert.equal(interpret.mock.callCount(), 1);
  assert.equal(result.agentAudit.mode, "live");
  assert.equal(result.agentAudit.modelId, "test-only");
  assert.equal(result.predictionMode, "mock");
  assert.equal(result.conclusion.resolution, "unresolved");
  assert.equal(result.lockedJev.allPredictedGoIds.length, 12);
  const landscape = await read(join(opts.outputDir, "ontology_landscape.json"));
  const terms = landscape.aspects[0].terms;
  assert.equal(terms.length, 12);
  assert.equal(terms[0].probability, 0);
  assert.equal(terms[0].localRank, 12);
  assert.equal(terms[0].globalRank, 1);
  const html = await readFile(join(opts.outputDir, "function_prediction_report.html"), "utf8");
  assert.match(html, /The prediction run used simulated scores/);
  const markdown = await readFile(join(opts.outputDir, "function_prediction_report.md"), "utf8");
  assert.match(markdown, /ranking used simulated scores/);
  assert.match(markdown, /GO:0000001/);
  assert.doesNotMatch(markdown, /[a-f0-9]{64}|locked provenance|SHA-?256|Pi host session/i);
  const saved = await read(join(opts.outputDir, "function_prediction_report.json"));
  const workflow = await read(join(opts.outputDir, "report_workflow_manifest.json"));
  assert.equal(saved.lockedJev.sourceHashes.ranked, before);
  assert.deepEqual(workflow.scientificInputs, saved.lockedJev.sourceHashes);
  assert.doesNotMatch(html, /Mock interpretation mode|offline template/i);
  assert.match(html, /PLM Evidence/);
  assert.match(html, /<th>Jev score<\/th>/);
  assert.match(html, /Jev scores express relative support within this aspect/);
  assert.match(html, /0 donor records · 0 sequence hits · 0 structure hits · 0 PLM links/);
  assert.match(html, /class="numeric score">0\.0%<\/td>/);
  assert.match(html, /No PLM donor similarity records were retained/);
  assert.doesNotMatch(html, /BioLM/);
  assert.match(html, /Functional interpretation level/);
  assert.deepEqual([...html.matchAll(/<td><code>(GO:\d+)<\/code>/g)].map(m => m[1]),
    terms.slice(0, 10).map((row: { goId: string }) => row.goId));
  assert.equal(await sha(ranking), before);
  assert.equal(await sha(join(opts.outputDir, "locked_jev", "go_level_ranked_predictions.json")), before);
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /empty report output/);
  await assert.rejects(runJevFunctionReport({ ...opts, outputDir: opts.jevOutputDir }, unexpectedInterpretation), /separate/);
  assert.equal(await sha(ranking), before);
});

test("Markdown keeps functional claims, evidence and GO scores without internal checksums", async t => {
  const opts = await fixture(t, 1);
  const report = await runJevFunctionReport(opts, fixtureInterpretation);
  const landscape = await read(join(opts.outputDir, "ontology_landscape.json"));
  const functionalClaims = {
    claims: [{ role: "primary", statement: "Example interpretation", supportExplanation: "Example support",
      goIds: ["GO:0000001"], evidenceIds: ["ANN-1"] }],
    relationships: [], candidateComparisons: [],
  };
  const markdown = renderJevFunctionMarkdown({ ...report, functionalClaims }, landscape);
  assert.match(markdown, /Example interpretation/);
  assert.match(markdown, /ANN-1/);
  assert.match(markdown, /GO:0000001 \| Example term 0 \| 0 \|/);
  assert.doesNotMatch(markdown, /[a-f0-9]{64}|locked provenance|source hashes|SHA-?256/i);
});

test("FASTA-only reports ignore leftover coordinates in the query directory", async t => {
  const opts = await fixture(t);
  const input = join(opts.jevOutputDir, "..", "query", "input");
  await mkdir(input, { recursive: true });
  const pdb = join(input, "structure.pdb");
  await writeFile(pdb, "ATOM      1  CA  ALA A   1       1.000   2.000   3.000  1.00 82.50           C\nEND\n");
  const bundle = join(input, "..", "evidence", "evidence_bundle.json");
  const assets = (available: boolean) => prepareReportAssets(bundle, opts.jevOutputDir, opts.outputDir,
    { protein: { structure_available: available } }, projectRoot);
  const fastaOnly = await assets(false);
  assert.equal(fastaOnly.queryStructurePath, null);
  assert.equal(fastaOnly.queryPdb, null);
  assert.equal((await assets(true)).queryStructurePath, pdb);
});

test("query colours and labels require explicit pLDDT provenance", async t => {
  const opts = await fixture(t, 0);
  const report = await runJevFunctionReport(opts, unexpectedInterpretation);
  const landscape = await read(join(opts.outputDir, "ontology_landscape.json"));
  const dossier = await read(join(opts.outputDir, "evidence_dossier.json"));
  const assets = await prepareReportAssets(opts.evidenceBundlePath, opts.jevOutputDir, opts.outputDir, dossier, projectRoot);
  // The same numeric B-factor can describe thermal motion or prediction confidence.
  const atom = "ATOM      1  CA  ALA A   1       1.000   2.000   3.000  1.00 82.50           C";
  for (const [source, experiment, mean, expected] of [
    ["unavailable", "", 82.5, null],
    ["alphafold_plddt", "EXPDTA    X-RAY DIFFRACTION", 82.5, null],
    ["alphafold_plddt", "", 101, null],
    ["alphafold_plddt", "EXPDTA    THEORETICAL MODEL", 82.5, 82.5],
    ["alphafold_plddt", "", 0, 0],
  ] as const) {
    const protein = { ...dossier.protein, structure_confidence_source: source, structure_mean_plddt: mean };
    const html = await renderJevFunctionHtml(report, landscape, { ...dossier, protein },
      { ...assets, queryPdb: [experiment, atom, "END"].join("\n") });
    const data = JSON.parse(html.match(/id="structure-viewer-data">([^<]+)<\/script>/)![1]);
    assert.equal(data.meanPlddt, expected);
    assert.equal(data.plddtSource, expected === null ? null : "alphafold_plddt");
    assert.equal(html.includes('class="plddt-legend"'), expected !== null);
    assert.equal(html.includes('Mean pLDDT:'), expected !== null);
  }
});

test("PLM links and donor grouping are visible in the GO table", async t => {
  const opts = await fixture(t, 1);
  const report = await runJevFunctionReport(opts, fixtureInterpretation);
  const landscape = await read(join(opts.outputDir, "ontology_landscape.json"));
  const dossier = await read(join(opts.outputDir, "evidence_dossier.json"));
  const assets = await prepareReportAssets(opts.evidenceBundlePath, opts.jevOutputDir, opts.outputDir, dossier, projectRoot);
  const term = landscape.aspects[0].terms[0];
  term.evidenceSummary = { independentDonorCount: 1, biolmLinkCount: 2 };
  const before = JSON.stringify(landscape);
  for (const donorPolicy of ["per_source", "canonical"]) {
    const html = await renderJevFunctionHtml(report, landscape, { ...dossier, donorPolicy }, assets);
    assert.match(html, /1 donor record · 0 sequence hits · 0 structure hits · 2 PLM links/);
    assert.equal(html.includes("PLM donors count separately"), donorPolicy === "per_source");
    assert.equal(html.includes("same reference accession across searches"), donorPolicy === "canonical");
  }
  assert.equal(JSON.stringify(landscape), before);
});

test("empty predictions create an explicit no-candidates report without model calls", async t => {
  const opts = await fixture(t, 0);
  const interpret = t.mock.fn(unexpectedInterpretation);
  const result = await runJevFunctionReport({ ...opts, mode: "live" }, interpret);
  assert.equal(interpret.mock.callCount(), 0);
  assert.equal(result.agentAudit.mode, "no_candidates");
  assert.deepEqual(result.crossAspectSynthesis.evidenceClaims, []);
  const receipt = await read(join(opts.outputDir, "run_manifest.json"));
  assert.equal(result.status, "no_candidates");
  assert.equal(result.conclusion.resolution, "unresolved");
  assert.deepEqual(result.lockedJev.allPredictedGoIds, []);
  assert.equal(receipt.citedEvidenceCount, 0);
  assert.equal(receipt.model, null);
  assert.equal(receipt.transport, null);
  const markdown = await readFile(join(opts.outputDir, "function_prediction_report.md"), "utf8");
  assert.match(markdown, /No transferable GO candidates/);
  assert.doesNotMatch(markdown, /[a-f0-9]{64}|locked provenance|SHA-?256|Mechanistic clues/i);
  const html = await readFile(join(opts.outputDir, "function_prediction_report.html"), "utf8");
  assert.match(html, /No transferable GO candidates. No interpretation model was called/);
  assert.doesNotMatch(html, /mock interpretation|offline template/i);
});

test("obsolete report modes are rejected before any model request", async t => {
  const opts = await fixture(t);
  const interpret = t.mock.fn(unexpectedInterpretation);
  // @ts-expect-error Exercise untyped callers passing an obsolete mode.
  await assert.rejects(runJevFunctionReport({ ...opts, mode: "mock" }, interpret), /Unsupported report mode/);
  assert.equal(interpret.mock.callCount(), 0);
});

test("interpretation failures propagate without a fallback report", async t => {
  const opts = await fixture(t);
  const interpret = t.mock.fn(async () => { throw new Error("Provider unavailable"); });
  await assert.rejects(runJevFunctionReport(opts, interpret), /Provider unavailable/);
  assert.equal(interpret.mock.callCount(), 1);
  await assert.rejects(readFile(join(opts.outputDir, "function_prediction_report.html")), { code: "ENOENT" });
});

test("a failed prediction or a different evidence bundle or ontology cannot be reported", async t => {
  const opts = await fixture(t);
  const pathRank = join(opts.jevOutputDir, "go_level_ranked_predictions.json");
  const pathCards = join(opts.jevOutputDir, "go_level_evidence_aggregation.json");
  const ranking = await read(pathRank);
  const cards = await read(pathCards);
  await writeFile(pathRank, JSON.stringify({ ...ranking, rows: ranking.rows.slice(1) }));
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /Ranked predictions differ/);
  await writeFile(pathRank, JSON.stringify(ranking));
  await writeFile(pathCards, JSON.stringify({ ...cards, cards: cards.cards.slice(1) }));
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /Aggregation content differs/);
  await writeFile(pathCards, JSON.stringify(cards));
  const ontology = await readFile(opts.ontologyPath);
  await writeFile(opts.ontologyPath, "{}");
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /Ontology SHA-256/);
  await writeFile(opts.ontologyPath, ontology);
  await writeFile(opts.evidenceBundlePath, "{}");
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /Evidence bundle SHA-256/);
  const path = join(opts.jevOutputDir, "run_manifest.json");
  await writeFile(path, JSON.stringify({ ...await read(path), status: "failed" }));
  await assert.rejects(runJevFunctionReport(opts, unexpectedInterpretation), /did not complete/);
});

test("structural details include every cited alignment after the eight regular hits", () => {
  const hits = Array.from({ length: 12 }, (_, i) => ({
    evidence_id: "S" + i, target: "shared-donor", query_domain_range: i ? "2-4" : "",
  }));
  const dossier = { direct: { structure_hits: hits.slice(0, 9) } };
  const displayed = structureDisplayHits(dossier, { referenceHit: hits[8] }, { structure_hits: hits },
    ["S8", "S10", "S11", "S10", "ANN-1"]);
  assert.deepEqual(displayed.map(hit => hit.evidence_id), ["S8", "S0", "S1", "S2", "S3", "S4", "S5", "S6", "S10", "S11"]);
  assert.equal(dossier.direct.structure_hits[0].evidence_id, "S0");
  assert.deepEqual(structureDisplayHits({}, { referenceHit: null }, { structure_hits: hits }, ["S11"]), [hits[11]]);
});
