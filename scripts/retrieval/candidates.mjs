// Convert a model artifact to candidate records. JS canonicalization keeps
// numeric formatting and provider fingerprints identical to the ranking host.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]));
  }
  return value;
}
function text(value, fallback = "unknown") {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const artifact = JSON.parse(readFileSync(process.argv[2], "utf8"));
const artifactHash = createHash("sha256").update(JSON.stringify(canonicalValue(artifact))).digest("hex");
const candidates = artifact.candidates;
for (const candidate of candidates) {
  const id = text(candidate.go_id, "");
  const score = number(candidate.base_score ?? candidate.score);
  if (!/^GO:\d{7}$/.test(id) || score === null || score < 0 || score > 1) {
    throw new Error("Invalid model evidence for " + id);
  }
}
const bundle = {
    schema_version: "pi-function-evidence.v3",
    candidate_sources: {
      providers: [{ provider: "BioLM", status: "completed", endpoint_or_path: "evidence/biolm.json", release: "artifact-bound", request_sha256: null, payload_sha256: artifactHash, cache_hit: true, reason: null }],
      go_candidates: candidates.map((candidate) => ({
        schema_version: "pi-go-candidate.v1",
        go_id: text(candidate.go_id),
        term_name: text(candidate.term_name, "GO name available in frozen ontology"),
        aspect: text(candidate.aspect, "unknown"),
        source_type: "biolm_retrieval",
        source_id: text(candidate.source_id ?? candidate.model, "biolm"),
        mapping_id: text(candidate.mapping_id ?? candidate.evidence_id),
        provider: "BioLM",
        provider_release: text(candidate.provider_release, "artifact-bound"),
        provider_payload_sha256: text(candidate.provider_payload_sha256, artifactHash),
        evidence_id: text(candidate.evidence_id, `biolm:${text(candidate.go_id)}`),
        provenance_root: text(candidate.provenance_root, `biolm:${artifactHash}`),
        base_score: number(candidate.base_score ?? candidate.score) ?? 0,
        query_coverage: null,
        domain_range: candidate.domain_range ?? null,
        query_like: false,
        annotation_evidence_code: "MODEL",
        donor_accession: null,
        phylogeny: null,
        donor_context: candidate.donor_context ?? null,
      })),
    },
};
process.stdout.write(JSON.stringify(bundle.candidate_sources));
