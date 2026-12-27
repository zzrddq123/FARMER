"""Convert the model-1 atom loop of a protein mmCIF to fixed-width PDB."""
from __future__ import annotations

import argparse
import math
import shlex
from pathlib import Path


def category_rows(path: Path, category: str):
    """Accumulate *tokens*, so an atom may span arbitrary physical lines."""
    prefix = "_" + category + "."
    single = {}
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if line.lstrip().startswith(prefix):
                # A single metric may be defined using individual data items.
                fields = shlex.split(line, comments=True)
                if len(fields) == 2:
                    single[fields[0][len(prefix):]] = fields[1]
            if line.strip().lower() != "loop_":
                continue
            headers = []
            for line in handle:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if not stripped.startswith("_"):
                    break
                headers.append(stripped.split()[0])
            if not headers or not all(h.startswith(prefix) for h in headers):
                continue
            index = {h.split(".", 1)[1]: i for i, h in enumerate(headers)}
            if len(index) != len(headers):
                raise ValueError(f"Duplicate {category} column")
            from itertools import chain
            tokens = []
            for row in chain((line,), handle):
                stripped = row.strip()
                if (stripped.lower() in {"loop_", "stop_"} or
                        stripped.startswith(("_", "data_"))):
                    break
                if row.startswith(";"):
                    raise ValueError(f"Multiline text fields in {category} are unsupported")
                if not stripped or stripped.startswith("#"):
                    continue
                tokens.extend(shlex.split(row, comments=True))
                while len(tokens) >= len(index):
                    yield index, tokens[:len(index)]
                    del tokens[:len(index)]
            if tokens:
                raise ValueError(f"Partial {category} row in {path}")
            return
    if single and category != "atom_site":
        yield {name: i for i, name in enumerate(single)}, list(single.values())


def atom_site_rows(path: Path):
    rows = category_rows(path, "atom_site")
    first = next(rows, None)
    if first is None:
        raise ValueError(f"No atom_site loop in {path}")
    yield first
    yield from rows


def convert_mmcif_to_pdb(source: Path, destination: Path) -> dict:
    lines, models, residues = [], set(), set()
    for idx, row in atom_site_rows(source):
        def field(*names: str, default=None):
            for name in names:
                if name in idx and row[idx[name]] not in {".", "?"}:
                    return row[idx[name]]
            if default is None:
                raise ValueError(f"Missing atom_site.{names[0]}")
            return default

        model = int(field("pdbx_PDB_model_num", default="1"))
        models.add(model)
        if model != 1:
            continue
        record = field("group_PDB", default="ATOM").upper()
        atom = field("auth_atom_id", "label_atom_id")
        alt = field("label_alt_id", default=" ")
        element = field("type_symbol", default="").upper()
        residue = field("auth_comp_id", "label_comp_id")
        chain_id = field("auth_asym_id", "label_asym_id", default="A")
        number = int(field("auth_seq_id", "label_seq_id"))
        insertion = field("pdbx_PDB_ins_code", default=" ")
        serial = len(lines) + 1
        fields = (float(field("Cartn_x")), float(field("Cartn_y")), float(field("Cartn_z")),
                  float(field("occupancy", default="1")), float(field("B_iso_or_equiv", default="0")))
        if not all(map(math.isfinite, fields)):
            raise ValueError("Non-finite atom field")
        x, y, z, occupancy, b = fields
        if (record not in {"ATOM", "HETATM"} or len(element) > 2 or len(atom) > 4 or
                len(residue) > 3 or max(map(len, [chain_id, insertion, alt])) > 1 or
                serial > 99999 or len(str(number)) > 4):
            raise ValueError(f"Atom {serial} cannot be represented in PDB format")
        name = f" {atom:<3}" if len(element) == 1 and len(atom) < 4 else f"{atom:<4}"
        line = (f"{record:<6}{serial:5d} {name}{alt}{residue:>3} {chain_id}{number:4d}{insertion}   "
                f"{x:8.3f}{y:8.3f}{z:8.3f}{occupancy:6.2f}{b:6.2f}          {element:>2}")
        if len(line) != 78:
            raise ValueError(f"Atom {serial} exceeds PDB field width")
        lines.append(line)
        if atom == "CA" and alt in {" ", "A"}:
            residues.add((chain_id, number, insertion))
    if not lines:
        raise ValueError(f"No model-1 atoms in {source}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text("\n".join([*lines, "TER", "END", ""]), encoding="ascii")
    return {"atomCount": len(lines), "caResidueCount": len(residues),
            "modelsObserved": sorted(models), "sourceFormat": "mmCIF", "runtimeFormat": "PDB"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    print(convert_mmcif_to_pdb(args.source, args.destination))
