import { test } from "node:test";
import { reportTerminology } from "../../src/reporting/report_terminology.js";
import assert from "node:assert/strict";
import { claimsToSubmission, validateFunctionalClaims, renderFunctionalClaimsHtml, assessClaimSources } from "../../src/reporting/functional_claims.js";

const terms = new Map([
  ["GO:0006887", { goId: "GO:0006887", aspect: "biological_process", globalRank: 2, probability: 0.21 }],
  ["GO:0031267", { goId: "GO:0031267", aspect: "molecular_function", globalRank: null, localRank: 1, probability: 0.55 }],
]);
const evidence = new Map([["ANN-1", {}], ["ANN-2", {}]]);
function fixture(): any { return {
  displayTitle: "Candidate vesicle trafficking function", displayDescription: "Predicted involvement in vesicle transport with an additional binding clue.",
  statement: "A trafficking function is proposed without an established binding-to-transport mechanism.", resolution: "broad",
  claims: [{ id: "claim_transport", role: "primary", statement: "Predicted involvement in exocytosis.", goIds: ["GO:0006887"], evidenceIds: ["ANN-1"],
    supportExplanation: "An annotated structural donor supports the process hypothesis.", specificity: "biological_process", openQuestions: ["The query has not been experimentally characterized."] },
    { id: "claim_binding", role: "supporting_clue", statement: "Possible binding to a small GTPase.", goIds: ["GO:0031267"], evidenceIds: ["ANN-2"],
      supportExplanation: "A separate donor supports the binding hypothesis without proving a causal connection.", specificity: "molecular_activity", openQuestions: ["The connection to transport remains unknown."] }],
  relationships: [{ fromClaim: "claim_binding", toClaim: "claim_transport", relationship: "unknown", explanation: "No supplied evidence establishes that the binding mediates transport.", evidenceIds: [] }],
  openQuestions: ["These are donor-derived hypotheses, not experimental query functions."]
  ,candidateComparisons: [{ goId: "GO:0006887", disposition: "lead_branch", reason: "The process is the primary function hypothesis with donor-linked evidence." },
    { goId: "GO:0031267", disposition: "auxiliary", reason: "Binding is retained separately without an established mechanism connecting it to transport." }]
}; }

test("a primary BP claim does not require a CC or MF synthesis", () => {
  const c = fixture();
  validateFunctionalClaims(c, terms, evidence, new Set(["ANN-1"]), new Map([["GO:0006887", new Set(["ANN-1"])]]));
  const before = structuredClone([...terms]);
  const result = claimsToSubmission(c, terms);
  assert.equal(result.displayTitle, c.displayTitle);
  assert.equal(result.aspectInterpretations.cellular_component.supportingGoTerms.length, 0);
  assert.equal(result.functionalClaims.relationships[0].relationship, "unknown");
  assert.deepEqual([...terms], before);
});
test("unknown GO and evidence citations cannot be introduced", () => {
  const c = fixture(); c.claims[0].goIds = ["GO:9999999"];
  assert.throws(() => validateFunctionalClaims(c, terms, evidence), /unlocked GO/);
  const d = fixture(); d.claims[0].evidenceIds = ["invented"];
  assert.throws(() => validateFunctionalClaims(d, terms, evidence), /unknown evidence/);
});
test("a real localization-only citation cannot support an unrelated primary activity", () => {
  const c = fixture(); c.claims[0].evidenceIds = ["ANN-2"];
  assert.throws(() => validateFunctionalClaims(c, terms, evidence, new Set(["ANN-2"]),
    new Map([["GO:0006887", new Set(["ANN-1"])]])), /no GO-linked evidence/);
});
test("primary claims require evidence inspection and relationships require existing claims", () => {
  assert.throws(() => validateFunctionalClaims(fixture(), terms, evidence, new Set()), /requires inspected evidence/);
  const c = fixture(); c.relationships[0].toClaim = "claim_missing";
  assert.throws(() => validateFunctionalClaims(c, terms, evidence), /missing or identical/);
});
test("a competing leading candidate cannot be silently omitted", () => {
  const c = fixture(); c.candidateComparisons = c.candidateComparisons.slice(0, 1);
  assert.throws(() => validateFunctionalClaims(c, terms, evidence), /leading Jev candidate was omitted/);
});
test("the claim view escapes untrusted text and distinguishes auxiliary clues", () => {
  const c = fixture(); c.claims[0].statement = "<script>unsafe</script>";
  c.claims[0].evidenceIds = ['ANN-1" onmouseover="unsafe'];
  const html = renderFunctionalClaimsHtml(c, new Map([["GO:0006887", "example <term> & description"]]));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>unsafe"));
  assert.ok(!html.includes('" onmouseover="'));
  assert.ok(html.includes("example &lt;term&gt; &amp; description"));
  assert.ok(html.includes("<td>GO:0031267</td>"));
  assert.ok(html.includes("Supporting clue"));
});

