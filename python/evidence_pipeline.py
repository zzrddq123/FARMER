"""FARMER local BLASTP, structural search and reference annotations."""
from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping

from reference_annotations import (
    TemporalInnerContext,
    annotation_records_for_accessions,
    pdb_chain_annotation_candidates,
)


SCHEMA_VERSION = "pi-function-evidence.v3"


FOLDSEEK_FIELDS = (
    "query",
    "target",
    "evalue",
    "bits",
    "alntmscore",
    "qtmscore",
    "ttmscore",
    "prob",
    "qcov",
    "tcov",
    "qlen",
    "tlen",
    "tseq",
    "qstart", "qend", "tstart", "tend", "qaln", "taln",
)


BLAST_FIELDS = (
    "qseqid",
    "sseqid",
    "pident",
    "length",
    "mismatch",
    "gapopen",
    "qstart",
    "qend",
    "sstart",
    "send",
    "evalue",
    "bitscore",
    "qcovs",
    "qlen",
    "slen",
    "staxids",
    "stitle",
)


LOW_INFORMATION = (
    "uncharacterized",
    "hypothetical protein",
    "unknown function",
    "unnamed protein",
    "protein of unknown function",
    "predicted protein",
)


AA3_TO_1 = {
    "ALA": "A", "ARG": "R", "ASN": "N", "ASP": "D", "CYS": "C",
    "GLN": "Q", "GLU": "E", "GLY": "G", "HIS": "H", "ILE": "I",
    "LEU": "L", "LYS": "K", "MET": "M", "PHE": "F", "PRO": "P",
    "SER": "S", "THR": "T", "TRP": "W", "TYR": "Y", "VAL": "V",
    "MSE": "M", "SEC": "U", "PYL": "O",
}


STRUCTURED_XREF_SCHEMA_VERSION = "pi-uniprot-structured-xrefs.v1"


STRUCTURED_XREF_ARRAYS = (
    "interpro",
    "pfam",
    "panther",
    "orthodb",
    "genetree",
    "ec_numbers",
    "pdb",
    "alphafolddb",
    "reactome",
    "kegg",
    "brenda",
)


class PipelineError(RuntimeError):
    pass


class ToolError(PipelineError):
    def __init__(self, message: str, record: dict[str, Any]):
        super().__init__(message)
        self.record = record


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    temp.replace(path)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def write_text(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value.rstrip() + "\n", encoding="utf-8")


def rel(path: Path, root: Path) -> str:
    try:
        return str(path.resolve().relative_to(root.resolve()))
    except ValueError:
        return str(path.resolve())


def safe_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def normalized_text_sha256(path: Path) -> str:
    text = path.read_text(encoding="utf-8", errors="replace").rstrip() + "\n"
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical_json_sha256(value: Any) -> str:
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def file_inventory(root: Path, run_root: Path) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    if root.exists():
        for path in sorted(item for item in root.rglob("*") if item.is_file()):
            entries.append({"path": rel(path, run_root), "size": path.stat().st_size, "sha256": sha256_file(path)})
    return {"file_count": len(entries), "files": entries, "canonical_sha256": canonical_json_sha256(entries)}


def database_inventory(prefix_value: str) -> dict[str, Any]:
    prefix = Path(prefix_value)
    candidates = sorted(prefix.parent.glob(prefix.name + "*"))
    entries: list[dict[str, Any]] = []
    for path in candidates:
        if not path.is_file():
            continue
        stat = path.stat()
        entries.append({
            "name": path.name,
            "size": stat.st_size,
            "mtime_ns": stat.st_mtime_ns,
            "content_sha256": sha256_file(path) if stat.st_size <= 16 * 1024 * 1024 else None,
        })
    return {
        "prefix": str(prefix),
        "fingerprint_kind": "metadata_plus_small_file_content_v1",
        "file_count": len(entries),
        "files": entries,
        "canonical_sha256": canonical_json_sha256(entries),
    }


def optional_tool_identity(root_value: str, relative_artifacts: Iterable[str]) -> dict[str, Any]:
    """Bind optional source/model files even when the tool exposes no version CLI."""
    if not root_value.strip():
        return {"configured": False, "artifacts": [], "canonical_sha256": canonical_json_sha256([])}
    root = Path(root_value).resolve()
    artifacts: list[dict[str, Any]] = []
    for relative in relative_artifacts:
        path = root / relative
        if not path.is_file():
            artifacts.append({"relative_path": relative, "present": False, "size": None, "sha256": None})
            continue
        artifacts.append({
            "relative_path": relative,
            "present": True,
            "size": path.stat().st_size,
            "sha256": sha256_file(path),
        })
    return {
        "configured": True,
        "root": str(root),
        "identity_kind": "entrypoint_and_model_content_sha256_v1",
        "artifacts": artifacts,
        "canonical_sha256": canonical_json_sha256(artifacts),
    }


def require_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise PipelineError(f"Required runtime setting is missing: {name}")
    return value


def prefix_exists(prefix: Path) -> bool:
    return prefix.exists() or any(prefix.parent.glob(prefix.name + "*"))


def command_version(command: list[str]) -> str:
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=20, check=False)
    except Exception as exc:  # noqa: BLE001
        return f"unavailable: {exc}"
    lines = (result.stdout or result.stderr).strip().splitlines()
    return lines[0] if lines else f"exit={result.returncode}"


def run_command(
    command: list[str],
    *,
    cwd: Path | None,
    stdout_path: Path | None,
    stderr_path: Path,
    timeout: int,
) -> tuple[dict[str, Any], str]:
    started = time.monotonic()
    started_at = utc_now()
    stderr_path.parent.mkdir(parents=True, exist_ok=True)
    if stdout_path is not None:
        stdout_path.parent.mkdir(parents=True, exist_ok=True)
    stdout_handle = stdout_path.open("w", encoding="utf-8") if stdout_path else subprocess.PIPE
    try:
        with stderr_path.open("w", encoding="utf-8") as stderr_handle:
            completed = subprocess.run(
                command,
                cwd=str(cwd) if cwd else None,
                text=True,
                stdout=stdout_handle,
                stderr=stderr_handle,
                timeout=timeout,
                check=False,
            )
    except subprocess.TimeoutExpired as exc:
        record = {
            "status": "timed_out",
            "command": command,
            "cwd": str(cwd) if cwd else None,
            "started_at": started_at,
            "finished_at": utc_now(),
            "duration_seconds": round(time.monotonic() - started, 3),
            "stderr": str(stderr_path),
            "error": str(exc),
        }
        raise ToolError(f"Command timed out after {timeout}s: {command[0]}", record) from exc
    finally:
        if stdout_path is not None:
            assert hasattr(stdout_handle, "close")
            stdout_handle.close()

    captured = completed.stdout if stdout_path is None and isinstance(completed.stdout, str) else ""
    record = {
        "status": "completed" if completed.returncode == 0 else "failed",
        "command": command,
        "cwd": str(cwd) if cwd else None,
        "started_at": started_at,
        "finished_at": utc_now(),
        "duration_seconds": round(time.monotonic() - started, 3),
        "returncode": completed.returncode,
        "stdout": str(stdout_path) if stdout_path else None,
        "stderr": str(stderr_path),
    }
    if completed.returncode != 0:
        tail = ""
        if stderr_path.is_file():
            tail = stderr_path.read_text(encoding="utf-8", errors="replace")[-4000:]
        record["error_tail"] = tail
        raise ToolError(f"Command failed with exit code {completed.returncode}: {command[0]}", record)
    return record, captured


