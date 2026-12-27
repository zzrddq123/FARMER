#!/usr/bin/env python3
"""Build an ordered local index of reference embeddings, one shard at a time."""
from __future__ import annotations

import argparse
import hashlib
import tempfile
from pathlib import Path

from build_full_biolm_evidence import MODELS, fasta
from evidence_pipeline import sha256_file, write_json
from farmer_evidence import ROOT, embed_sequences


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fasta", type=Path, required=True)
    parser.add_argument("--models", type=Path, default=ROOT / "resources/models/plm")
    parser.add_argument("--index", type=Path, default=ROOT / "resources/databases/plm")
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--shard-size", type=int, default=2000)
    args = parser.parse_args()
    import numpy as np

    rows = list(fasta(args.fasta))
    if not rows or args.shard_size < 1 or len({identifier for identifier, _ in rows}) != len(rows):
        parser.error("Expected a positive shard size and unique reference identifiers")
    index = args.index.resolve()
    index.mkdir(parents=True, exist_ok=False)
    refs = [{"id": identifier, "sequence_sha256": hashlib.sha256(seq.encode()).hexdigest()}
            for identifier, seq in rows]
    write_json(index / "references.json", refs)
    arrays = {}
    for start in range(0, len(rows), args.shard_size):
        with tempfile.TemporaryDirectory(dir=index) as tmp:
            directory = Path(tmp)
            sequences = [s for _, s in rows[start:start + args.shard_size]]
            embed_sequences(args.models.resolve(), sequences, directory, args.device)
            for model in MODELS:
                part = np.load(directory / f"{model}.npy", allow_pickle=False)
                if model not in arrays:
                    arrays[model] = np.lib.format.open_memmap(
                        index / f"{model}.npy", mode="w+", dtype="float32", shape=(len(rows), part.shape[1])
                    )
                arrays[model][start:start + len(sequences)] = part
                arrays[model].flush()
    files = ["references.json", *(f"{m}.npy" for m in MODELS)]
    write_json(index / "manifest.json", {
        "schema": "biolm-index.v1", "count": len(rows), "fasta_sha256": sha256_file(args.fasta),
        "pooling": "residue-weighted-1022-chunks-l2.v1",
        "worker_sha256": sha256_file(ROOT / "python/biolm_embed.py"),
        "files": {name: sha256_file(index / name) for name in files},
        "shapes": {f"{m}.npy": list(array.shape) for m, array in arrays.items()},
    })


if __name__ == "__main__":
    main()
