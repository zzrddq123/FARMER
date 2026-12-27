"""The temporal evaluator binds a benchmark independently of split sizes."""
import argparse
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "evaluator"))
sys.path.insert(0, str(ROOT / "scripts"))
import evaluate_candidate as scorer
from temporal_contract import with_hash
from dual_split_evaluator import score


class TemporalEvaluatorTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        group = self.root / "temporal_gold/all"
        public = group / "public"
        public.mkdir(parents=True)
        (group / "evaluator_private").mkdir()
        self.manifest = {"suiteId": scorer.SUITE_ID, "targetCount": 3}
        self.private = self.root / "private.manifest.json"
        self.private.write_text(json.dumps(with_hash(self.manifest)))
        manifest = with_hash(self.manifest)
        (public / "manifest.json").write_text(json.dumps(manifest))
        terms = [{"goId": f"GO:{index:07d}", "aspect": aspect}
                 for index, aspect in enumerate(scorer.ASPECTS, start=1)]
        (public / "go-basic.obo").write_text("data-version: test\n" + "".join(
            f"[Term]\nid: {t['goId']}\nnamespace: {t['aspect']}\n" for t in terms))
        (public / "IA.tsv").write_text("".join(f"{t['goId']}\t1\n" for t in terms))
        names = ["one", "two", "three"]
        (public / "targets.fasta").write_text("".join(f">{name}\nX\n" for name in names))
        gold = with_hash({**self.manifest, "publicManifestHash": manifest["canonicalHash"],
                          "cases": [{"proteinId": name, "terms": terms, "scoredAspects": scorer.ASPECTS,
                                     "subsetByAspect": {}} for name in names]})
        (group / "evaluator_private/gold.json").write_text(json.dumps(gold))
        (self.root / "all.tsv").write_text("target_id\tgo_id\tscore\n" + "".join(
            f"one\t{t['goId']}\t1.0\n" for t in terms))

    def evaluate(self, ids=None):
        selection = None
        if ids is not None:
            selection = self.root / "ids.txt"
            selection.write_text("\n".join(ids))
        return scorer.evaluate(argparse.Namespace(
            private=self.root, predictions=self.root, output=self.root / "report.json",
            target_ids=selection))

    def test_selection_and_default_use_the_manifest(self):
        for ids, count in ((["one"], 1), (["two", "three"], 2), (None, 3)):
            with self.subTest(ids=ids):
                report = self.evaluate(ids)
                primary = report["primary"]
                self.assertEqual(report["suiteId"], "farmer-temporal-v1")
                self.assertEqual(report["schemaVersion"], "farmer-temporal-evaluation.v3")
                self.assertNotIn("diagnostics", report)
                self.assertEqual(primary["metric"]["metricId"], "ontology_mean_fmax")
                scores = primary["allScored"]["metrics16"]
                for metric in ("Fmax", "AUPR", "IA-wFmax"):
                    expected = sum(scores[f"{aspect}:{metric}"] for aspect in scorer.ASPECTS) / 3
                    self.assertAlmostEqual(scores[f"ontology_mean:{metric}"], expected)
                self.assertEqual(primary["targetIdSubset"], sorted(ids) if ids else None)
                self.assertEqual(primary["allScored"]["counts"]["overall"]["proteinCount"], count)
                self.assertEqual(primary["combined"]["scored_targets"]["pooledReoptimized"], primary["allScored"])
                self.assertEqual(primary["allScored"]["membershipId"], "scored_targets")
        self.assertEqual(self.evaluate(["one"])["primary"]["metric"]["value"], 1.0)
        self.assertEqual(self.evaluate(["two", "three"])["primary"]["metric"]["value"], 0.0)

    def test_split_evaluator_uses_only_the_selected_ids(self):
        original = set(self.root.iterdir())
        output = self.root / "split.json"
        metric, report = score(self.root / "all.tsv", [{"proteinId": "one"}], ROOT, self.root, output)
        self.assertEqual(metric, 1.0)
        self.assertEqual(report["counts"]["overall"]["proteinCount"], 1)
        self.assertEqual(set(self.root.iterdir()), original | {output})

    def test_known_ancestor_is_masked_in_both_gold_and_predictions(self):
        group = self.root / "temporal_gold/all"
        ontology = group / "public/go-basic.obo"
        ontology.write_text(ontology.read_text().replace(
            "id: GO:0000001\n", "id: GO:0000001\nis_a: GO:0000004\n"
        ) + "[Term]\nid: GO:0000004\nnamespace: molecular_function\n")
        path = group / "evaluator_private/gold.json"
        gold = json.loads(path.read_text())
        del gold["canonicalHash"]
        case = gold["cases"][0]
        case["knownTerms"] = [{"goId": "GO:0000004", "aspect": "molecular_function"}]
        case["subsetByAspect"]["molecular_function"] = "PK"
        path.write_text(json.dumps(with_hash(gold)))
        (self.root / "all.tsv").write_text("target_id\tgo_id\tscore\none\tGO:0000004\t1.0\n")
        scope = self.evaluate(["one"])["primary"]["allScored"]["scopes"]["molecular_function"]
        self.assertEqual(scope["Fmax"], 0.0)
        self.assertEqual(scope["FmaxCoverage"], 0.0)

    def test_mismatched_manifest_is_rejected(self):
        for invalid in ({"suiteId": "other"}, {"targetCount": 2}):
            self.private.write_text(json.dumps(with_hash({**self.manifest, **invalid})))
            with self.assertRaises(scorer.CanonicalEvaluationError):
                self.evaluate()

    def test_unknown_target_is_rejected(self):
        with self.assertRaisesRegex(scorer.CanonicalEvaluationError, "unknown targets"):
            self.evaluate(["one", "unknown"])
