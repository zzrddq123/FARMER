"""Read local donor annotations and sequence-validated PDB chain mappings."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class TemporalInnerContext:
    annotation_store: Path
    annotation_store_hash: str
    t0_label: str
    contract_hash: str
    blast_manifest_hash: str
    annotation_source: str = "Swiss-Prot"
    annotation_store_schema: str = "pi-temporal-annotation-store.v3"


class TemporalInnerError(RuntimeError):
    pass


ANNOTATION_EVIDENCE_PRIORITY = (
    "EXP", "IDA", "IPI", "IMP", "IGI", "IEP",
    "HTP", "HDA", "HMP", "HGI", "HEP", "IC", "TAS",
    "IBA", "IBD", "IKR", "IRD", "ISS", "ISO", "ISA", "ISM", "IGC", "RCA",
    "IEA", "NAS", "ND",
)
ANNOTATION_EVIDENCE_RANK = {
    code: rank for rank, code in enumerate(ANNOTATION_EVIDENCE_PRIORITY)
}


def _ordered_annotation_evidence(
    connection: sqlite3.Connection, accession: str, go_id: str
) -> list[dict[str, str]]:
    rows = connection.execute(
        "SELECT evidence_code, reference, assigned_by FROM annotation_evidence WHERE accession=? AND go_id=?",
        (accession, go_id),
    ).fetchall()
    rows.sort(key=lambda row: (
        ANNOTATION_EVIDENCE_RANK.get(str(row[0]).upper(), len(ANNOTATION_EVIDENCE_RANK)),
        str(row[0]), str(row[1]), str(row[2]),
    ))
    return [
        {
            "evidence_code": str(code),
            "reference_id": str(reference),
            "source": str(assigned_by),
        }
        for code, reference, assigned_by in rows
    ]


def _full_go_terms_for_accession(
    connection: sqlite3.Connection, accession: str
) -> list[dict[str, Any]]:
    pairs = connection.execute(
        "SELECT go_id, MIN(aspect) FROM full_go_evidence WHERE accession=? GROUP BY go_id ORDER BY go_id",
        (accession,),
    ).fetchall()
    output: list[dict[str, Any]] = []
    for go_id, aspect in pairs:
        rows = connection.execute(
            "SELECT evidence_code, reference, assigned_by, relation, with_from, annotation_date, evidence_role, direct_transfer_eligible "
            "FROM full_go_evidence WHERE accession=? AND go_id=?",
            (accession, go_id),
        ).fetchall()
        rows.sort(key=lambda row: (
            ANNOTATION_EVIDENCE_RANK.get(str(row[0]).upper(), len(ANNOTATION_EVIDENCE_RANK)),
            str(row[0]), str(row[1]), str(row[2]), str(row[3]), str(row[4]),
        ))
        evidence = [
            {
                "evidence_code": str(code),
                "reference_id": str(reference),
                "source": str(assigned_by),
                "relation": str(relation),
                "with_from": str(with_from),
                "annotation_date": str(annotation_date),
                "evidence_role": str(role),
                "direct_transfer_eligible": bool(direct),
            }
            for code, reference, assigned_by, relation, with_from, annotation_date, role, direct in rows
        ]
        direct = any(bool(item["direct_transfer_eligible"]) for item in evidence)
        output.append({
            "go_id": str(go_id),
            "aspect": str(aspect),
            "evidence_code": evidence[0]["evidence_code"] if evidence else "T0_PROPAGATED",
            "evidence_role": "direct_eligible" if direct else (evidence[0]["evidence_role"] if evidence else "auxiliary_other"),
            "direct_transfer_eligible": direct,
            "visible_to_agent": True,
            "gold_eligible": direct,
            "references": evidence,
        })
    return output


def _full_go_negative_for_accession(
    connection: sqlite3.Connection, accession: str
) -> list[dict[str, Any]]:
    return [
        {
            "go_id": str(go_id), "aspect": str(aspect), "relation": str(relation),
            "evidence_code": str(code), "reference_id": str(reference),
            "with_from": str(with_from), "source": str(assigned_by),
            "annotation_date": str(annotation_date), "positive_candidate": False,
        }
        for go_id, aspect, relation, code, reference, with_from, assigned_by, annotation_date in connection.execute(
            "SELECT go_id,aspect,relation,evidence_code,reference,with_from,assigned_by,annotation_date "
            "FROM full_go_negative WHERE accession=? ORDER BY go_id,evidence_code,reference",
            (accession,),
        ).fetchall()
    ]


def annotation_records_for_accessions(
    context: TemporalInnerContext, accessions: list[str]
) -> dict[str, dict[str, Any]]:
    """Read frozen donor metadata, rich fields, sequence, and every GO citation."""
    output: dict[str, dict[str, Any]] = {
        accession: {"accession": accession, "go_terms": []} for accession in accessions
    }
    if not accessions:
        return output
    connection = sqlite3.connect(f"{context.annotation_store.resolve().as_uri()}?mode=ro", uri=True)
    try:
        tables = {
            str(row[0])
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        for accession in accessions:
            record = output[accession]
            if "proteins" in tables:
                row = connection.execute(
                    "SELECT taxon_id, protein_name, gene_symbol FROM proteins WHERE accession=?",
                    (accession,),
                ).fetchone()
                if row is not None:
                    record.update({
                        "organism_taxon_id": int(row[0]) if row[0] is not None else None,
                        "protein_name": str(row[1]),
                        "genes": [str(row[2])] if row[2] else [],
                    })
            metadata_row = None
            metadata_scope = ""
            if "rich_proteins" in tables:
                metadata_row = connection.execute(
                    "SELECT sequence, sequence_sha256, record_sha256, payload_json FROM rich_proteins WHERE accession=?",
                    (accession,),
                ).fetchone()
                metadata_scope = "eligible_rich_donor" if metadata_row is not None else ""
            if metadata_row is None and "context_proteins" in tables:
                metadata_row = connection.execute(
                    "SELECT sequence, sequence_sha256, record_sha256, payload_json FROM context_proteins WHERE accession=?",
                    (accession,),
                ).fetchone()
                metadata_scope = "full_swissprot_context_only" if metadata_row is not None else ""
            if metadata_row is not None:
                try:
                    payload = json.loads(str(metadata_row[3]))
                except json.JSONDecodeError as error:
                    raise TemporalInnerError(
                        f"frozen annotation payload is invalid for {accession}: {error}"
                    ) from error
                if not isinstance(payload, dict) or payload.get("accession") != accession:
                    raise TemporalInnerError(
                        f"frozen annotation payload accession mismatch for {accession}"
                    )
                record.update(payload)
                record["_sequence_value"] = str(metadata_row[0])
                record["sequence_sha256"] = str(metadata_row[1])
                record["record_sha256"] = str(metadata_row[2])
                record["annotation_scope"] = metadata_scope
                provenance = {
                    "provider": "UniProtKB/Swiss-Prot",
                    "release": payload.get("source_release", ""),
                    "release_date": payload.get("source_release_date", ""),
                    "archive_sha256": payload.get("source_archive_sha256", ""),
                    "record_sha256": str(metadata_row[2]),
                    "annotation_scope": metadata_scope,
                }
                record["field_provenance"] = {
                    field: provenance
                    for field in (
                        "protein_name", "genes", "organism", "organism_lineage",
                        "function", "catalytic_activity", "cofactor",
                        "subcellular_location", "pathway", "domain", "similarity",
                        "ptm", "interaction", "keywords", "structured_xrefs",
                        "field_references", "literature_references",
                    )
                    if record.get(field)
                }
            if "full_go_evidence" in tables:
                record["go_terms"] = _full_go_terms_for_accession(connection, accession)
                record["negative_go_constraints"] = _full_go_negative_for_accession(connection, accession)
                record["annotation_scope"] = (
                    "full_swissprot_all_t0_go" if record["go_terms"] else "full_swissprot_no_t0_go"
                )
            else:
                rows = connection.execute(
                    "SELECT go_id, aspect FROM annotations WHERE accession=? ORDER BY go_id",
                    (accession,),
                ).fetchall()
                for go_id, aspect in rows:
                    evidence: list[dict[str, str]] = []
                    if "annotation_evidence" in tables:
                        evidence = _ordered_annotation_evidence(connection, accession, str(go_id))
                    record["go_terms"].append({
                        "go_id": str(go_id),
                        "aspect": str(aspect),
                        "evidence_code": evidence[0]["evidence_code"] if evidence else "T0_PROPAGATED",
                        "references": evidence,
                    })
    finally:
        connection.close()
    return output


def pdb_chain_annotation_candidates(
    context: TemporalInnerContext, pdb_id: str, chain_id: str
) -> list[dict[str, Any]]:
    """Return frozen UniProt PDB-chain mappings with the donor sequence."""
    connection = sqlite3.connect(f"{context.annotation_store.resolve().as_uri()}?mode=ro", uri=True)
    try:
        tables = {
            str(row[0])
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if not {"pdb_chain_map", "rich_proteins"}.issubset(tables):
            return []
        rows = connection.execute(
            "SELECT m.accession, m.uniprot_start, m.uniprot_end, m.record_sha256, p.sequence, p.sequence_sha256 FROM pdb_chain_map m JOIN rich_proteins p ON p.accession=m.accession WHERE m.pdb_id=? AND m.chain_id=? ORDER BY m.accession, m.uniprot_start, m.uniprot_end",
            (pdb_id.lower(), chain_id.upper()),
        ).fetchall()
        return [
            {
                "accession": str(accession),
                "uniprot_start": int(start),
                "uniprot_end": int(end),
                "record_sha256": str(record_hash),
                "sequence": str(sequence),
                "sequence_sha256": str(sequence_hash),
            }
            for accession, start, end, record_hash, sequence, sequence_hash in rows
        ]
    finally:
        connection.close()
