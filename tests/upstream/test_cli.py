"""Test the public launcher with isolated credentials and a loopback HTTP server."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from jev_fixture import jev_server, local_env

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "farmer"


class FarmerCLITests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="farmer cli ")
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def call(self, *args, cli=CLI, check=True, env=None):
        # A developer's private model profile must never enter a CLI test.
        if cli == CLI and args[0] in ("predict", "rank", "evidence", "check") and "--help" not in args:
            args = (*args, "--config", ROOT / "configs/farmer.json")
        return subprocess.run(
            [cli, *args], cwd=self.folder, capture_output=True, text=True, timeout=60, check=check,
            env={**(env or local_env(self.folder)), "PATH": str(self.folder) + os.pathsep + os.environ["PATH"]},
        )

    def test_help_and_unknown_commands(self):
        for cmd in ("setup", "predict", "evidence", "rank", "check",
                    "improve", "improve prepare", "improve start", "improve status", "improve verify"):
            with self.subTest(command=cmd):
                result = self.call(*cmd.split(), "--help")
                self.assertIn("./farmer " + cmd, result.stdout)
                self.assertNotIn(" -- --", result.stdout)
                if cmd in ("predict", "evidence"):
                    self.assertIn("--plm", result.stdout)
                    self.assertNotIn("--biolm", result.stdout)
                    self.assertNotIn("--observations", result.stdout)
                self.assertNotRegex(result.stdout, r"(--mode\b|--report-mode|\bmock\b)")
        self.assertIn("improve prepare", self.call("improve", "help").stdout)
        for args in (("demo",), ("unknown",), ("improve", "unknown"), ("improve", "start")):
            self.assertEqual(self.call(*args, check=False).returncode, 2)

    def test_help_does_not_require_node_packages(self):
        cli = Path(shutil.copy(CLI, self.folder))
        self.assertIn("./farmer rank", self.call("rank", "--help", cli=cli).stdout)
        result = self.call("predict", "--fasta", "input", cli=cli, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("./farmer setup", result.stderr)

    def test_reports_are_only_offered_through_predict(self):
        self.assertNotRegex(self.call("--help").stdout, r"(?m)^\s*report\s")
        help_text = self.call("predict", "--help").stdout
        self.assertIn("--go-only", help_text)
        self.assertIn("--report", help_text)
        self.assertNotIn("--no-report", help_text)
        self.assertNotIn("report", json.loads((ROOT / "package.json").read_text())["scripts"])
        result = self.call("report", "--help", check=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("Unknown FARMER command", result.stderr)

    def test_prediction_outputs_are_mutually_exclusive(self):
        out = self.folder / "unused"
        result = self.call("predict", "--fasta", "query.fasta", "--output", out,
                           "--go-only", "--report", check=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("not allowed with argument", result.stderr)
        self.assertIn("--go-only", result.stderr)
        self.assertIn("--report", result.stderr)
        self.assertFalse(out.exists())

    def test_missing_keys_stop_before_retrieval_or_billing(self):
        out = self.folder / "unused"
        for args in (("predict", "--fasta", "input"), ("rank", "--evidence-bundle", "input")):
            result = self.call(*args, "--output", out, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("JEV_API_KEY", result.stderr)
            self.assertNotIn("AI_GATEWAY_API_KEY", result.stderr)
            self.assertFalse(out.exists())
        with jev_server(self.folder) as (env, requests):
            result = self.call("predict", "--fasta", "input", "--report", "--output", out, env=env, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("FARMER_REPORT_API_KEY", result.stderr)
            self.assertEqual(requests, [])
            self.assertFalse(out.exists())

    def test_removed_options_never_start_scoring(self):
        with jev_server(self.folder) as (env, requests):
            for command, option in (("predict", "--mode"), ("predict", "--report-mode"),
                                    ("rank", "--mode")):
                result = self.call(command, option, "mock", check=False, env=env)
                self.assertNotEqual(result.returncode, 0)
            self.assertEqual(requests, [])

    def test_improve_preserves_worker_dispatch_and_exit_code(self):
        cli = Path(shutil.copy(CLI, self.folder))
        stub = self.folder / "farmer-agent"
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nexit 17\n')
        stub.chmod(0o755)
        for action in ("start", "status", "verify"):
            task = "production-start" if action == "start" else action
            option = "--profile" if action == "start" else "--campaign-dir"
            result = self.call("improve", action, option, "a b", cli=cli, check=False)
            self.assertEqual(result.returncode, 17)
            self.assertEqual(result.stdout.splitlines(), ["rsi", "autonomous-rsi-" + task, option, "a b"])
            self.call("improve", action, option, "a b", "--help", cli=cli)

    def test_predict_and_standalone_ranking_agree(self):
        query = "tests/upstream/fixtures"
        run, ranked = self.folder / "my run", self.folder / "new ranking"
        with jev_server(self.folder) as (env, requests):
            result = self.call("predict", "--fasta", f"{query}/query.fasta", "--structure", f"{query}/query.cif",
                               "--observations", f"{query}/observations.json", "--portable", "--output", run,
                               env=env, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("go_level_ranked_predictions.tsv", result.stdout)
            self.assertNotIn("test-only", result.stdout + result.stderr)
            self.call("rank", "--evidence-bundle", run / "query/evidence/evidence_bundle.json",
                      "--output", ranked, env=env)
            self.assertEqual(len(requests), 6)
            self.assertEqual(requests[:3], requests[3:])
        self.assertFalse((run / "report").exists())
        manifest = json.loads((ranked / "run_manifest.json").read_text())
        self.assertEqual(manifest["mode"], "live")
        self.assertEqual(manifest["status"], "complete")
        self.assertEqual(manifest["rankingOntologyMode"], "empty")
        name = "go_level_ranked_predictions.tsv"
        self.assertEqual((ranked / name).read_bytes(), (run / "prediction" / name).read_bytes())

    def test_prediction_with_no_candidates_writes_report_without_model_requests(self):
        query = ROOT / "tests/upstream/fixtures"
        observations = json.loads((query / "observations.json").read_text())
        observations.update(sequence_hits=[], structure_hits=[], uniprot_annotations=[])
        observations["biolm"]["candidates"] = []
        for model in observations["biolm"]["models"]:
            model["neighbors"] = []
        source = self.folder / "observations.json"
        source.write_text(json.dumps(observations))
        run = self.folder / "empty"
        structure = self.folder / "query.cif"
        structure.write_text((query / "query.cif").read_text() + """
