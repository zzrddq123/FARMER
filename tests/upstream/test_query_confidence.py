"""Report colours use declared, residue-specific prediction confidence."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))
from cif_to_pdb import convert_mmcif_to_pdb
from query_confidence import query_confidence

PDB = ("ATOM      1  CA  MET A   1       1.000   2.000   3.000  1.00 82.50           C\n"
       "ATOM      2  CA  GLY A   2       1.000   2.000   4.000  1.00 37.19           C\n")


class QueryConfidenceTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.pdb = self.root / "query.pdb"
        self.pdb.write_text(PDB)

    def test_b_factors_need_provenance_and_experiments_stay_neutral(self):
        self.assertIsNone(query_confidence(self.pdb, self.pdb))
        self.assertEqual(query_confidence(self.pdb, self.pdb, True)["scores"], {"A:1:": 82.5, "A:2:": 37.19})
        for header in ("EXPDTA    X-RAY DIFFRACTION", "EXPDTA    SOLUTION NMR"):
            self.pdb.write_text(header + "\nREMARK   1 ALPHAFOLD MODEL\n" + PDB)
            self.assertIsNone(query_confidence(self.pdb, self.pdb, True))

    def test_headers_and_invalid_values(self):
        for title, source in (("TITLE     ALPHAFOLD MONOMER V2.0 PREDICTION", "alphafold_plddt"),
                              ("REMARK   1 B-FACTOR COLUMN CONTAINS pLDDT", "pdb_plddt"),
                              ("TITLE     SIMPLEFOLD MODEL", "simplefold_plddt")):
            self.pdb.write_text(title + "\n" + PDB)
            self.assertEqual(query_confidence(self.pdb, self.pdb)["source"], source)
        for value in ("-1.00", "  NaN", "   inf", "101.00"):
            self.pdb.write_text(PDB.replace(" 82.50", value.rjust(6)))
            self.assertIsNone(query_confidence(self.pdb, self.pdb, True))

    def test_headerless_structures_can_use_their_inventory(self):
        folder = self.root / "structures"
        folder.mkdir()
        original = folder / "a.pdb"
        original.write_text(PDB)
        table = self.root / "proteins.tsv"
        header = "protein_id\tlength\tstructure_source\n"
        row = "a\t2\tSimpleFold 3B\n"
        table.write_text(header + row)
        self.assertEqual(query_confidence(original, self.pdb)["source"], "simplefold_plddt")
        for body in (row + row, "b\t2\tSimpleFold 3B\n", "a\t3\tSimpleFold 3B\n", "a\t2\tPDB\n"):
            table.write_text(header + body)
            self.assertIsNone(query_confidence(original, self.pdb))

    def test_modelcif_maps_local_metric_to_author_chain_number_and_insertion(self):
        source = self.root / "query.mmcif"
        data = """data_prediction
loop_
_atom_site.group_PDB
_atom_site.label_atom_id
_atom_site.label_comp_id
_atom_site.label_asym_id
_atom_site.label_seq_id
_atom_site.auth_asym_id
_atom_site.auth_seq_id
_atom_site.pdbx_PDB_ins_code
_atom_site.Cartn_x
_atom_site.Cartn_y
_atom_site.Cartn_z
ATOM CA MET X 1 A 10 ? 0 0 0
ATOM CA GLY X 2 A 10 B 1 2 3
ATOM CA TRP Y 1 B 10 ? 3 4 5
#
loop_
_ma_qa_metric.id
_ma_qa_metric.name
_ma_qa_metric.type
_ma_qa_metric.mode
2 pLDDT pLDDT global
3 'Predicted LDDT' pLDDT local
4 PAE PAE local
#
loop_
_ma_qa_metric_local.model_id
_ma_qa_metric_local.label_asym_id
_ma_qa_metric_local.label_seq_id
_ma_qa_metric_local.metric_id
_ma_qa_metric_local.metric_value
1 X 1 4 7
1 Y 1 3 76
2 X 1 3 22
1 X 2 3 0
1 X 1 3
90.001
#
"""
        source.write_text(data)
        convert_mmcif_to_pdb(source, self.pdb)
        self.pdb.write_text("".join(l for l in self.pdb.read_text().splitlines(True) if l[21:22] == "A"))
        self.assertEqual(query_confidence(source, self.pdb),
                         {"source": "modelcif_plddt", "scores": {"A:10:": 90.001, "A:10:B": 0.0}})
        for invalid in ("90.001\n1 X 1 3 30", "inf", "-0.1"):
            source.write_text(data.replace("90.001", invalid))
            self.assertIsNone(query_confidence(source, self.pdb))
        source.write_text(data.replace("pLDDT local", "PAE local"))
        self.assertIsNone(query_confidence(source, self.pdb))