def read_fasta(path: Path) -> tuple[str, str]:
    header = ""
    chunks: list[str] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith(">"):
            if header or chunks:
                raise PipelineError("FARMER accepts exactly one FASTA sequence")
            header = line[1:].strip()
        else:
            chunks.append(line)
    sequence = "".join(chunks).upper().replace("*", "")
    if not header:
        raise PipelineError("A nonempty FASTA header is required")
    if not sequence:
        raise PipelineError(f"No sequence found in FASTA: {path}")
    invalid = sorted(set(sequence) - set("ABCDEFGHIKLMNPQRSTVWXYZOUJ"))
    if invalid:
        raise PipelineError(f"Invalid amino-acid characters: {''.join(invalid)}")
    return header, sequence


def pdb_chain_sequences(path: Path) -> dict[str, str]:
    residues: dict[str, list[str]] = defaultdict(list)
    seen: set[tuple[str, str, str]] = set()
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.startswith(("ATOM  ", "HETATM")) or len(line) < 27:
            continue
        atom = line[12:16].strip()
        altloc = line[16:17]
        if atom != "CA" or altloc not in {" ", "A"}:
            continue
        chain = line[21:22].strip() or "_"
        residue_number = line[22:26].strip()
        insertion = line[26:27].strip()
        key = (chain, residue_number, insertion)
        if key in seen:
            continue
        seen.add(key)
        residue_name = line[17:20].strip().upper()
        residues[chain].append(AA3_TO_1.get(residue_name, "X"))
    return {chain: "".join(seq) for chain, seq in residues.items()}


def global_alignment_stats(query: str, target: str) -> dict[str, float | int]:
    """Deterministic Needleman-Wunsch guard used to bind a FASTA to a PDB chain."""
    if not query or not target:
        return {"score": 0, "matches": 0, "aligned_pairs": 0, "identity": 0.0, "query_coverage": 0.0, "target_coverage": 0.0}
    gap = -2
    previous: list[tuple[int, int, int]] = [(gap * column, 0, 0) for column in range(len(target) + 1)]
    for row, query_residue in enumerate(query, start=1):
        current: list[tuple[int, int, int]] = [(gap * row, 0, 0)]
        for column, target_residue in enumerate(target, start=1):
            prior_score, prior_matches, prior_pairs = previous[column - 1]
            diagonal = (
                prior_score + (2 if query_residue == target_residue else -1),
                prior_matches + int(query_residue == target_residue),
                prior_pairs + 1,
            )
            up_score, up_matches, up_pairs = previous[column]
            left_score, left_matches, left_pairs = current[column - 1]
            current.append(max(diagonal, (up_score + gap, up_matches, up_pairs), (left_score + gap, left_matches, left_pairs)))
        previous = current
    score, matches, aligned_pairs = previous[-1]
    return {
        "score": score,
        "matches": matches,
        "aligned_pairs": aligned_pairs,
        "identity": matches / aligned_pairs if aligned_pairs else 0.0,
        "query_coverage": aligned_pairs / len(query),
        "target_coverage": aligned_pairs / len(target),
    }


def pdb_taxon_ids(path: Path) -> list[int]:
    ids: list[int] = []
    for match in re.finditer(r"ORGANISM_TAXID:\s*(\d+)", path.read_text(encoding="utf-8", errors="replace")):
        taxon_id = int(match.group(1))
        if taxon_id not in ids:
            ids.append(taxon_id)
    return ids


def pdb_confidence_summary(path: Path, chain: str) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8", errors="replace")
    if "ALPHAFOLD" not in text[:10000].upper():
        return {"structure_confidence_source": "unavailable"}
    values: list[float] = []
    seen: set[tuple[str, str, str]] = set()
    for line in text.splitlines():
        if not line.startswith("ATOM  ") or len(line) < 66 or line[12:16].strip() != "CA":
            continue
        line_chain = line[21:22].strip() or "_"
        if line_chain != chain or line[16:17] not in {" ", "A"}:
            continue
        key = (line_chain, line[22:26].strip(), line[26:27].strip())
        if key in seen:
            continue
        seen.add(key)
        value = safe_float(line[60:66], -1)
        if 0 <= value <= 100:
            values.append(value)
    if not values:
        return {"structure_confidence_source": "unavailable"}
    return {
        "structure_confidence_source": "alphafold_plddt",
        "structure_mean_plddt": round(sum(values) / len(values), 3),
        "structure_fraction_plddt_below_50": round(sum(value < 50 for value in values) / len(values), 4),
        "structure_fraction_plddt_at_least_70": round(sum(value >= 70 for value in values) / len(values), 4),
        "structure_confidence_residue_count": len(values),
    }


def sequence_features(sequence: str) -> list[dict[str, Any]]:
    patterns = (
        ("P-loop NTP-binding Walker A-like motif", re.compile(r"[AG][A-Z]{4}GK[ST]")),
        ("ABC-transporter signature-like motif", re.compile(r"LSGG[QK]")),
        ("HSP70-family IDLGTT-like motif", re.compile(r"IDLGTT")),
        ("Walker B-like hydrophobic-acidic motif", re.compile(r"[ILVFM]{3,5}D[ED]")),
    )
    features: list[dict[str, Any]] = []
    for label, pattern in patterns:
        for match in pattern.finditer(sequence):
            features.append(
                {
                    "label": label,
                    "match": match.group(0),
                    "start_1based": match.start() + 1,
                    "end_1based": match.end(),
                }
            )
    return features


def fasta_taxon_id(header: str) -> int | None:
    match = re.search(r"(?:^|\s)OX=(\d+)(?:\s|$)", header)
    return int(match.group(1)) if match else None


def parse_taxon_ids(value: str) -> list[int]:
    output: list[int] = []
    for token in re.split(r"[;,]", value):
        token = token.strip()
        if token.isdigit():
            taxon_id = int(token)
            if taxon_id not in output:
                output.append(taxon_id)
    return output


def resolve_query_taxon(
    cli_taxon_id: int | None,
    fasta_ox_taxon_id: int | None,
    pdb_source_taxon_ids: list[int],
) -> tuple[int | None, str, dict[str, int | None]]:
    if len(pdb_source_taxon_ids) > 1:
        raise PipelineError(f"PDB contains multiple ORGANISM_TAXID values: {pdb_source_taxon_ids}")
    sources = {
        "cli": cli_taxon_id,
        "fasta_ox": fasta_ox_taxon_id,
        "pdb_source": pdb_source_taxon_ids[0] if pdb_source_taxon_ids else None,
    }
    observed = {value for value in sources.values() if value is not None}
    if len(observed) > 1:
        raise PipelineError(f"Conflicting query taxon sources: {sources}")
    if cli_taxon_id is not None:
        return cli_taxon_id, "cli", sources
    if fasta_ox_taxon_id is not None:
        return fasta_ox_taxon_id, "fasta_ox", sources
    if pdb_source_taxon_ids:
        return pdb_source_taxon_ids[0], "pdb_source", sources
    return None, "unavailable", sources


