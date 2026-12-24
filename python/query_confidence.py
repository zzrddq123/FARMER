"""Resolve display-only pLDDT scores for the selected chain of a query."""
from __future__ import annotations

import csv
import re
from pathlib import Path

from cif_to_pdb import atom_site_rows, category_rows


def _residue(chain, number, insertion):
    return f"{chain.strip()}:{int(number)}:{insertion.strip()}"


def _modelcif(source):
    """Map ModelCIF label identifiers to the author identifiers in the PDB."""
    def rows(category):
        for index, values in category_rows(source, category):
            yield dict(zip(index, values))

    metrics = {r["id"] for r in rows("ma_qa_metric")
               if r.get("mode", "").lower() == "local"
               and "plddt" in (r.get("type", "").lower(), r.get("name", "").lower())}
    if len(metrics) != 1:
        return {}
    local = {}
    for row in rows("ma_qa_metric_local"):
        if row.get("model_id", "1") != "1" or row["metric_id"] not in metrics:
            continue
        key = row["label_asym_id"], row["label_seq_id"]
        if key in local:
            return {}
        if row["metric_value"] not in (".", "?"):
            local[key] = float(row["metric_value"])
    scores = {}
    for index, values in atom_site_rows(source):
        atom = {k: values[i] for k, i in index.items() if values[i] not in (".", "?")}
        if (atom.get("pdbx_PDB_model_num", "1") != "1"
                or atom.get("auth_atom_id", atom.get("label_atom_id")) != "CA"
                or atom.get("label_alt_id", "A") != "A"):
            continue
        key = atom.get("label_asym_id"), atom.get("label_seq_id")
        if key in local:
            name = _residue(atom.get("auth_asym_id", key[0]), atom.get("auth_seq_id", key[1]),
                            atom.get("pdbx_PDB_ins_code", ""))
            if name in scores and scores[name] != local[key]:
                return {}
            scores[name] = local[key]
    return scores


def _collection_source(source, length):
    # A file exported without its PDB header can retain provenance in a
    # collection's structure inventory. No reference annotations are read.
    inventory = source.parent.parent / "proteins.tsv"
    if source.parent.name != "structures" or not inventory.is_file():
        return None
    with inventory.open(encoding="utf-8", newline="") as stream:
        rows = [r for r in csv.DictReader(stream, delimiter="\t") if r.get("protein_id") == source.stem]
    if len(rows) == 1 and rows[0].get("length") == str(length):
        model = re.fullmatch(r"(SimpleFold|AlphaFold|ESMFold)(?: DB)?(?: v?[0-9.]+B?)?",
                             rows[0].get("structure_source") or "", re.I)
        if model:
            return model[1].lower() + "_plddt"
    return None


def _pdb_source(source, length, declared):
    text = source.read_text(encoding="utf-8", errors="replace")
    if re.search(r"^EXPDTA[ \t]+(?!THEORETICAL MODEL|COMPUTATIONAL MODEL)\S", text, re.I | re.M):
        return None
    header = "\n".join(line for line in text.splitlines()
                       if line.startswith(("HEADER", "TITLE ", "REMARK", "EXPDTA")))
    for line in header.splitlines():
        model = re.search(r"\b(AlphaFold|SimpleFold|ESMFold)\d*\b", line, re.I)
        if model and (line.startswith(("HEADER", "TITLE ")) or
                      re.search(r"\b(prediction|predicted|model|plddt)\b", line, re.I)):
            return model[1].lower() + "_plddt"
    if declared or re.search(r"\bplddt\b.*\bB[- ]?factors?\b|\bB[- ]?factors?\b.*\bplddt\b", header, re.I):
        return "pdb_plddt"
    return _collection_source(source, length)


def query_confidence(source: Path, pdb: Path, declared=False):
    """Return validated pLDDT keyed by chain, residue number and insertion code."""
    try:
        atoms = {}
        for line in pdb.read_text().splitlines():
            if line.startswith("ENDMDL"):
                break
            if line.startswith("ATOM  ") and line[12:16].strip() == "CA" and line[16] in " A":
                key = _residue(line[21], line[22:26], line[26])
                atoms.setdefault(key, line[60:66].strip())
        if source.suffix.lower() in {".cif", ".mmcif"}:
            local = _modelcif(source)
            scores = {key: local[key] for key in atoms if key in local}
            provenance = "modelcif_plddt"
        else:
            provenance = _pdb_source(source, len(atoms), declared)
            if not provenance:
                return None
            scores = {key: float(b) for key, b in atoms.items() if b}
        if scores and all(0 <= value <= 100 for value in scores.values()):
            return {"source": provenance, "scores": scores}
    except (OSError, ValueError, IndexError, KeyError, csv.Error):
        # Optional display metadata must never invalidate a completed prediction.
        return None
    return None
