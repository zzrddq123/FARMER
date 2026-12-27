"""Offline coverage of the frozen residue tracks above each structure hit."""
from pathlib import Path
import sys
import unittest
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/reporting/python"))
from report_regions import region_view


class ReportRegions(unittest.TestCase):
    def setUp(self):
        self.bundle = {"protein": {"sequence_length": 16}}
        self.hit = {
            "evidence_id": 'STR-"<&',
            "query_domain_range": "3-5_10-14",
            "query_length": 8, "target_length": 20,
            "query_start": 2, "query_end": 7, "query_aligned": "AC-DTEF",
            "target_start": 5, "target_end": 10, "target_aligned": "ACED-FG",
        }
        self.overlay = {"queryMatched": [4, 5, 10, 12, 13], "hitMatched": [5, 6, 8, 9, 10]}

    def test_domain_and_gaps_preserve_distinct_query_and_hit_intervals(self):
        node = ElementTree.fromstring(region_view(self.hit, self.bundle, self.overlay))
        self.assertEqual(node.get("data-region-evidence-id"), self.hit["evidence_id"])
        self.assertEqual(node.findtext("p"), "Query 4–13 / 16 aa · Hit 5–10 / 20 aa · 5 matched residue pairs")
        svg = node.find("svg")
        tracks = svg.findall("rect[@fill='#e9eef2']")
        self.assertEqual([float(r.get("width")) for r in tracks], [472, 590])
        for fill, expected in [
            ("#006ad4", [(4, 5), (10, 10), (12, 13)]),
            ("#e54236", [(5, 6), (8, 10)]),
        ]:
            spans = svg.findall(f"rect[@fill='{fill}']")
            self.assertEqual([(int(r.get("data-start")), int(r.get("data-end"))) for r in spans], expected)
        self.assertEqual(len(svg.findall("path")), 2)

    def test_full_length_without_coordinates_keeps_the_frozen_correspondence(self):
        hit = dict(self.hit, query_domain_range="", query_length=16)
        node = ElementTree.fromstring(region_view(hit, self.bundle, None))
        self.assertEqual(node.findtext("p"), "Query 2–7 / 16 aa · Hit 5–10 / 20 aa · 5 matched residue pairs")
        self.assertEqual([r.findtext("title") for r in node.findall("svg/rect[@fill='#006ad4']")],
                         ["Query 2–4", "Query 6–7"])

    def test_rejects_display_data_from_a_different_alignment(self):
        for key in ("queryMatched", "hitMatched"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "Ribbon residues"):
                region_view(self.hit, self.bundle, {**self.overlay, key: [1, 2]})

    def test_invalid_intervals_and_alignment_never_produce_an_approximate_map(self):
        for changes in [
            {"query_domain_range": "bad"}, {"query_domain_range": "0-2_10-14"},
            {"query_domain_range": "3-5_5-9"}, {"query_domain_range": "3-5_13-17"},
            {"query_domain_range": ""}, {"query_length": 9},
            {"query_start": 0}, {"target_length": 9}, {"target_end": 9},
            {"target_aligned": "ACEDFG"}, {"target_aligned": "AC-EDFG"},
            {"query_aligned": "AC----", "target_aligned": "--EDFG", "query_end": 3, "target_end": 8},
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                region_view({**self.hit, **changes}, self.bundle)


if __name__ == "__main__":
    unittest.main()