test("the narrative preserves claim and comparison provenance without repeating source lists", () => {
  const c = fixture();
  c.assessmentModel = "claim-source-support.v2";
  c.claims.push({ ...c.claims[1], id: "claim_other", role: "alternative", statement: "Another interpretation." });
  c.claims.push({ ...c.claims[1], id: "claim_set_aside", role: "not_retained", statement: "A weaker candidate." });
  c.relationships.push({ fromClaim: "claim_other", toClaim: "claim_transport", relationship: "conflicts",
    evidenceIds: ["ANN-2"], explanation: "An alternative is inconsistent with the main interpretation." });
  c.openQuestions = ["First?", "First?", "Second?", "Third?", "Fourth?"];
  const before = structuredClone(c);
  const html = renderFunctionalClaimsHtml(c, new Map([["GO:0006887", "exocytosis"], ["GO:0031267", "small GTPase binding"]]));
  assert.deepEqual(c, before);
  assert.match(html, /class="card functional-claims narrative-interpretation" data-interpretation-method="functional-claims.v2"/);
  assert.match(html, /<h2>Functional interpretation<\/h2>/);
  assert.match(html, /data-claim-id="claim_transport"[^>]*data-evidence-ids="\[&quot;ANN-1&quot;\]"/);
  assert.doesNotMatch(html, /Sources and open questions|class="functional-claim"|Functional hypotheses and supporting evidence/);
  const [body, comparison] = html.split('<details class="detail-group interpretation-comparisons">');
  assert.ok(body.includes(c.claims[0].supportExplanation));
  assert.ok(body.includes(c.relationships[0].explanation));
  assert.ok(!body.includes(c.claims[2].statement));
  assert.ok(comparison.includes(c.claims[2].statement));
  assert.ok(comparison.includes(c.claims[3].statement));
  assert.ok(comparison.includes(c.relationships[1].explanation));
  assert.ok(comparison.includes('<tr data-go-id="GO:0006887"><td>exocytosis</td>'));
  assert.ok(comparison.includes('<tr data-go-id="GO:0031267"><td>small GTPase binding</td>'));
  assert.equal(comparison.match(/<tr data-go-id=/g)?.length, c.candidateComparisons.length);
  for (const item of c.candidateComparisons) assert.ok(comparison.includes(item.reason));
  assert.ok(html.includes("<ol><li>First?</li><li>Second?</li><li>Third?</li></ol>"));
  assert.ok(!html.includes("Fourth?"));
});

test("an unresolved narrative keeps the assessed statement and omits empty controls", () => {
  const c = { resolution: "unresolved", statement: "Insufficient support for an assignment.",
    claims: [], relationships: [], candidateComparisons: [], openQuestions: [] };
  const html = renderFunctionalClaimsHtml(c);
  assert.ok(html.includes(c.statement));
  assert.doesNotMatch(html, /<details|<table|undefined|<strong>/);
});

