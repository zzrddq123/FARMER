import assert from "node:assert/strict";
import test from "node:test";

import { buildGOLevelAggregation, toJevGOLevelCard } from "./go_level_aggregation.js";

function candidate(goId: string, score: number, evidenceId: string) {
  return {
    go_id: goId,
    term_name: goId === "GO:0000001" ? "primary activity" : "lower-ranked candidate",
    aspect: "F",
    source_type: "biolm_retrieval",
    source_id: "source",
    mapping_id: `mapping:${goId}:${evidenceId}`,
    provider: "BioLM",
    provider_release: "T0",
    provider_payload_sha256: "a".repeat(64),
    evidence_id: evidenceId,
    provenance_root: `root:${evidenceId}`,
    base_score: score,
    query_like: false,
    annotation_evidence_code: "MODEL",
  };
}

function bundle(): Record<string, unknown> {
  return {
    schema_version: "pi-function-evidence.v3",
    protein: { protein_id: "ANON_TEST", sequence_length: 100, structure_available: true },
    candidate_sources: {
      go_candidates: [
        candidate("GO:0000001", 0.9, "C1"),
        candidate("GO:0000001", 0.8, "C2"),
        candidate("GO:0000002", 0.1, "C3"),
      ],
    },
    sequence_hits: [{ accession: "sp|P1|DONOR", evidence_id: "SEQ-1", percent_identity: 92, query_coverage: 1, subject_coverage: 1 }],
    structure_hits: [{ accession: "P1", evidence_id: "STR-1", alignment_tm_score: 0.91, query_coverage: 1, target_coverage: 1 }],
    uniprot_annotations: [{
      accession: "P1",
      protein_name: "donor protein",
      organism: "Example organism",
      go_terms: [{
        id: "GO:0000001",
        aspect: "molecular_function",
        evidence_code: "IDA",
        direct_transfer_eligible: true,
        references: [{ reference_id: "PMID:1", evidence_code: "IDA", direct_transfer_eligible: true }],
      }],
    }],
    biolm_donor_contexts: [{
      donorToken: "biolm_donor_1",
      proteinName: "BioLM donor",
      taxonId: 9606,
      maxCosine: 0.88,
      modelSimilarities: [{ model: "esm2", cosine: 0.88 }, { model: "esmc", cosine: 0.84 }],
      goEvidence: [{ goId: "GO:0000001", aspect: "F", evidenceCode: "IDA", referenceId: "PMID:2", transferEligible: true, evidenceId: "B-E1" }],
    }],
    biolm_candidate_links: [{
      linkId: "BL-1",
      goId: "GO:0000001",
      donorToken: "biolm_donor_1",
      modelIds: ["esm2", "esmc"],
      maxCosine: 0.88,
      evidenceCodes: ["IDA"],
      referenceIds: ["PMID:2"],
    }],
  };
}

test("wide GO aggregation keeps lower-ranked candidates and joins modalities at GO level", () => {
  const aggregation = buildGOLevelAggregation({ evidenceBundle: bundle() });
  assert.equal(aggregation.summary.uniqueGoTerms, 2);
  const primary = aggregation.cards.find((card) => card.goId === "GO:0000001");
  assert.ok(primary);
  assert.equal(primary.sequenceHitCount, 1);
  assert.equal(primary.structureHitCount, 1);
  assert.equal(primary.biolmLinkCount, 1);
  assert.equal(primary.directTransferCount, 1);
  assert.ok(primary.independentDonorCount >= 2);
  assert.equal(primary.maxSequenceIdentity, 92);
  assert.equal(primary.maxStructureTm, 0.91);
  assert.equal(primary.maxBioLMCosine, 0.88);
  assert.ok(primary.evidenceCodeCounts.IDA >= 1);
  assert.ok(aggregation.cards.some((card) => card.goId === "GO:0000002"));
});

test("Jev card view is opaque while host aggregation keeps the GO mapping", () => {
  const aggregation = buildGOLevelAggregation({ evidenceBundle: bundle() });
  const card = aggregation.cards[0]!;
  const view = toJevGOLevelCard(card);
  assert.equal(view.cardToken, card.cardToken);
  assert.equal("goId" in view, false);
  assert.equal(JSON.stringify(view).includes(card.goId), false);
  assert.equal(JSON.stringify(view).includes("SEQ-1"), false);
});
