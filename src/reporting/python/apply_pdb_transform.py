#!/usr/bin/env python3
"""Apply a Foldseek t/u transform to every coordinate in a PDB file."""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("translation", help="three comma-separated values")
    parser.add_argument("rotation", help="nine comma-separated values, row-major Foldseek u")
    args = parser.parse_args()
    translation = np.asarray([float(value) for value in args.translation.split(",")], dtype=float)
    rotation = np.asarray([float(value) for value in args.rotation.split(",")], dtype=float).reshape(3, 3)
    if translation.size != 3 or rotation.size != 9:
        raise SystemExit("invalid Foldseek transform")
    lines = []
    for line in args.source.read_text().splitlines():
        if line.startswith("ATOM") or line.startswith("HETATM"):
            try:
                xyz = np.asarray([float(line[30:38]), float(line[38:46]), float(line[46:54])])
                out = rotation @ xyz + translation
                line = f"{line[:30]}{out[0]:8.3f}{out[1]:8.3f}{out[2]:8.3f}{line[54:]}"
            except ValueError:
                pass
        lines.append(line)
    args.output.write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
