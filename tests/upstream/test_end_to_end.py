"""Run a nonempty prediction through both model interfaces on loopback only."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from jev_fixture import jev_server, local_env

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests/upstream/fixtures"
sys.path.insert(0, str(ROOT / "tests/reporting"))
from report_fixture import replies, report_server


class PredictionReportTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.profile = self.home / "farmer.local.json"
        self.config = json.loads((ROOT / "configs/farmer.json").read_bytes())
        env, self.rank_requests = self.enterContext(jev_server(self.home))
        self.config["jev"].update(modelId="fixture/decision", apiKey=env["JEV_API_KEY"],
                                  apiUrl=env["JEV_API_URL"])

    def run_cli(self, out, command, *args):
        self.profile.write_text(json.dumps(self.config))
        result = subprocess.run(
            [ROOT / "farmer", command, "--config", self.profile, *args],
            cwd=self.home, env=local_env(self.home), capture_output=True, text=True, timeout=90,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for service in ("jev", "report"):
            key = self.config[service]["apiKey"]
            if key:
                self.assertNotIn(key, result.stdout + result.stderr)
                for path in out.rglob("*"):
                    if path.is_file():
                        self.assertNotIn(key.encode(), path.read_bytes(), str(path))

    def predict(self, name, *flags, structure=None):
        out = self.home / name
        self.run_cli(out, "predict", "--portable", "--fasta", FIXTURES / "query.fasta",
                     "--structure", structure or FIXTURES / "query.cif", "--observations", FIXTURES / "observations.json",
                     "--output", out, *flags)
        self.assertTrue(all(item["model"] == "fixture/decision" for item in self.rank_requests))
        self.assertIn(b"GO:0005524", (out / "prediction/go_level_ranked_predictions.tsv").read_bytes())
        return out

    def enable_service(self, transport, enabled):
        script = replies("GO:0005524", annotation="ANN-UP-P00001", sequence="SEQ-01",
                         structure="STR-FULL-SP-01", other_terms=["GO:0006355", "GO:0005737"])
        key = "report-fixture-credential"
        url, calls = self.enterContext(report_server(transport, script, key=key))
        self.config["report"].update(enabled=enabled, modelId="fixture/report", transport=transport,
                                     apiKey=key, apiUrl=url, reasoningEffort="low")
        return calls

    def check_report(self, out, calls):
        self.assertEqual(len(calls), 5)
        self.assertTrue(all(item["model"] == "fixture/report" for item in calls))
        report = out / "report"
        html = (report / "function_prediction_report.html").read_text()
        self.assertIn('data-functional-resolution="broad"', html)
        self.assertIn("GO:0005524", html)
        self.assertEqual((report / "locked_jev/go_level_ranked_predictions.json").read_bytes(),
                         (out / "prediction/go_level_ranked_predictions.json").read_bytes())
        manifest = json.loads((report / "run_manifest.json").read_bytes())
        self.assertEqual(manifest["status"], "completed")
        self.assertEqual(manifest["transport"], self.config["report"]["transport"])

    def test_report_flag_preserves_go_results(self):
        only = self.predict("GO only")
        self.assertFalse((only / "report").exists())
        self.assertEqual(len(self.rank_requests), 3)
        calls = self.enable_service("responses", enabled=False)
        structures = self.home / "structures"
        structures.mkdir()
        prediction = structures / "test.pdb"
        prediction.write_bytes((only / "query/input/structure.pdb").read_bytes())
        (self.home / "proteins.tsv").write_text("protein_id\tlength\tstructure_source\ntest\t5\tSimpleFold 3B\n")
        both = self.predict("GO and report", "--report", structure=prediction)
        self.check_report(both, calls)
        inputs = json.loads((both / "report/report_render_inputs.json").read_text())
        html = (both / "report/function_prediction_report.html").read_text()
        viewer = json.loads(html.split('id="structure-viewer-data">')[1].split("</script>")[0])
        self.assertEqual(viewer["plddtSource"], "simplefold_plddt")
        self.assertEqual(viewer["residuePlddt"], inputs["queryConfidence"]["scores"])
        self.assertAlmostEqual(viewer["meanPlddt"], 70.8)
        self.assertTrue(all(item["reasoning"] == {"effort": "low"} for item in calls))
        self.assertEqual(self.rank_requests[3:], self.rank_requests[:3])
        tsv = "prediction/go_level_ranked_predictions.tsv"
        self.assertEqual((only / tsv).read_bytes(), (both / tsv).read_bytes())

    def test_unlabelled_pdb_can_declare_confidence(self):
        calls = self.enable_service("responses", enabled=True)
        original = self.predict("original", "--go-only")
        out = self.predict("report", "--plddt-from-b-factor", structure=original / "query/input/structure.pdb")
        self.check_report(out, calls)
        inputs = json.loads((out / "report/report_render_inputs.json").read_text())
        self.assertEqual(inputs["queryConfidence"]["source"], "pdb_plddt")
        self.assertEqual(inputs["queryConfidence"]["scores"]["A:2:"], 69)
        self.assertEqual(self.rank_requests[3:], self.rank_requests[:3])

    def test_go_only_overrides_enabled_report(self):
        calls = self.enable_service("chat-completions", enabled=True)
        only = self.predict("rankings", "--go-only")
        self.assertFalse((only / "report").exists())
        self.assertEqual(calls, [])
        both = self.predict("configured report")
        self.assertNotIn("Mean pLDDT", (both / "report/function_prediction_report.html").read_text())
        self.check_report(both, calls)
        tsv = "prediction/go_level_ranked_predictions.tsv"
        self.assertEqual((only / tsv).read_bytes(), (both / tsv).read_bytes())
        self.assertTrue(all("messages" in item and "reasoning" not in item for item in calls))
        self.assertEqual(len(self.rank_requests), 6)

    def test_saved_prediction_cannot_start_a_standalone_report(self):
        calls = self.enable_service("chat-completions", enabled=False)
        original = self.predict("prediction")
        result = subprocess.run(
            [ROOT / "farmer", "report", "--config", self.profile, "--run", original],
            cwd=self.home, env=local_env(self.home), capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("Unknown FARMER command", result.stderr)
        self.assertEqual(len(self.rank_requests), 3)
        self.assertEqual(calls, [])
        self.assertFalse((original / "report").exists())

    def test_standalone_ranking_uses_the_prediction_profile(self):
        original = self.predict("prediction")
        ranked = self.home / "ranking"
        self.run_cli(ranked, "rank", "--evidence-bundle", original / "query/evidence/evidence_bundle.json",
                     "--output", ranked)
        self.assertEqual(self.rank_requests[3:], self.rank_requests[:3])
        name = "go_level_ranked_predictions.tsv"
        self.assertEqual((original / "prediction" / name).read_bytes(), (ranked / name).read_bytes())