def validate_inputs(
    sequence_path: Path,
    structure_path: Path | None,
    query_taxon_id: int | None = None,
) -> tuple[dict[str, Any], str, str | None]:
    if not sequence_path.is_file():
        raise FileNotFoundError(f"Sequence FASTA not found: {sequence_path}")
    header, sequence = read_fasta(sequence_path)
    header_taxon_id = fasta_taxon_id(header)
    if structure_path is None:
        resolved_taxon_id, taxon_source, taxon_sources = resolve_query_taxon(
            query_taxon_id, header_taxon_id, [],
        )
        metadata = {
            "header": header,
            "sequence_length": len(sequence),
            "sequence_sha256": hashlib.sha256(sequence.encode()).hexdigest(),
            "sequence_input_sha256": normalized_text_sha256(sequence_path),
            "sequence_features": sequence_features(sequence),
            "structure_available": False,
            "structure_input_sha256": None,
            "structure_chain_count": 0,
            "selected_structure_chain": None,
            "selected_chain_residue_count": None,
            "sequence_structure_overlap": None,
            "sequence_structure_identity_on_overlap": None,
            "sequence_structure_query_coverage": None,
            "sequence_structure_chain_coverage": None,
            "sequence_structure_alignment_score": None,
            "sequence_structure_alignment_method": "not_applicable",
            "structure_confidence_source": "unavailable",
            "query_taxon_id": resolved_taxon_id,
            "query_taxon_id_source": taxon_source,
            "query_taxon_sources": taxon_sources,
        }
        return metadata, sequence, None
    if not structure_path.is_file():
        raise FileNotFoundError(f"Structure PDB not found: {structure_path}")
    chains = pdb_chain_sequences(structure_path)
    if not chains:
        raise PipelineError("No CA residues found in the PDB structure")
    aligned_chains = [
        (chain_id, structure_sequence, global_alignment_stats(sequence, structure_sequence))
        for chain_id, structure_sequence in chains.items()
    ]
    chain, structure_sequence, alignment = max(
        aligned_chains,
        key=lambda item: (
            float(item[2]["score"]) / max(1, max(len(sequence), len(item[1]))),
            float(item[2]["identity"]),
            float(item[2]["query_coverage"]),
            item[0],
        ),
    )
    overlap = int(alignment["aligned_pairs"])
    identity = float(alignment["identity"])
    structure_taxon_ids = pdb_taxon_ids(structure_path)
    resolved_taxon_id, taxon_source, taxon_sources = resolve_query_taxon(
        query_taxon_id, header_taxon_id, structure_taxon_ids,
    )
    metadata = {
        "header": header,
        "sequence_length": len(sequence),
        "sequence_sha256": hashlib.sha256(sequence.encode()).hexdigest(),
        "sequence_input_sha256": normalized_text_sha256(sequence_path),
        "structure_available": True,
        "structure_input_sha256": normalized_text_sha256(structure_path),
        "structure_chain_count": len(chains),
        "selected_structure_chain": chain,
        "selected_chain_residue_count": len(structure_sequence),
        "sequence_structure_overlap": overlap,
        "sequence_structure_identity_on_overlap": round(identity, 4),
        "sequence_structure_query_coverage": round(float(alignment["query_coverage"]), 4),
        "sequence_structure_chain_coverage": round(float(alignment["target_coverage"]), 4),
        "sequence_structure_alignment_score": int(alignment["score"]),
        "sequence_structure_alignment_method": "needleman_wunsch_linear_gap_v1",
        "sequence_features": sequence_features(sequence),
        "query_taxon_id": resolved_taxon_id,
        "query_taxon_id_source": taxon_source,
        "query_taxon_sources": taxon_sources,
        **pdb_confidence_summary(structure_path, chain),
    }
    # Identity and coverage apply even to short queries.
    if identity < 0.7 or float(alignment["query_coverage"]) < 0.7 or float(alignment["target_coverage"]) < 0.7:
        raise PipelineError(
            "FASTA and PDB cannot be safely bound: selected-chain global alignment requires "
            f">=70% identity and bidirectional coverage (observed identity={identity:.3f}, "
            f"query_coverage={float(alignment['query_coverage']):.3f}, chain_coverage={float(alignment['target_coverage']):.3f})"
        )
    return metadata, sequence, chain


def parse_accession(identifier: str) -> str:
    text = identifier.strip()
    parts = text.split("|")
    if len(parts) >= 2 and parts[0].lower() in {"sp", "tr"}:
        return parts[1].split(".", 1)[0].upper()
    match = re.search(r"AF-([A-Z0-9]+)(?:-\d+)?-F\d+", text, flags=re.IGNORECASE)
    if match:
        return match.group(1).upper()
    token = text.split()[0].split(".", 1)[0]
    return token.upper()


def parse_description(title: str) -> tuple[str, str]:
    text = " ".join(title.split())
    text = re.sub(r"^(?:sp|tr)\|[^|]+\|\S+\s*", "", text, flags=re.IGNORECASE)
    organism = ""
    if " OS=" in text:
        description, remainder = text.split(" OS=", 1)
        organism = remainder
        for marker in (" OX=", " GN=", " PE=", " SV="):
            if marker in organism:
                organism = organism.split(marker, 1)[0]
                break
        return description.strip(), organism.strip()
    if text.endswith("]") and " [" in text:
        description, organism = text.rsplit(" [", 1)
        return description.strip(), organism[:-1].strip()
    return text, organism


def is_low_information(text: str) -> bool:
    lowered = text.lower()
    return not text.strip() or any(token in lowered for token in LOW_INFORMATION)


def parse_tsv(path: Path) -> list[dict[str, str]]:
    if not path.is_file() or path.stat().st_size == 0:
        return []
    with path.open(encoding="utf-8", newline="") as handle:
        return [dict(row) for row in csv.DictReader(handle, delimiter="\t")]


