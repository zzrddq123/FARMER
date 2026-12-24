import { test } from "node:test";
import assert from "node:assert/strict";
import { renderEvidenceSummaryHtml, validateEvidenceSummary } from "../../src/reporting/evidence_summary.js";

const summary = {
  sequence: { finding: "No retained sequence hits in the frozen Swiss-Prot search.", contribution: "No sequence-derived functional clue is available.", evidenceIds: ["SEARCH-SEQ-EMPTY"] },
  structure: { finding: "Local structural matches reach annotated lipid-transfer proteins.", contribution: "The donor annotations support a phospholipid-transport direction.", evidenceIds: ["STR-1"] },
  biolm: { finding: "A donor has a mitochondrial-localization GO annotation.", contribution: "Adds localization context without supporting transfer activity.", evidenceIds: ["BIO-1"] },
};
test("a concise card cannot add an unknown source or exceed the screenshot text budget", () => {
  const evidence = new Map([['SEARCH-SEQ-EMPTY', {}], ['STR-1', {}], ['BIO-1', {}]]);
  validateEvidenceSummary(summary, evidence);
  assert.throws(() => validateEvidenceSummary({...summary,biolm:{...summary.biolm,evidenceIds:['invented']}},evidence),/missing evidence/);
  assert.throws(() => validateEvidenceSummary({...summary,sequence:{...summary.sequence,finding:'x'.repeat(181)}},evidence),/Invalid concise/);
});
test("three channels remain separate and non-functional evidence is not turned into activity support", () => {
  const claims = { displayTitle: '<Lipid transfer>', claims:[{role:'primary',goIds:['GO:0015914']},{role:'supporting_clue',specificity:'substrate_specific',goIds:['GO:1990050']}] };
  const before = structuredClone(claims);
  const html = renderEvidenceSummaryHtml(summary,claims,[{goId:'GO:0015914',termName:'phospholipid transport',aspect:'biological_process',localRank:1},{goId:'GO:1990050',termName:'PA transfer',aspect:'molecular_function',localRank:1}]);
  assert.equal((html.match(/class="evidence-summary-column"/g)??[]).length,3);
  assert.match(html, /PLM evidence/);
  assert.doesNotMatch(html, /BioLM/);
  assert.ok(html.includes('without supporting transfer activity'));
  assert.ok(html.includes('&lt;Lipid transfer&gt;'));
  assert.ok(html.includes('BP: phospholipid transport #1'));
  assert.ok(html.includes('MF: PA transfer #1'));
  assert.deepEqual(claims,before);
});
test("a frozen missing-structure input permits an uncited absence card", () => {
  const evidence = new Map([['SEARCH-SEQ-EMPTY', {}], ['BIO-1', {}]]);
  const missing = { ...summary, structure: {
    finding: 'No query structure is supplied.',
    contribution: 'Structural comparison is unavailable for this input.', evidenceIds: [],
  } };
  validateEvidenceSummary(missing, evidence, true);
  assert.throws(() => validateEvidenceSummary(missing, evidence), /missing evidence/);
  assert.throws(() => validateEvidenceSummary({ ...missing,
    structure: { ...missing.structure, evidenceIds: ['invented'] } }, evidence, true), /missing evidence/);
  assert.throws(() => validateEvidenceSummary({ ...missing,
    biolm: { ...missing.biolm, evidenceIds: [] } }, evidence, true), /missing evidence/);
});
