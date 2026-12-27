"""Offline contracts for experimental backbone recovery from frozen evidence."""
import gzip
import hashlib
from importlib.util import find_spec
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/reporting/python"))
from pdb_backbone import restore_backbone
from report_geometry import ca_records

TARGET = "1abc-assembly2_B-2"
FROZEN = {
    1: ("ALA", (0., 0., 0.)), 2: ("MET", (3., 0., 0.)),
    3: ("GLY", (3., 4., 0.)), 4: ("SER", (3., 4., 3.)),
}


def assembly():
    # The first model is a mirror image. In the second model, author chain
    # X has an insertion, a selenomethionine and an annotated phosphoserine.
    lines = ["MODRES 1ABC SEP X   12  SER"]
    for model in (1, 2):
        lines.append(f"MODEL     {model:4d}")
        for i, (name, (x, y, z)) in FROZEN.items():
            key = ["  10 ", "  10A", "  11 ", "  12 "][i-1]
            name = {"MET": "MSE", "SER": "SEP"}.get(name, name)
            record = "HETATM" if name in ("MSE", "SEP") else "ATOM  "
            for j, atom in enumerate(("N", "CA", "C", "O")):
                xyz = (8 - y, 2 + x + j - 1, 3 + (-z if model == 1 else z))
                coords = "".join(f"{v:8.3f}" for v in xyz)
                lines.append(f"{record}{4*i+j:5d} {atom:^4} {name} X{key}   {coords}")
        lines.append("ENDMDL")
    return "\n".join(lines) + "\n"


class PdbBackboneTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.assets = Path(directory.name)
        self.cache = self.assets / "cache"

    def test_offline_and_invalid_targets_never_use_network(self):
        with patch("urllib.request.urlopen") as fetch:
            for value in ("", "0", "true"):
                with patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES=value):
                    with self.assertRaises(FileNotFoundError):
                        restore_backbone(TARGET, FROZEN, self.assets, self.cache)
            with patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES="1"):
                with self.assertRaises(ValueError):
                    restore_backbone("1abc-assembly2_../B", FROZEN, self.assets, self.cache)
            fetch.assert_not_called()

    def test_failed_download_is_not_repeated_for_later_hits(self):
        with patch.dict(os.environ, {}, clear=True), \
                patch("urllib.request.urlopen", side_effect=TimeoutError("network unavailable")) as fetch:
            with self.assertRaises(TimeoutError):
                restore_backbone(TARGET, FROZEN, self.assets, self.cache)
            with self.assertRaisesRegex(FileNotFoundError, "already attempted"):
                restore_backbone(TARGET, FROZEN, self.assets, self.cache)
            fetch.assert_called_once()
            self.assertFalse(self.cache.exists())

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_models_modifications_and_verified_offline_cache(self):
        packed = gzip.compress(assembly().encode())
        with patch.dict(os.environ, {}, clear=True), \
                patch("urllib.request.urlopen", return_value=io.BytesIO(packed)) as fetch:
            path, url = restore_backbone(TARGET, FROZEN, self.assets, self.cache)
            self.assertEqual(url, "https://files.rcsb.org/download/1ABC.pdb2.gz")
            fetch.assert_called_once_with(url, timeout=15)
        self.assertEqual((self.cache / (TARGET + ".pdb.gz")).read_bytes(), packed)
        evidence = json.loads((self.assets / "pdb_backbone_provenance.json").read_text())
        self.assertEqual(evidence["sourceModel"], 2)
        self.assertEqual(evidence["sourceAuthChain"], "X")
        self.assertEqual(evidence["labelChain"], "B-2")
        self.assertEqual(evidence["downloadSha256"], hashlib.sha256(packed).hexdigest())
        self.assertLess(evidence["frozenCaMaxErrorAngstrom"], 1e-10)
        text = path.read_text()
        self.assertEqual(len(text.splitlines()), 16)
        rows = ca_records(text)
        self.assertEqual({i: (n, tuple(p)) for i, (n, p) in rows.items()}, FROZEN)
        path.unlink()
        with patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES="0"), \
                patch("urllib.request.urlopen") as fetch:
            restored, _ = restore_backbone(TARGET, FROZEN, self.assets, self.cache)
            fetch.assert_not_called()
            self.assertEqual(restored.read_text(), text)

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_alternate_residue_selected_in_rotated_assembly(self):
        # The frozen positions are rotated and translated relative to this model.
        # N and C are shared. Both CA and O must come from the same conformer.
        def alternate(incomplete=False):
            for line in assembly().splitlines():
                atom = line[12:16].strip()
                if line[17:20] != "GLY" or atom not in ("CA", "O"):
                    yield line
                    continue
                yield line[:16] + "A" + line[17:30] + "  11.000" + line[38:]
                if not incomplete or atom != "O":
                    yield line[:16] + "B" + line[17:]

        self.cache.mkdir()
        cache = self.cache / (TARGET + ".pdb.gz")
        cache.write_bytes(gzip.compress("\n".join(alternate()).encode()))
        path, _ = restore_backbone(TARGET, FROZEN, self.assets, self.cache)
        lines = path.read_text().splitlines()
        self.assertEqual(len(lines), 16)
        self.assertTrue(all(line[16] == " " for line in lines))
        self.assertEqual(tuple(ca_records(path.read_text())[3][1]), FROZEN[3][1])
        oxygen, = [line for line in lines if line[17:20] == "GLY" and line[12:16].strip() == "O"]
        self.assertEqual(float(oxygen[38:46]), 4.)
        cache.write_bytes(gzip.compress("\n".join(alternate(incomplete=True)).encode()))
        with self.assertRaisesRegex(ValueError, "No complete PDB backbone"):
            restore_backbone(TARGET, FROZEN, self.assets, self.cache)

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_alternates_with_too_few_fixed_anchors(self):
        # Include modified residues and different correct labels along the chain.
        self.cache.mkdir()
        for labels in ({"ALA": "B", "GLY": "C"},
                       {"ALA": "A", "MSE": "B", "GLY": "B", "SEP": "A"}):
            with self.subTest(labels=labels):
                lines = []
                for line in assembly().splitlines():
                    label = labels.get(line[17:20])
                    if not label or line[12:16].strip() != "CA":
                        lines.append(line)
                        continue
                    for alt in sorted({"A", "B", label}):
                        x = line[30:38] if alt == label else "  13.000"
                        lines.append(line[:16] + alt + line[17:30] + x + line[38:])
                (self.cache / (TARGET + ".pdb.gz")).write_bytes(gzip.compress("\n".join(lines).encode()))
                path, _ = restore_backbone(TARGET, FROZEN, self.assets, self.cache)
                rows = ca_records(path.read_text())
                self.assertEqual({i: (n, tuple(p)) for i, (n, p) in rows.items()}, FROZEN)

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_shared_ca_keeps_only_one_sidechain(self):
        lines = []
        for line in assembly().splitlines():
            lines.append(line)
            if line[17:20] == "ALA" and line[12:16].strip() == "CA":
                for label, x in (("1", "  19.000"), ("A", "   8.000")):
                    lines.append(line[:12] + " CB " + label + line[17:30] + x + line[38:])
        self.cache.mkdir()
        (self.cache / (TARGET + ".pdb.gz")).write_bytes(gzip.compress("\n".join(lines).encode()))
        path, _ = restore_backbone(TARGET, FROZEN, self.assets, self.cache)
        sidechain, = [l for l in path.read_text().splitlines() if l[12:16].strip() == "CB"]
        self.assertEqual(sidechain[16], " ")
        self.assertEqual(float(sidechain[38:46]), 0.)

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_never_cache_or_display_incomplete_mismatched_or_mirrored_chain(self):
        text = assembly()
        invalid = {
            "missing oxygen": "\n".join(l for l in text.splitlines() if l[12:16].strip() != "O"),
            "wrong residue": text.replace("GLY", "TYR"),
            "mirror": text.split("ENDMDL")[0],
            "wrong position": text.replace("   6.000", "   6.200"),
            "missing last residue": "\n".join(l for l in text.splitlines() if "SEP" not in l),
        }
        for name, body in invalid.items():
            with self.subTest(name=name), patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES="1"), \
                    patch("urllib.request.urlopen", return_value=io.BytesIO(gzip.compress(body.encode()))):
                with self.assertRaisesRegex(ValueError, "No complete PDB backbone"):
                    restore_backbone(TARGET, FROZEN, self.assets, self.cache / name)
                self.assertFalse(list(self.assets.iterdir()))


if __name__ == "__main__":
    unittest.main()