test("source patterns are deterministic provenance rather than model confidence", () => {
  const c = fixture();
  const card = { sequenceHitCount: 0, structureHitCount: 2, biolmLinkCount: 1, donors: [{donorKey:"accession:A"}, {donorKey:"biolm:donor:b"}, {donorKey:"candidate:BioLM:x"}], evidenceCodeCounts:{IDA:1,MODEL:1} };
  const assessed = assessClaimSources(c, new Map([["GO:0006887",card]]), new Map([["donor:b",{canonicalAccession:"A"}]]));
  assert.equal(assessed.claims[0].sourceSupport.pattern, "multiple_retrieval_sources");
  assert.equal(assessed.claims[0].sourceSupport.distinctDonorRecords, 1);
  assert.deepEqual(assessed.claims[0].sourceSupport.retrievalSources, ["biolm","structure"]);
  assert.equal(assessed.claims[0].sourceSupport.label, "PLM + Structure support");
  assert.ok(!("confidence" in assessed));
  assert.ok(!("confidence" in claimsToSubmission(assessed, terms)));
  const structureOnly = assessClaimSources(c, new Map([["GO:0006887", {...card,biolmLinkCount:0,donors:[{donorKey:"accession:A"},{donorKey:"accession:B"}]}]]));
  assert.equal(structureOnly.claims[0].sourceSupport.pattern, "multiple_donors_one_retrieval_source");
});

test("several functional clues can coexist without a global downgrade or forced mechanism", () => {
  const c = fixture(); c.claims[1].role = "primary";
  validateFunctionalClaims(c, terms, evidence, new Set(["ANN-1", "ANN-2"]),
    new Map([["GO:0006887",new Set(["ANN-1"])],["GO:0031267",new Set(["ANN-2"])]]));
  const cards = new Map([["GO:0006887",{structureHitCount:2,donors:[{donorKey:"accession:A"}]}],
    ["GO:0031267",{biolmLinkCount:1,donors:[{donorKey:"accession:B"}]}]]);
  const assessed = assessClaimSources(c, cards);
  assert.equal(assessed.claims.filter((x: any) => x.role === "primary").length, 2);
  assert.equal(assessed.relationships[0].relationship,"unknown");
  assert.ok(!("confidence" in assessed));
  const single = assessClaimSources({...c,claims:[c.claims[0]]},cards);
  assert.deepEqual(single.claims[0].sourceSupport,assessed.claims[0].sourceSupport);
});

test("assessment-only revisions preserve the accepted primary function", () => {
  const c = fixture();
  validateFunctionalClaims(c,terms,evidence,undefined,undefined,new Set(["GO:0006887"]));
  c.claims[0].role = "supporting_clue"; c.claims[1].role = "primary";
  assert.throws(() => validateFunctionalClaims(c,terms,evidence,undefined,undefined,new Set(["GO:0006887"])), /preserve the accepted primary/);
});

test("legacy terminology changes only in report prose", () => {
  const original = {
    displayTitle: "BioLM-linked annotations",
    claims: [{
      statement: "BioLM: two BioLMs support the same donor.",
      supportExplanation: "See biolm:donor:123 and https://example.org/?q=BioLM for the BioLM record.",
      evidenceIds: ["biolm:donor:123", "candidate:BioLM:x", "BioLM"],
      openQuestions: ["Which BioLM supplied this match?"],
    }],
    resolution: "provisional_specific",
  };
  const before = structuredClone(original);
  const rendered = reportTerminology(original);
  assert.equal(rendered.displayTitle, "PLM-linked annotations");
  assert.equal(rendered.claims[0].statement, "PLM: two PLMs support the same donor.");
  assert.equal(rendered.claims[0].supportExplanation, "See biolm:donor:123 and https://example.org/?q=BioLM for the PLM record.");
  assert.deepEqual(rendered.claims[0].openQuestions, ["Which PLM supplied this match?"]);
  assert.deepEqual(rendered.claims[0].evidenceIds, original.claims[0].evidenceIds);
  assert.equal(rendered.resolution, original.resolution);
  assert.deepEqual(original, before);
  assert.deepEqual(reportTerminology(rendered), rendered);
});
