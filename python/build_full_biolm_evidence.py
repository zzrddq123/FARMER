#!/usr/bin/env python3
"""Bind local model neighbors to a frozen Swiss-Prot annotation store."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sqlite3
from pathlib import Path

from evidence_pipeline import read_json, sha256_file

MODELS = ("esm2", "esmc", "protrek")


def fasta(path):
    current = None
    sequence = []
    for line in path.read_text().splitlines() + [">END"]:
        if line.startswith(">"):
            if current:
                if not sequence:
                    raise ValueError("Empty FASTA record")
                yield current, "".join(sequence).upper()
            current = line[1:].split()[0]
            sequence = []
        elif line.strip():
            if not current:
                raise ValueError("Missing FASTA header")
            sequence.append(line.strip())


def retrieve(query_path, donor_path, references, k):
    """Match the reference matrix first axis to the ordered accession list."""
    import numpy as np

    queries = np.load(query_path, mmap_mode="r", allow_pickle=False)
    donors = np.load(donor_path, mmap_mode="r", allow_pickle=False)
    if (donors.ndim != 2 or queries.ndim != 2 or queries.shape[1] != donors.shape[1]
            or donors.shape[0] != len(references) or not references or k < 1):
        raise ValueError("Invalid PLM index, query shape or neighbor budget")
    k = min(k, len(references))
    result = []
    for query in queries:
        scores = np.asarray(donors @ query, dtype=np.float32)
        if not np.isfinite(scores).all():
            raise ValueError("Non-finite retrieval scores")
        indices = np.argpartition(scores, -k)[-k:]
        indices = indices[np.argsort(scores[indices])[::-1]]
        result.append([{"reference_index": int(i), "id": references[int(i)]["id"],
                        "cosine": float(scores[i])} for i in indices])
    return result


def donor(connection, raw, score, dbhash):
    ac = raw.split("|")[1] if "|" in raw else raw
    row = connection.execute(
        "SELECT proteins.taxon_id,proteins.protein_name,proteins.gene_symbol,context_proteins.payload_json "
        "FROM proteins LEFT JOIN context_proteins USING(accession) WHERE proteins.accession=?", (ac,)
    ).fetchone()
    rich = connection.execute("SELECT sequence_sha256 FROM rich_proteins WHERE accession=?", (ac,)).fetchone()
    context = json.loads(row["payload_json"]) if row and row["payload_json"] else {}
    fields = "go_id,aspect,relation,evidence_code,reference,assigned_by"
    positive = [dict(r) for r in connection.execute(
        f"SELECT {fields} FROM full_go_evidence WHERE accession=?", (ac,))]
    negative = [dict(r) for r in connection.execute(
        f"SELECT {fields} FROM full_go_negative WHERE accession=?", (ac,))]
    return {
        "canonical_accession": ac, "donor_id": "donor:" + hashlib.sha256(ac.encode()).hexdigest()[:24],
        "protein_name": row["protein_name"] if row else "unknown",
        "gene_symbol": row["gene_symbol"] if row else "", "taxon_id": row["taxon_id"] if row else None,
        "context": context, "go_evidence": positive, "negative_constraints": negative,
        "source": {"sqlite_sha256": dbhash, "sequence_sha256": rich["sequence_sha256"] if rich else None},
        "cosine": score,
    }


def materialize(connection, dbhash, sequence, neighbors):
    """Keep first-seen GO order and maximum cosine across all observations."""
    models, terms = [], {}
    for model in MODELS:
        rows = []
        for neighbor in neighbors[model]:
            score = neighbor["cosine"]
            if not math.isfinite(score):
                raise ValueError("Non-finite PLM score")
            item = donor(connection, neighbor["id"], score, dbhash)
            rows.append({"id": item["donor_id"],
                         "accession_hash": hashlib.sha256(item["canonical_accession"].encode()).hexdigest(),
                         "cosine": score, "donor_context": item})
            for row in item["go_evidence"]:
                key = row["go_id"], row["aspect"]
                terms[key] = max(terms.get(key, 0), score)
        models.append({
            "model": model, "observation_scope": "full_swissprot_query_retrieval",
            "neighbors": rows, "predictions": [],
            "limitation": "Retrieval score is evidence for ranking, not calibrated probability.",
        })
    return {
        "schema": "biolm-evidence.v1", "query_id": "anonymous_query",
        "sequence_sha256": hashlib.sha256(sequence.encode()).hexdigest(), "models": models,
        "candidates": [
            {"go_id": term, "aspect": aspect, "score": min(1.0, max(0.0, score)),
             "source_id": "full_swissprot_retrieval", "evidence_id": "biolm:full-swissprot:" + term}
            for (term, aspect), score in terms.items()
        ],
        "limitations": ["Full Swiss-Prot retrieval with context and positive/negative GO evidence."],
        "resource_binding": {"sqlite_sha256": dbhash, "retrieval_models": list(MODELS)},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--targets", type=Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--query-dir", type=Path)
    source.add_argument("--retrieval-dir", type=Path)
    parser.add_argument("--donor-dir", type=Path)
    parser.add_argument("--references", type=Path)
    parser.add_argument("--sqlite", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--k", type=int, default=20)
    args = parser.parse_args()
    if args.k <= 0 or (args.query_dir and not (args.donor_dir and args.references)):
        parser.error("Require positive k and both --donor-dir and --references for embeddings")
    targets = list(fasta(args.targets))
    if (not targets or len(set(t for t, _ in targets)) != len(targets) or
            any(not re.fullmatch(r"[A-Za-z0-9_.-]+", t) for t, _ in targets)):
        raise ValueError("Expected unique FASTA identifiers containing letters, digits, _ . -")
    data = {}
    if args.retrieval_dir:
        for model in MODELS:
            table = read_json(args.retrieval_dir / f"{model}.json")
            if table["model"] != model:
                raise ValueError(f"Wrong model in {model}.json")
            if "sequence_sha256" in table:
                if (len(targets) != 1 or table["sequence_sha256"] !=
                        hashlib.sha256(targets[0][1].encode()).hexdigest()):
                    raise ValueError(f"Query sequence mismatch in {model}.json")
            data[model] = [row[:args.k] for row in table["neighbors"]]
    else:
        refs = read_json(args.references)
        index_path = args.donor_dir / "manifest.json"
        if index_path.is_file():
            files = read_json(index_path)["files"]
            for name, path in [("references.json", args.references),
                               *((f"{m}.npy", args.donor_dir / f"{m}.npy") for m in MODELS)]:
                if files[name] != sha256_file(path):
                    raise ValueError(f"PLM index mismatch for {name}")
        for model in MODELS:
            data[model] = retrieve(args.query_dir / f"{model}.npy", args.donor_dir / f"{model}.npy", refs, args.k)
    if any(len(rows) != len(targets) for rows in data.values()):
        raise ValueError("Retrieval result count and query count differ")
    args.output.mkdir(parents=True, exist_ok=True)
    dbhash = sha256_file(args.sqlite)
    connection = sqlite3.connect(f"{args.sqlite.resolve().as_uri()}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    try:
        for i, (query_id, sequence) in enumerate(targets):
            artifact = materialize(connection, dbhash, sequence, {m: data[m][i] for m in MODELS})
            (args.output / f"{query_id}.json").write_text(json.dumps(artifact, separators=(",", ":")) + "\n")
    finally:
        connection.close()


if __name__ == "__main__":
    main()