_ma_qa_metric.id 9
_ma_qa_metric.mode local
_ma_qa_metric.type pLDDT
loop_
_ma_qa_metric_local.label_asym_id
_ma_qa_metric_local.label_seq_id
_ma_qa_metric_local.metric_id
_ma_qa_metric_local.metric_value
A 1 9 90.001
A 2 9 45.5
#
""")
        with jev_server(self.folder) as (env, requests):
            env.update(FARMER_REPORT_API_KEY="test-only", FARMER_REPORT_API_URL=env["JEV_API_URL"])
            result = self.call("predict", "--fasta", query / "query.fasta", "--structure", structure,
                               "--observations", source, "--portable", "--report", "--output", run,
                               env=env, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(requests, [])
        self.assertEqual(json.loads((run / "report/run_manifest.json").read_text())["status"], "no_candidates")
        html = (run / "report/function_prediction_report.html").read_text()
        self.assertIn('class="plddt-legend"', html)
        viewer = json.loads(html.split('id="structure-viewer-data">')[1].split("</script>")[0])
        self.assertEqual(viewer["plddtSource"], "modelcif_plddt")
        self.assertEqual(viewer["residuePlddt"], {"A:1:": 90.001, "A:2:": 45.5})
        self.assertAlmostEqual(viewer["meanPlddt"], 67.7505)
