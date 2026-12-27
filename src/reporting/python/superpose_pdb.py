#!/usr/bin/env python3
"""Superpose a Foldseek reference PDB onto a query PDB for report visualization.

This is a presentation-only post-processing step. It does not alter the locked
EvidenceBundle or any Jev artifact. The small, deterministic search over
residue-index offsets handles the short terminal indels common in PDB chains.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np


def ca_points(path: Path) -> np.ndarray:
    rows = []
    for line in path.read_text().splitlines():
        if not (line.startswith("ATOM") or line.startswith("HETATM")):
            continue
        if line[12:16].strip().upper() != "CA":
            continue
        try:
            rows.append([float(line[30:38]), float(line[38:46]), float(line[46:54])])
        except ValueError:
            continue
    return np.asarray(rows, dtype=float)


def fit(query: np.ndarray, reference: np.ndarray) -> tuple[np.ndarray, float]:
    """Return a row-vector transform and RMSD for the best offset pair."""
    if len(query) < 3 or len(reference) < 3:
        raise ValueError("insufficient CA atoms")
    best = None
    max_offset = min(24, max(len(query), len(reference)))
    for qoff in range(max_offset + 1):
        for roff in range(max_offset + 1):
            n = min(len(query) - qoff, len(reference) - roff)
            if n < 12:
                continue
            q = query[qoff : qoff + n]
            r = reference[roff : roff + n]
            qc = q.mean(axis=0)
            rc = r.mean(axis=0)
            h = (r - rc).T @ (q - qc)
            u, _, vt = np.linalg.svd(h)
            d = np.linalg.det(vt.T @ u.T)
            correction = np.eye(3)
            correction[2, 2] = -1.0 if d < 0 else 1.0
            rot = vt.T @ correction @ u.T
            aligned = (r - rc) @ rot + qc
            rmsd = float(np.sqrt(np.mean(np.sum((aligned - q) ** 2, axis=1))))
            if best is None or rmsd < best[0]:
                best = (rmsd, rc, qc, rot)
    if best is None:
        raise ValueError("no usable CA alignment")
    rmsd, rc, qc, rot = best
    return np.asarray([*rc, *qc, *rot.reshape(-1)]), rmsd


def transform_line(line: str, params: np.ndarray) -> str:
    if not (line.startswith("ATOM") or line.startswith("HETATM")):
        return line
    try:
        xyz = np.asarray([float(line[30:38]), float(line[38:46]), float(line[46:54])])
    except ValueError:
        return line
    rc = params[0:3]
    qc = params[3:6]
    rot = params[6:15].reshape(3, 3)
    out = (xyz - rc) @ rot + qc
    return f"{line[:30]}{out[0]:8.3f}{out[1]:8.3f}{out[2]:8.3f}{line[54:]}"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("query", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    params, rmsd = fit(ca_points(args.query), ca_points(args.reference))
    args.output.write_text("\n".join(transform_line(line, params) for line in args.reference.read_text().splitlines()) + "\n")
    print(f"rmsd={rmsd:.4f}")


if __name__ == "__main__":
    main()