def run_local_blast(sequence_path: Path, raw_dir: Path, threads: int, top_k: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    output = raw_dir / "sequence" / "blast_swissprot.tsv"
    stderr = raw_dir / "sequence" / "blast_swissprot.stderr.log"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.unlink(missing_ok=True)
    blastp = Path(require_env("BLASTP_BIN"))
    db = require_env("BLAST_DB")
    command = [
        str(blastp), "-query", str(sequence_path), "-db", db,
        "-evalue", "1e-5", "-max_target_seqs", str(max(100, top_k)), "-num_threads", str(threads),
        "-seg", "yes", "-soft_masking", "true",
        "-outfmt", "6 " + " ".join(BLAST_FIELDS), "-out", str(output),
    ]
    record, _ = run_command(command, cwd=None, stdout_path=None, stderr_path=stderr, timeout=1800)
    rows: list[dict[str, Any]] = []
    if not output.is_file():
        raise PipelineError(f"Missing search output: {output}")
    if output.is_file():
        with output.open(encoding="utf-8", newline="") as handle:
            reader = csv.reader(handle, delimiter="\t")
            for values in reader:
                if len(values) < len(BLAST_FIELDS):
                    continue
                row = dict(zip(BLAST_FIELDS, values[: len(BLAST_FIELDS)]))
                description, organism = parse_description(row["stitle"])
                rows.append(
                    {
                        "hit_id": row["sseqid"],
                        "accession": parse_accession(row["sseqid"]),
                        "description": description,
                        "organism": organism,
                        "evalue": safe_float(row["evalue"], float("inf")),
                        "bitscore": safe_float(row["bitscore"]),
                        "percent_identity": safe_float(row["pident"]),
                        "query_coverage": safe_float(row["qcovs"]) / 100.0,
                        "alignment_length": int(safe_float(row["length"])),
                        "query_length": int(safe_float(row["qlen"])),
                        "subject_length": int(safe_float(row["slen"])),
                        "subject_coverage": min(1.0, safe_float(row["length"]) / max(1.0, safe_float(row["slen"]))),
                        "query_start": int(safe_float(row["qstart"])),
                        "query_end": int(safe_float(row["qend"])),
                        "subject_start": int(safe_float(row["sstart"])),
                        "subject_end": int(safe_float(row["send"])),
                        "taxon_ids": parse_taxon_ids(row.get("staxids", "")),
                        "raw_title": row["stitle"],
                        "low_information_description": is_low_information(description),
                    }
                )
    rows.sort(key=lambda item: (item["evalue"], -item["bitscore"], -item["query_coverage"]))
    selected = rows[:top_k]
    for item in selected:
        item["query_like"] = (
            item["percent_identity"] >= 99.0
            and item["query_coverage"] >= 0.95
            and item["subject_coverage"] >= 0.95
        )
    record["raw_hit_count"] = len(rows)
    record["selected_hit_count"] = len(selected)
    record["output"] = str(output)
    return selected, record


def _normalize_accession(value: Any) -> str:
    text = str(value or "").strip().upper()
    parts = text.split("|")
    if len(parts) >= 2 and parts[0].lower() in {"sp", "tr", "ref", "gb", "emb", "dbj", "pir", "prf"}:
        text = parts[1]
    return text.split(".", 1)[0]


def _annotation_accession(hit: Mapping[str, Any]) -> str:
    if hit.get("annotation_eligible") is False:
        return ""
    # A PDB chain identifier is not a UniProt accession.  Structure hits may
    # enter the annotation queue only after the frozen sequence bridge has
    # populated annotation_accession; falling back to accession here would
    # waste the finite budget and, more importantly, blur the provenance
    # boundary between structural similarity and T0 UniProt annotation.
    if str(hit.get("reference_database") or "").strip().lower() == "pdb":
        return _normalize_accession(hit.get("annotation_accession"))
    return _normalize_accession(hit.get("annotation_accession") or hit.get("accession"))


def parse_domain_file(path: Path, method: str, run_root: Path, cutoff: float) -> list[dict[str, Any]]:
    domains: list[dict[str, Any]] = []
    if not path.is_file():
        return domains
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        fields = line.split()
        if len(fields) < 7:
            continue
        try:
            index = int(fields[1])
            residue_count = int(fields[2])
            confidence = float(fields[3])
            mean_plddt = float(fields[4])
        except ValueError:
            continue
        if method == "merizo":
            domain_path = path.parent / f"query_merizo_v2_{index:02d}.dom_pdb"
        else:
            domain_path = path.parent / f"query_chainsaw_{index:02d}_dom.pdb"
        domains.append(
            {
                "method": method,
                "domain_index": index,
                "residue_count": residue_count,
                "confidence": confidence,
                "mean_plddt": mean_plddt,
                "residue_range": fields[-1],
                "retained": confidence >= cutoff and domain_path.is_file(),
                "structure_file": rel(domain_path, run_root),
                "_absolute_path": str(domain_path.resolve()),
            }
        )
    return domains


def _chainsaw_ranges(value: str) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for token in value.split("_"):
        match = re.fullmatch(r"(\d+)-(\d+)", token.strip())
        if match is None:
            raise PipelineError(f"Chainsaw emitted an unsupported residue range: {token!r}")
        start, end = map(int, match.groups())
        if start <= 0 or end < start:
            raise PipelineError(f"Chainsaw emitted an invalid residue range: {token!r}")
        ranges.append((start, end))
    return ranges


def _write_chainsaw_domain(
    structure_path: Path,
    output_path: Path,
    ranges: list[tuple[int, int]],
) -> tuple[int, float]:
    lines: list[str] = []
    residues: set[int] = set()
    confidence_by_residue: dict[int, float] = {}
    for raw in structure_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not raw.startswith(("ATOM  ", "HETATM")) or len(raw) < 27:
            continue
        try:
            residue_number = int(raw[22:26])
        except ValueError:
            continue
        if not any(start <= residue_number <= end for start, end in ranges):
            continue
        lines.append(raw)
        residues.add(residue_number)
        if raw[12:16].strip() == "CA" and len(raw) >= 66:
            value = safe_float(raw[60:66], -1)
            if 0 <= value <= 100:
                confidence_by_residue[residue_number] = value
    if not residues:
        raise PipelineError("Chainsaw domain range does not select any structure residues")
    write_text(output_path, "\n".join([*lines, "TER", "END"]))
    mean_plddt = (
        sum(confidence_by_residue.values()) / len(confidence_by_residue)
        if confidence_by_residue else 0.0
    )
    return len(residues), mean_plddt


def parse_chainsaw_output(
    path: Path,
    structure_path: Path,
    run_root: Path,
    cutoff: float,
) -> list[dict[str, Any]]:
    if not path.is_file() or path.stat().st_size == 0:
        return []
    with path.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle, delimiter="\t"))
    domains: list[dict[str, Any]] = []
    for row in rows:
        chopping = str(row.get("chopping") or "").strip()
        if not chopping or chopping.upper() == "NULL":
            continue
        confidence = safe_float(row.get("confidence"), 0.0)
        for index, domain_range in enumerate(chopping.split(","), 1):
            ranges = _chainsaw_ranges(domain_range)
            domain_path = path.parent / f"query_chainsaw_{index:02d}_dom.pdb"
            residue_count, mean_plddt = _write_chainsaw_domain(
                structure_path, domain_path, ranges,
            )
            domains.append({
                "method": "chainsaw",
                "domain_index": index,
                "residue_count": residue_count,
                "confidence": confidence,
                "mean_plddt": mean_plddt,
                "residue_range": domain_range,
                "retained": confidence >= cutoff and domain_path.is_file(),
                "structure_file": rel(domain_path, run_root),
                "_absolute_path": str(domain_path.resolve()),
            })
    return domains


