"""Build model-specific candidate links and per-protein donor context."""
from __future__ import annotations

from typing import Any


ASPECT = {
    "F": "molecular_function",
    "MF": "molecular_function",
    "MOLECULAR_FUNCTION": "molecular_function",
    "P": "biological_process",
    "BP": "biological_process",
    "BIOLOGICAL_PROCESS": "biological_process",
    "C": "cellular_component",
    "CC": "cellular_component",
    "CELLULAR_COMPONENT": "cellular_component",
}


DIRECT_TRANSFER_CODES = {
    "EXP", "IDA", "IPI", "IMP", "IGI", "IEP", "ISS", "ISO", "ISA", "ISM", "IBA", "IC",
}


DIRECT_TRANSFER_POLICY = "experimental and sequence/structure-independent GO codes"


def text(value: Any, default: str = "") -> str:
    """Match the candidate adapter's string coercion (None gets default)."""
    return str(value).strip() if value is not None else default


def normalized_aspect(value: Any) -> str:
    return ASPECT.get(text(value).upper(), "unknown")


def evidence_row(raw: dict[str, Any], donor_token: str) -> dict[str, Any]:
    go_id = text(raw.get("go_id") or raw.get("id")).upper()
    code = text(raw.get("evidence_code") or raw.get("evidenceCode"), "UNKNOWN").upper()
    reference = text(raw.get("reference") or raw.get("reference_id"))
    assigned_by = text(raw.get("assigned_by") or raw.get("source"))
    relation = text(raw.get("relation") or raw.get("qualifier"))
    return {
        "goId": go_id,
        "aspect": normalized_aspect(raw.get("aspect")),
        "evidenceId": f"biolm:{donor_token}:{go_id}:{code}:{reference}",
        "evidenceCode": code,
        "referenceId": reference,
        "assignedBy": assigned_by,
        "relation": relation,
        "transferEligible": not relation.upper().startswith("NOT"),
        "directTransferEligible": code in DIRECT_TRANSFER_CODES,
    }


def negative_row(raw: dict[str, Any], donor_token: str) -> dict[str, Any]:
    go_id = text(raw.get("go_id") or raw.get("id")).upper()
    code = text(raw.get("evidence_code") or raw.get("evidenceCode"), "UNKNOWN").upper()
    reference = text(raw.get("reference") or raw.get("reference_id"))
    return {
        "goId": go_id,
        "aspect": normalized_aspect(raw.get("aspect")),
        "evidenceId": f"biolm-negative:{donor_token}:{go_id}:{code}:{reference}",
        "evidenceCode": code,
        "referenceId": reference,
        "transferEligible": False,
    }


def materialize(artifact: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return contexts and links using the evidence ordering/dedup rules.

    Contexts are merged by donor token and sorted by donor token at the end.
    Positive GO rows are deduplicated only when all six fields below match;
    this preserves rows assigned by different databases.  Negative rows are
    appended for every model/neighbour occurrence (including exact repeats),
    which is an observable quirk of this schema.  Links are emitted in raw
    model -> neighbour -> GO row order and include every relation except
    explicit ``NOT`` rows, including ND/IEA rows.
    """
    contexts_by_donor: dict[str, dict[str, Any]] = {}
    links: list[dict[str, Any]] = []

    raw_models = artifact.get("models", [])
    if not isinstance(raw_models, list):
        raw_models = []
    for model in raw_models:
        if not isinstance(model, dict):
            continue
        model_name = text(model.get("model"), "unknown_model")
        raw_neighbors = model.get("neighbors", [])
        if not isinstance(raw_neighbors, list):
            raw_neighbors = []
        for neighbor in raw_neighbors:
            if not isinstance(neighbor, dict):
                continue
            donor_context = neighbor.get("donor_context")
            if not isinstance(donor_context, dict) or not donor_context:
                continue
            donor_token = text(donor_context.get("donor_id") or neighbor.get("id"))
            if not donor_token:
                continue

            context = contexts_by_donor.get(donor_token)
            if context is None:
                context = {
                    "donorToken": donor_token,
                    "canonicalAccession": text(donor_context.get("canonical_accession")),
                    "proteinName": text(donor_context.get("protein_name"), "unknown"),
                    "geneSymbol": text(donor_context.get("gene_symbol")),
                    "taxonId": donor_context.get("taxon_id"),
                    "goEvidence": [],
                    "negativeConstraints": [],
                    "source": donor_context.get("source") or {},
                    "maxCosine": neighbor.get("cosine"),
                    "bioLMModels": [model_name],
                }
                contexts_by_donor[donor_token] = context
            else:
                accession = text(donor_context.get("canonical_accession"))
                if accession and context["canonicalAccession"] and accession != context["canonicalAccession"]:
                    raise ValueError(f"Conflicting accession mapping for {donor_token}")
                if accession:
                    context["canonicalAccession"] = accession
                old_max = context.get("maxCosine")
                new_cosine = neighbor.get("cosine")
                # Raw artifacts usually contain cosine. Use a sentinel
                # if a malformed row omits it.
                old_for_max = old_max if old_max is not None else -1
                new_for_max = new_cosine if new_cosine is not None else -1
                context["maxCosine"] = max(old_for_max, new_for_max)
                if model_name not in context["bioLMModels"]:
                    context["bioLMModels"].append(model_name)

            # Keep assigned-by/relation distinctions.  In particular,
            # bundles can contain duplicate GO/code/reference rows assigned by
            # two databases and retain both.
            seen_positive = {
                (
                    row.get("goId"), row.get("aspect"), row.get("evidenceCode"),
                    row.get("referenceId"), row.get("assignedBy"), row.get("relation"),
                )
                for row in context["goEvidence"]
            }
            raw_positive = donor_context.get("go_evidence", [])
            if not isinstance(raw_positive, list):
                raw_positive = []
            for raw_go in raw_positive:
                if not isinstance(raw_go, dict):
                    continue
                row = evidence_row(raw_go, donor_token)
                key = (
                    row["goId"], row["aspect"], row["evidenceCode"], row["referenceId"],
                    row["assignedBy"], row["relation"],
                )
                if key not in seen_positive:
                    context["goEvidence"].append(row)
                    seen_positive.add(key)

            # Deliberately no deduplication: this reproduces the
            # bundle's repeated negativeConstraints rows across model passes.
            raw_negative = donor_context.get("negative_constraints", [])
            if not isinstance(raw_negative, list):
                raw_negative = []
            for raw_go in raw_negative:
                if isinstance(raw_go, dict):
                    context["negativeConstraints"].append(negative_row(raw_go, donor_token))

            # One candidate link for each positive raw evidence row.  The
            # link records use the neighbour's cosine, rather than the
            # donor's merged maxCosine, and retained repeated GO rows.
            for raw_go in raw_positive:
                if not isinstance(raw_go, dict):
                    continue
                row = evidence_row(raw_go, donor_token)
                if not row["transferEligible"]:
                    continue
                links.append({
                    "linkId": f"biolm-link:{model_name}:{donor_token}:{row['goId']}",
                    "goId": row["goId"],
                    "aspect": row["aspect"],
                    "donorToken": donor_token,
                    "maxCosine": neighbor.get("cosine"),
                    "modelIds": [model_name],
                    "evidenceCodes": [row["evidenceCode"]],
                    "referenceIds": [row["referenceId"]],
                })

    contexts = sorted(contexts_by_donor.values(), key=lambda row: row["donorToken"])
    return contexts, links