def run_segmenter(
    structure_path: Path,
    raw_dir: Path,
    run_root: Path,
    chain: str,
    threads: int,
    cutoff: float,
    method: str,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    records: dict[str, Any] = {}
    domains: list[dict[str, Any]] = []

    merizo_root_value = os.environ.get("MERIZO_ROOT", "").strip()
    merizo_root = Path(merizo_root_value) if merizo_root_value else None
    if method == "merizo" and merizo_root and (merizo_root / "predict.py").is_file():
        merizo_python = Path(os.environ.get("MERIZO_PYTHON", require_env("PYTHON_BIN")))
        merizo_dir = raw_dir / "merizo"
        merizo_dir.mkdir(parents=True, exist_ok=True)
        merizo_input = merizo_dir / "query.pdb"
        shutil.copy2(structure_path, merizo_input)
        merizo_stdout = merizo_dir / "query.tsv"
        merizo_stderr = merizo_dir / "merizo.stderr.log"
        merizo_command = [
            str(merizo_python), str(merizo_root / "predict.py"), "-d", "cpu", "-i", str(merizo_input),
            "--save_pdb", "--save_domains", "--return_indices", "--output_headers",
            "--pdb_chain", "A" if chain == "_" else chain, "-t", str(threads),
        ]
        try:
            records["merizo"], _ = run_command(
                merizo_command, cwd=merizo_root, stdout_path=merizo_stdout,
                stderr_path=merizo_stderr, timeout=1800,
            )
            merizo_domains = parse_domain_file(merizo_dir / "query_merizo_v2.domains", "merizo", run_root, cutoff)
            records["merizo"]["domain_count"] = len(merizo_domains)
            domains.extend(merizo_domains)
        except ToolError as exc:
            records["merizo"] = exc.record
    else:
        records["merizo"] = {"status": "skipped", "reason": "optional segmenter is not installed"}

    chainsaw_root_value = os.environ.get("CHAINSAW_ROOT", "").strip()
    chainsaw_root = Path(chainsaw_root_value) if chainsaw_root_value else None
    if method == "chainsaw" and chainsaw_root and (chainsaw_root / "get_predictions.py").is_file():
        chainsaw_python = Path(os.environ.get("CHAINSAW_PYTHON", require_env("PYTHON_BIN")))
        chainsaw_dir = raw_dir / "chainsaw"
        chainsaw_dir.mkdir(parents=True, exist_ok=True)
        chainsaw_input = chainsaw_dir / "query.pdb"
        shutil.copy2(structure_path, chainsaw_input)
        chainsaw_output = chainsaw_dir / "query.tsv"
        chainsaw_stderr = chainsaw_dir / "chainsaw.stderr.log"
        chainsaw_command = [
            str(chainsaw_python), str(chainsaw_root / "get_predictions.py"),
            "--model_dir", str(chainsaw_root / "saved_models" / "model_v3"),
            "--structure_file", str(chainsaw_input), "--save_dir", str(chainsaw_dir),
            "--output", str(chainsaw_output), "--use_first_chain",
        ]
        try:
            records["chainsaw"], _ = run_command(
                chainsaw_command, cwd=chainsaw_root, stdout_path=None,
                stderr_path=chainsaw_stderr, timeout=1800,
            )
            chainsaw_domains = parse_chainsaw_output(
                chainsaw_output, chainsaw_input, run_root, cutoff,
            )
            records["chainsaw"]["domain_count"] = len(chainsaw_domains)
            domains.extend(chainsaw_domains)
        except ToolError as exc:
            records["chainsaw"] = exc.record
    else:
        records["chainsaw"] = {"status": "skipped", "reason": "optional segmenter is not installed"}

    retained = [item for item in domains if item["retained"]]
    records["retained_domain_count"] = len(retained)
    records["status"] = "completed" if retained else "skipped"
    if not retained:
        records["reason"] = "no optional segmenter produced a retained domain; full-length Foldseek remains available"
    return domains, records


def parse_foldseek_accession(target: str, database: str) -> str:
    if database == "swissprot":
        return parse_accession(target)
    match = re.match(r"([0-9][A-Za-z0-9]{3})", target.strip())
    return match.group(1).upper() if match else target[:4].upper()


def run_foldseek_once(
    query_paths: list[Path],
    database_path: str,
    output: Path,
    tmp_dir: Path,
    stderr: Path,
    input_format: int,
    threads: int,
    top_k: int,
) -> dict[str, Any]:
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir, ignore_errors=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.unlink(missing_ok=True)
    command = [
        require_env("FOLDSEEK_BIN"), "easy-search", *[str(path) for path in query_paths],
        database_path, str(output), str(tmp_dir), "--format-mode", "4",
        "--format-output", ",".join(FOLDSEEK_FIELDS), "--threads", str(threads),
        "--max-accept", str(max(50, top_k)), "--max-seqs", str(max(1000, top_k)), "--input-format", str(input_format),
        "-e", "10.0",
    ]
    record, _ = run_command(command, cwd=None, stdout_path=None, stderr_path=stderr, timeout=1800)
    return record


def display_alignment(row: dict[str, str]) -> dict[str, Any]:
    """Extract Foldseek display fields separately from scientific ranking inputs."""
    return {
        "query_start": int(row["qstart"]), "query_end": int(row["qend"]),
        "target_start": int(row["tstart"]), "target_end": int(row["tend"]),
        "query_aligned": row["qaln"], "target_aligned": row["taln"],
    }


def run_foldseek_scope(
    *,
    query_paths: list[Path],
    database: str,
    scope: str,
    raw_dir: Path,
    domain_range_by_query: dict[str, str],
    threads: int,
    top_k: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if not query_paths:
        return [], {"status": "skipped", "reason": "no query structures"}
    db_path = require_env("FOLDSEEK_SWISSPROT_DB" if database == "swissprot" else "FOLDSEEK_PDB_DB")
    scope_dir = raw_dir / "foldseek" / database / scope
    output = scope_dir / "results.tsv"
    stderr = scope_dir / "foldseek.stderr.log"
    tmp_dir = raw_dir / "tmp" / f"foldseek_{database}_{scope}"
    try:
        input_format = 2 if scope == "full_length" and query_paths[0].suffix.lower() in {".cif", ".mmcif"} else 1
        record = run_foldseek_once(query_paths, db_path, output, tmp_dir, stderr, input_format, threads, top_k)
        record["fallback_single_thread"] = False
    except ToolError as first_error:
        retry_stderr = scope_dir / "foldseek.retry.stderr.log"
        try:
            record = run_foldseek_once(
                query_paths, db_path, output, tmp_dir.with_name(tmp_dir.name + "_retry"),
                retry_stderr, input_format, 1, top_k,
            )
            record["fallback_single_thread"] = True
            record["first_error"] = first_error.record.get("error_tail", "")
        except ToolError as second_error:
            second_error.record["first_attempt"] = first_error.record
            raise

    if not output.is_file():
        raise PipelineError(f"Missing Foldseek output: {output}")
    raw_rows = parse_tsv(output)
    grouped: dict[str, list[dict[str, str]]] = defaultdict(list)
    for row in raw_rows:
        grouped[row.get("query", "query")].append(row)
    selected: list[dict[str, Any]] = []
    for query, rows in sorted(grouped.items()):
        def composite(item: dict[str, str]) -> float:
            return safe_float(item.get("prob")) * safe_float(item.get("qtmscore")) * math.sqrt(
                max(0.0, safe_float(item.get("qcov"))) * max(0.0, safe_float(item.get("tcov")))
            )

        rows.sort(key=lambda item: (-composite(item), safe_float(item.get("evalue"), float("inf")), -safe_float(item.get("bits")), item.get("target", "")))
        kept: list[dict[str, str]] = []
        seen_accessions: set[str] = set()
        for row in rows:
            if safe_float(row.get("prob")) < 0.3:
                continue
            accession = parse_foldseek_accession(row.get("target", ""), database)
            if accession in seen_accessions:
                continue
            seen_accessions.add(accession)
            kept.append(row)
            if len(kept) >= top_k:
                break
        for rank, row in enumerate(kept, start=1):
            query_name = row.get("query", query)
            selected.append(
                {
                    "reference_database": database,
                    "scope": scope,
                    "query_name": query_name,
                    "query_domain_range": domain_range_by_query.get(query_name, domain_range_by_query.get(Path(query_name).stem, "")),
                    "rank_within_query": rank,
                    "target": row.get("target", ""),
                    "accession": parse_foldseek_accession(row.get("target", ""), database),
                    "evalue": safe_float(row.get("evalue"), float("inf")),
                    "bitscore": safe_float(row.get("bits")),
                    "probability": safe_float(row.get("prob")),
                    "alignment_tm_score": safe_float(row.get("alntmscore")),
                    "query_tm_score": safe_float(row.get("qtmscore")),
                    "target_tm_score": safe_float(row.get("ttmscore")),
                    "query_coverage": safe_float(row.get("qcov")),
                    "target_coverage": safe_float(row.get("tcov")),
                    "query_length": int(safe_float(row.get("qlen"))),
                    "target_length": int(safe_float(row.get("tlen"))),
                    "_report_alignment": display_alignment(row),
                    # Kept only until a PDB chain can be bridged to the frozen
                    # T0 UniProt sequence database; removed before export.
                    "_target_sequence": re.sub(
                        r"[^A-Za-z]", "", row.get("tseq", "")
                    ).upper(),
                }
            )
    record["raw_hit_count"] = len(raw_rows)
    record["selected_hit_count"] = len(selected)
    record["query_count"] = len(query_paths)
    record["output"] = str(output)
    return selected, record


def map_pdb_hits_to_t0_uniprot(
    structure_hits: list[dict[str, Any]],
    raw_dir: Path,
    threads: int,
    temporal_context: TemporalInnerContext | None = None,
) -> dict[str, Any]:
    """Map selected pre-T0 PDB chains to frozen T0 UniProt accessions.

    PDB100 headers are PDB-chain identifiers, not UniProt accessions.  In the
    strict profile live RCSB/SIFTS lookup is forbidden, so selected Foldseek
    donor sequences are searched against the already admitted T0 Swiss-Prot
    BLAST database.  Only a high-identity, high-query-coverage bridge is
    admitted; every other PDB hit remains useful as structural context but
    cannot transfer GO labels.
    """
    candidates: dict[str, str] = {}
    for hit in structure_hits:
        sequence = str(hit.pop("_target_sequence", "")).upper()
        if hit.get("reference_database") == "pdb" and len(sequence) >= 20:
            candidates.setdefault(str(hit.get("target", "")), sequence)
    if not candidates:
        return {
            "status": "skipped",
            "reason": "no selected PDB donor carried a bridgeable target sequence",
            "network_requests": 0,
            "candidate_count": 0,
            "mapped_count": 0,
        }

    def pdb_chain(target: str) -> tuple[str, str] | None:
        name = Path(target).name
        match = re.match(
            r"(?i)^([0-9][a-z0-9]{3})(?:-assembly\d+)?[_:.]([a-z0-9]+)", name
        )
        return (match.group(1).lower(), match.group(2).upper()) if match else None

    # Primary strict bridge: the PDB cross-reference frozen inside the same
    # UniProt 2025_03 donor record.  The coordinate range is never trusted by
    # itself; the Foldseek target sequence must independently match it.
    frozen_mappings: dict[str, dict[str, Any]] = {}
    frozen_candidate_count = 0
    if temporal_context is not None:
        for target, structure_sequence in candidates.items():
            parsed = pdb_chain(target)
            if parsed is None:
                continue
            pdb_id, chain_id = parsed
            choices = pdb_chain_annotation_candidates(
                temporal_context, pdb_id, chain_id
            )
            frozen_candidate_count += len(choices)
            accepted: list[dict[str, Any]] = []
            for choice in choices:
                donor_sequence = str(choice["sequence"])
                start = max(1, int(choice["uniprot_start"]))
                end = min(len(donor_sequence), int(choice["uniprot_end"]))
                if end < start:
                    continue
                segment = donor_sequence[start - 1:end]
                alignment = global_alignment_stats(structure_sequence, segment)
                if (
                    float(alignment["identity"]) < 0.90
                    or float(alignment["query_coverage"]) < 0.90
                ):
                    continue
                accepted.append({
                    "accession": choice["accession"],
                    "percent_identity": round(float(alignment["identity"]) * 100.0, 4),
                    "query_coverage": round(float(alignment["query_coverage"]), 4),
                    "subject_coverage": round(float(alignment["target_coverage"]), 4),
                    "uniprot_start": start,
                    "uniprot_end": end,
                    "pdb_id": pdb_id,
                    "chain_id": chain_id,
                    "uniprot_record_sha256": choice["record_sha256"],
                    "uniprot_sequence_sha256": choice["sequence_sha256"],
                })
            if accepted:
                accepted.sort(key=lambda item: (
                    -item["percent_identity"], -item["query_coverage"],
                    -item["subject_coverage"], item["accession"],
                ))
                frozen_mappings[target] = accepted[0]

    bridge_dir = raw_dir / "foldseek" / "pdb_t0_sequence_bridge"
    bridge_dir.mkdir(parents=True, exist_ok=True)
    query_path = bridge_dir / "pdb_donors.fasta"
    query_to_target: dict[str, str] = {}
    with query_path.open("w", encoding="utf-8") as handle:
        for index, (target, sequence) in enumerate(sorted(candidates.items()), 1):
            query_id = f"PDBDONOR{index:06d}"
            query_to_target[query_id] = target
            handle.write(f">{query_id}\n{sequence}\n")

    output = bridge_dir / "blast_t0_swissprot.tsv"
    stderr = bridge_dir / "blast_t0_swissprot.stderr.log"
    fields = (
        "qseqid", "sseqid", "pident", "length", "qcovs", "qlen", "slen",
        "evalue", "bitscore",
    )
    command = [
        require_env("BLASTP_BIN"),
        "-query", str(query_path),
        "-db", require_env("BLAST_DB"),
        "-evalue", "1e-10",
        "-max_target_seqs", "10",
        "-num_threads", str(threads),
        "-seg", "yes",
        "-soft_masking", "true",
        "-outfmt", "6 " + " ".join(fields),
        "-out", str(output),
    ]
    output.unlink(missing_ok=True)
    command_record, _ = run_command(
        command, cwd=None, stdout_path=None, stderr_path=stderr, timeout=1800
    )
    best: dict[str, dict[str, Any]] = {}
    if not output.is_file():
        raise PipelineError(f"Missing search output: {output}")
    if output.is_file():
        with output.open(encoding="utf-8", newline="") as handle:
            for values in csv.reader(handle, delimiter="\t"):
                if len(values) < len(fields):
                    continue
                row = dict(zip(fields, values[: len(fields)]))
                identity = safe_float(row["pident"])
                query_coverage = safe_float(row["qcovs"]) / 100.0
                if identity < 90.0 or query_coverage < 0.90:
                    continue
                candidate = {
                    "accession": parse_accession(row["sseqid"]),
                    "percent_identity": identity,
                    "query_coverage": query_coverage,
                    "subject_coverage": min(
                        1.0,
                        safe_float(row["length"]) / max(1.0, safe_float(row["slen"])),
                    ),
                    "evalue": safe_float(row["evalue"], float("inf")),
                    "bitscore": safe_float(row["bitscore"]),
                }
                previous = best.get(row["qseqid"])
                if previous is None or (
                    candidate["evalue"],
                    -candidate["bitscore"],
                    -candidate["percent_identity"],
                ) < (
                    previous["evalue"],
                    -previous["bitscore"],
                    -previous["percent_identity"],
                ):
                    best[row["qseqid"]] = candidate

    target_to_mapping = {
        query_to_target[query_id]: mapping
        for query_id, mapping in best.items()
        if query_id in query_to_target
    }
    # A sequence-validated frozen xref is more specific than an unrestricted
    # top BLAST hit; retain BLAST only as the fallback for chains with no
    # admissible frozen chain mapping.
    target_to_mapping.update(frozen_mappings)
    mapped_hits = 0
    for hit in structure_hits:
        mapping = target_to_mapping.get(str(hit.get("target", "")))
        if hit.get("reference_database") != "pdb" or mapping is None:
            continue
        hit["annotation_accession"] = mapping["accession"]
        hit["annotation_mapping"] = {
            "method": (
                "frozen_uniprot_2025_03_pdb_chain_xref_with_sequence_validation"
                if str(hit.get("target", "")) in frozen_mappings
                else "pdb_chain_sequence_to_frozen_t0_swissprot_blast"
            ),
            **mapping,
        }
        mapped_hits += 1
    return {
        "status": "completed",
        "network_requests": 0,
        "candidate_count": len(candidates),
        "unique_mapped_donor_count": len(target_to_mapping),
        "frozen_xref_candidate_count": frozen_candidate_count,
        "frozen_xref_mapped_count": len(frozen_mappings),
        "blast_fallback_mapped_count": len(target_to_mapping) - len(frozen_mappings),
        "mapped_hit_count": mapped_hits,
        "minimum_percent_identity": 90.0,
        "minimum_query_coverage": 0.90,
        "command": command_record,
    }


def run_all_local_foldseek(
    structure_path: Path,
    domains: list[dict[str, Any]],
    raw_dir: Path,
    threads: int,
    full_length_top_k: int,
    domain_top_k: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    all_hits: list[dict[str, Any]] = []
    records: dict[str, Any] = {}
    scopes: list[tuple[str, list[Path], dict[str, str]]] = [("full_length", [structure_path], {})]
    for method in ("merizo", "chainsaw"):
        method_domains = [d for d in domains if d["method"] == method and d["retained"]]
        paths = [Path(d["_absolute_path"]) for d in method_domains]
        ranges: dict[str, str] = {}
        for domain in method_domains:
            path = Path(domain["_absolute_path"])
            ranges[path.name] = domain["residue_range"]
            ranges[path.stem] = domain["residue_range"]
        scopes.append((f"{method}_domains", paths, ranges))
    databases: list[str] = []
    for database, key in (
        ("swissprot", "FOLDSEEK_SWISSPROT_DB"),
        ("pdb", "FOLDSEEK_PDB_DB"),
    ):
        value = os.environ.get(key, "").strip()
        if value and prefix_exists(Path(value)):
            databases.append(database)
    if not databases:
        raise PipelineError(
            "local structure search requires at least one configured Foldseek database"
        )
    for database in databases:
        for scope, paths, ranges in scopes:
            key = f"{database}_{scope}"
            scope_top_k = full_length_top_k if scope == "full_length" else domain_top_k
            hits, record = run_foldseek_scope(
                query_paths=paths, database=database, scope=scope, raw_dir=raw_dir,
                domain_range_by_query=ranges, threads=threads, top_k=scope_top_k,
            )
            record["candidate_budget"] = scope_top_k
            records[key] = record
            all_hits.extend(hits)
    return all_hits, records


def normalized_string(value: Any) -> str:
    """Normalize a scalar from a remote annotation without interpreting it."""
    if value is None:
        return ""
    return " ".join(str(value).split())


def unavailable_structured_uniprot_xrefs(accession: str, reason: str) -> dict[str, Any]:
    return {
        "schema_version": STRUCTURED_XREF_SCHEMA_VERSION,
        "status": "unavailable",
        "provider": "UniProtKB",
        "record_accession": accession,
        "item_count": 0,
        **{name: [] for name in STRUCTURED_XREF_ARRAYS},
        "unavailable_reason": normalized_string(reason) or "UniProtKB record retrieval failed",
    }


def ordered_unique(values: Iterable[str]) -> list[str]:
    seen: set[str] = set()
    output: list[str] = []
    for value in values:
        normalized = value.strip().upper()
        if normalized and normalized not in seen:
            seen.add(normalized)
            output.append(normalized)
    return output


def round_robin_unique(lanes: list[list[str]], limit: int) -> list[str]:
    """Keep independent evidence lanes represented inside a finite budget."""
    normalized_lanes = [ordered_unique(lane) for lane in lanes]
    output: list[str] = []
    seen: set[str] = set()
    index = 0
    while len(output) < limit:
        advanced = False
        for lane in normalized_lanes:
            if index >= len(lane):
                continue
            advanced = True
            value = lane[index]
            if value not in seen:
                seen.add(value)
                output.append(value)
                if len(output) >= limit:
                    break
        if not advanced:
            break
        index += 1
    return output


def fetch_annotations(
    sequence_hits: list[dict[str, Any]],
    structure_hits: list[dict[str, Any]],
    cache_dir: Path,
    limit: int,
    timeout: int,
    temporal_context: TemporalInnerContext | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    cache_dir.mkdir(parents=True, exist_ok=True)
    curated_sequence = [
        _annotation_accession(hit)
        for hit in sequence_hits
        if hit.get("remote_database") in {None, "", "swissprot"}
    ]
    broad_sequence = [
        _annotation_accession(hit)
        for hit in sequence_hits
        if hit.get("remote_database") not in {None, "", "swissprot"}
    ]
    curated_structure = [
        _annotation_accession(hit)
        for hit in structure_hits
        if hit.get("reference_database") in {"swissprot", "pdb"}
        and _annotation_accession(hit)
    ]
    broad_structure = [
        _normalize_accession(hit.get("accession"))
        for hit in structure_hits
        if hit.get("reference_database") == "uniprot"
        and hit.get("annotation_eligible") is not False
    ]
    # Curated lanes get first access to the finite annotation budget. Broad
    # RefSeq/GenBank-only discoveries are deliberately omitted rather than
    # generating misleading failed UniProt lookups.
    accessions = round_robin_unique(
        [curated_sequence, curated_structure, broad_sequence, broad_structure],
        limit,
    )
    uniprot_annotations: list[dict[str, Any]] = []
    if temporal_context is not None:
        frozen = annotation_records_for_accessions(temporal_context, accessions)
        aspect_names = {
            "F": "molecular_function",
            "P": "biological_process",
            "C": "cellular_component",
        }
        for accession in accessions:
            metadata = frozen[accession]
            go_terms = [
                {
                    "id": row["go_id"],
                    "term": f"{row['aspect']}:{row['go_id']}",
                    "name": row["go_id"],
                    "aspect": aspect_names.get(row["aspect"], "unknown"),
                    "evidence_type": "REFERENCE_GO_ANNOTATION",
                    "evidence_code": row.get("evidence_code", "T0_ELIGIBLE"),
                    "evidence_source": temporal_context.t0_label,
                    "evidence_role": row.get("evidence_role", "direct_eligible"),
                    "direct_transfer_eligible": row.get("direct_transfer_eligible", True),
                    "visible_to_agent": row.get("visible_to_agent", True),
                    "gold_eligible": row.get("gold_eligible", True),
                    "references": row.get("references", []),
                    "qualifier_status": "negative_constraints_stored_separately_never_positive",
                }
                for row in metadata.get("go_terms", [])
            ]
            rich_available = temporal_context.annotation_store_schema == "pi-temporal-annotation-store.v3"
            uniprot_annotations.append({
                "accession": accession,
                "entry_name": metadata.get("entry_name", ""),
                "entry_type": metadata.get("entry_type", "UniProtKB/Swiss-Prot T0 snapshot"),
                "protein_name": metadata.get("protein_name") or "T0 snapshot donor",
                "genes": metadata.get("genes", []),
                "organism": metadata.get("organism", ""),
                "organism_taxon_id": metadata.get("organism_taxon_id"),
                "organism_lineage": metadata.get("organism_lineage", []),
                "function": metadata.get("function", []),
                "catalytic_activity": metadata.get("catalytic_activity", []),
                "cofactor": metadata.get("cofactor", []),
                "subcellular_location": metadata.get("subcellular_location", []),
                "pathway": metadata.get("pathway", []),
                "domain": metadata.get("domain", []),
                "similarity": metadata.get("similarity", []),
                "ptm": metadata.get("ptm", []),
                "interaction": metadata.get("interaction", []),
                "keywords": metadata.get("keywords", []),
                "field_references": metadata.get("field_references", []),
                "literature_references": metadata.get("literature_references", []),
                "field_provenance": metadata.get("field_provenance", {}),
                "go_terms": go_terms,
                "negative_go_constraints": metadata.get("negative_go_constraints", []),
                "structured_xrefs": metadata.get("structured_xrefs") or unavailable_structured_uniprot_xrefs(
                    accession, "not present in the frozen T0 rich annotation store"
                ),
                "retrieval_status": "completed",
                "retrieval_source": "frozen_t0_annotation_store_v3" if rich_available else "frozen_t0_annotation_store",
                "source_release": metadata.get("source_release", temporal_context.t0_label),
                "source_release_date": metadata.get("source_release_date", ""),
                "source_archive_sha256": metadata.get("source_archive_sha256", ""),
                "record_sha256": metadata.get("record_sha256", ""),
                "sequence_sha256": metadata.get("sequence_sha256", ""),
                "annotation_scope": metadata.get("annotation_scope", "eligible_rich_donor"),
                "temporal_contract_hash": temporal_context.contract_hash,
                "annotation_store_sha256": temporal_context.annotation_store_hash,
                "_sequence_value": metadata.get("_sequence_value", ""),
            })
        return uniprot_annotations, [], {
            "status": "completed",
            "mode": "strict_t0_evidence_plane",
            "network_requests": 0,
            "uniprot_requested": len(accessions),
            "uniprot_completed": len(uniprot_annotations),
            "pdb_requested": 0,
            "pdb_completed": 0,
            "cache_hits": 0,
            "error_count": 0,
            "errors": [],
            "temporal_contract_hash": temporal_context.contract_hash,
            "annotation_store_sha256": temporal_context.annotation_store_hash,
            "annotation_store_schema": temporal_context.annotation_store_schema,
            "annotation_source": temporal_context.annotation_source,
            "blast_manifest_hash": temporal_context.blast_manifest_hash,
            "annotation_queue": {
                "curated_sequence": len(ordered_unique(curated_sequence)),
                "curated_structure": len(ordered_unique(curated_structure)),
                "broad_sequence_with_uniprot_alias": len(ordered_unique(broad_sequence)),
                "broad_structure_uniprot": len(ordered_unique(broad_structure)),
                "limit": limit,
            },
        }
    raise PipelineError("A frozen annotation store is required")


def assign_evidence_ids(
    domains: list[dict[str, Any]],
    sequence_hits: list[dict[str, Any]],
    structure_hits: list[dict[str, Any]],
    uniprot_annotations: list[dict[str, Any]],
    pdb_annotations: list[dict[str, Any]],
) -> None:
    method_counts: dict[str, int] = defaultdict(int)
    for domain in domains:
        method = domain["method"].upper()
        method_counts[method] += 1
        domain["evidence_id"] = f"DOM-{method}-{method_counts[method]:02d}"
        domain.pop("_absolute_path", None)
    for index, hit in enumerate(sequence_hits, start=1):
        hit["evidence_id"] = f"SEQ-{index:02d}"
    counters: dict[str, int] = defaultdict(int)
    for hit in structure_hits:
        db = {
            "swissprot": "SP",
            "uniprot": "UP",
            "pdb": "PDB",
        }.get(str(hit.get("reference_database")), "UNK")
        scope = "FULL" if hit["scope"] == "full_length" else "DOM"
        key = f"{scope}-{db}"
        counters[key] += 1
        hit["evidence_id"] = f"STR-{key}-{counters[key]:02d}"
    for item in uniprot_annotations:
        item["evidence_id"] = f"ANN-UP-{item['accession']}"
    for item in pdb_annotations:
        item["evidence_id"] = f"ANN-PDB-{item['pdb_id']}"


def evidence_ids(bundle: dict[str, Any]) -> list[str]:
    ids: list[str] = []
    for section in ("domain_segments", "sequence_hits", "structure_hits", "uniprot_annotations", "pdb_annotations", "negative_search_evidence", "intrinsic_evidence"):
        for item in bundle.get(section, []):
            if isinstance(item, dict) and item.get("evidence_id"):
                ids.append(str(item["evidence_id"]))
    return ids
