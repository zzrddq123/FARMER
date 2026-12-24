"""Prediction profiles use only bundled fixtures in these tests."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from jev_fixture import jev_server, local_env

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).parent / "fixtures"
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(ROOT / "scripts"))

import farmer_config as settings
import jev_go_level_evaluator as evaluator
from resource_check import missing_resources
from model_settings import stage_env


class PredictionSettingsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.file = self.base / "profile.json"
        self.local = self.base / "resources.local.json"
        self.enterContext(patch.object(settings, "LOCAL", self.local))
        self.personal = self.base / "farmer.local.json"
        self.enterContext(patch.object(settings, "PERSONAL", self.personal))
        self.config = settings.load_settings(ROOT / "configs/farmer.json", portable=True)
        self.file.write_text(json.dumps(self.config))

    def test_setup_preserves_private_settings_and_uses_one_profile(self):
        self.assertTrue(settings.initialise_settings())
        self.assertEqual(self.personal.stat().st_mode & 0o777, 0o600)
        raw = settings.read(self.personal)
        self.assertNotIn("sha256", json.dumps(raw).lower())
        raw["jev"]["apiKey"] = "private-jev"
        raw["report"].update(enabled=True, apiKey="private-report", modelId="report-model",
                             apiUrl="https://reports.example.org/v1/responses")
        raw["retrieval"]["paths"]["blast_db"] = "chosen/path"
        raw["rankingOntologyMode"] = "full"
        self.personal.write_text(json.dumps(raw))
        self.local.write_text(json.dumps({"paths": {"blast_db": "old/path"}}))
        self.assertFalse(settings.initialise_settings())
        self.assertEqual(settings.read(self.personal), raw)
        credentials = {}
        cfg = settings.load_settings(credentials=credentials)
        self.assertEqual(cfg["reportMode"], "live")
        self.assertEqual(cfg["reportModelId"], "report-model")
        self.assertEqual(cfg["retrieval"]["paths"]["blast_db"], "chosen/path")
        self.assertEqual(cfg["rankingOntologyMode"], "full")
        self.assertEqual(settings.load_settings(portable=True)["reportMode"], "off")
        self.assertEqual(settings.load_settings(self.file)["reportMode"], "off")
        self.assertEqual(settings.load_settings(report_mode="off")["reportMode"], "off")
        self.assertEqual(credentials, {"jev": "private-jev", "report": "private-report"})
        self.assertNotIn("private-", json.dumps(cfg))
        self.assertNotIn("apiKey", json.dumps(cfg))
        ranking = stage_env("rank", cfg, credentials, {})
        reporting = stage_env("report", cfg, credentials, {})
        self.assertEqual(ranking["JEV_API_KEY"], "private-jev")
        self.assertEqual(reporting["FARMER_REPORT_API_KEY"], "private-report")
        self.assertNotIn("private-report", ranking.values())
        self.assertNotIn("private-jev", reporting.values())
        self.assertNotIn("private-", json.dumps(stage_env("evidence", cfg, credentials, {**ranking, **reporting})))

    def test_bundled_checksums_are_automatic_and_stable_across_snapshots(self):
        labels = hashlib.sha256((ROOT / "resources/ontology/go-basic.obo").read_bytes()).hexdigest()
        files = settings.read(ROOT / "resources/locks/t0.json")["files"]
        raw = settings.read(settings.DEFAULT)
        self.assertNotIn("sha256", json.dumps(raw).lower())
        resolved = settings.resolve_retrieval(raw["retrieval"], portable=True)
        self.assertEqual(resolved["labels_sha256"], labels)
        db = Path(resolved["paths"]["annotations"]).relative_to("resources/databases")
        self.assertEqual(resolved["annotation_sha256"], files[str(db)]["sha256"])
        self.assertEqual(settings.resolve_retrieval(resolved, portable=True), resolved)
        for key in ("labels_sha256", "annotation_sha256"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "conflicts with the bundled reference"):
                settings.resolve_retrieval({**resolved, key: "0" * 64}, portable=True)

    def test_relocated_and_custom_references(self):
        raw = settings.read(settings.DEFAULT)["retrieval"]
        self.local.write_text(json.dumps({"paths": {"annotations": "mounted/t0.sqlite3"}}))
        relocated = settings.resolve_retrieval(raw)
        self.assertEqual(relocated["paths"]["annotations"], "mounted/t0.sqlite3")
        self.assertEqual(relocated["annotation_sha256"], self.config["retrieval"]["annotation_sha256"])
        raw["labels"] = "custom/go.obo"
        raw["paths"]["annotations"] = "custom/db.sqlite3"
        self.assertEqual(settings.resolve_retrieval(raw, portable=True), raw)
        raw.update(labels_sha256="1" * 64, annotation_sha256="2" * 64)
        self.assertEqual(settings.resolve_retrieval(raw, portable=True), raw)

    def test_provider_overrides_and_invalid_settings(self):
        raw = settings.read(settings.DEFAULT)
        cfg = settings.load_settings(portable=True)
        custom = {"JEV_API_KEY_ENV": "MY_JEV_KEY", "MY_JEV_KEY": "custom-key",
                  "JEV_API_URL": "https://decisions.example.org/systemone",
                  "FARMER_REPORT_MODEL": "custom-model", "FARMER_REPORT_API_KEY": "report-key"}
        self.assertEqual(stage_env("rank", cfg, {}, custom)["MY_JEV_KEY"], "custom-key")
        self.assertNotIn("MY_JEV_KEY", stage_env("report", cfg, {}, custom))
        self.assertEqual(stage_env("report", cfg, {}, custom)["FARMER_REPORT_MODEL"], "custom-model")
        for section, fields in [
            ("jev", {"apiUrl": "http://remote.example.org/api"}),
            ("jev", {"apiUrl": "https://example.org/path?token=private"}),
            ("jev", {"modelId": ""}), ("jev", {"apiKey": 4}), ("report", {"enabled": "false"}),
            ("report", {"apiUrl": "https://user:password@example.org/api"}),
            ("report", {"transport": "unknown"}), ("report", {"reasoningEffort": "unknown"}),
            ("report", {"typo": "ignored"}),
        ]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.personal.write_text(json.dumps({**raw, section: {**raw[section], **fields}}))
                settings.load_settings()

    def test_donor_keys_are_independent_of_ranking_graph(self):
        profile = settings.read(settings.DEFAULT)
        for mode in ("empty", "full"):
            with self.subTest(mode=mode):
                self.file.write_text(json.dumps({**profile, "rankingOntologyMode": mode}))
                cfg = settings.load_settings(self.file, portable=True)
                self.assertEqual(cfg["rankingOntologyMode"], mode)
                self.assertEqual(cfg["donorPolicy"], "per_source")

    def test_builtin_evaluator_uses_prediction_provider_and_only_its_key(self):
        raw = settings.read(settings.DEFAULT)
        url = "https://decisions.example.org/systemone"
        raw["jev"] = {"modelId": "provider/jev", "apiUrl": url, "apiKey": "private-jev"}
        raw["report"]["apiKey"] = "private-report"
        self.personal.write_text(json.dumps(raw))
        with patch.dict("os.environ", {"AI_GATEWAY_API_KEY": "unrelated-key"}, clear=True):
            creds = {}
            cfg = settings.load_settings(credentials=creds)
            prediction = stage_env("rank", cfg, creds)
            scoring = evaluator.ranking_environment("live", "provider/jev", url)
            for env in (prediction, scoring):
                self.assertEqual(env["JEV_API_URL"], url)
                self.assertEqual(env[env["JEV_API_KEY_ENV"]], "private-jev")
                self.assertNotIn("private-report", env.values())
                self.assertNotIn("unrelated-key", env.values())
            with self.assertRaisesRegex(ValueError, "settings changed"):
                evaluator.ranking_environment("live", "another/jev", url)
            with self.assertRaisesRegex(ValueError, "settings changed"):
                evaluator.ranking_environment("live", "provider/jev", url + "/different")
            self.assertNotIn("JEV_API_KEY", evaluator.ranking_environment("replay", "provider/jev"))
        with patch.dict("os.environ", {"JEV_API_KEY_ENV": "MY_KEY", "MY_KEY": "selected"}, clear=True):
            env = evaluator.ranking_environment("live", "provider/jev", url)
            self.assertEqual(env["JEV_API_KEY"], "selected")
            self.assertNotIn("MY_KEY", env)
        other = url + "/other"
        with patch.dict("os.environ", {"JEV_API_URL": other}, clear=True):
            self.assertEqual(stage_env("rank", cfg, creds)["JEV_API_KEY"], "")
            with self.assertRaisesRegex(ValueError, "Set jev.apiKey"):
                evaluator.ranking_environment("live", "provider/jev", other)
        with patch.dict("os.environ", {"JEV_API_URL": other, "JEV_API_KEY": "other-key"}, clear=True):
            for env in (stage_env("rank", cfg, creds), evaluator.ranking_environment("live", "provider/jev", other)):
                self.assertEqual(env["JEV_API_URL"], other)
                self.assertEqual(env["JEV_API_KEY"], "other-key")
                self.assertNotIn("private-jev", env.values())

    def test_gateway_environment_key_requires_explicit_selection(self):
        profile = settings.read(settings.DEFAULT)
        model, url = profile["jev"]["modelId"], profile["jev"]["apiUrl"]
        self.personal.write_text(json.dumps(profile))
        with patch.dict("os.environ", {"AI_GATEWAY_API_KEY": "unrelated-key"}, clear=True):
            self.assertEqual(stage_env("rank", self.config, {})["JEV_API_KEY"], "")
            with self.assertRaisesRegex(ValueError, "Set jev.apiKey"):
                evaluator.ranking_environment("live", model, url)
            profile["jev"]["apiKey"] = "private-jev"
            self.personal.write_text(json.dumps(profile))
            creds = {}
            cfg = settings.load_settings(credentials=creds)
            for env in (stage_env("rank", cfg, creds), evaluator.ranking_environment("live", model, url)):
                self.assertEqual(env["JEV_API_URL"], url)
                self.assertEqual(env["JEV_API_KEY"], "private-jev")
                self.assertNotIn("AI_GATEWAY_API_KEY", env)
            with patch.dict("os.environ", {"JEV_API_KEY_ENV": "AI_GATEWAY_API_KEY"}):
                self.assertEqual(stage_env("rank", cfg, creds)["AI_GATEWAY_API_KEY"], "unrelated-key")
                self.assertEqual(evaluator.ranking_environment("live", model, url)["JEV_API_KEY"], "unrelated-key")

    def test_both_ranking_modes_require_the_same_complete_scoring_ontology(self):
        ontology = ROOT / "resources/ontology"
        scoring = ontology / "go-basic.obo"
        for mode in ("empty", "full"):
            evaluator.verify_scoring_ontology(ontology / f"{mode}.json", scoring)
        other = self.base / "other.json"
        other.write_text(json.dumps({"sourceSha256": "0" * 64}))
        with self.assertRaisesRegex(RuntimeError, "ranking ontology"):
            evaluator.verify_scoring_ontology(other, scoring)
        with self.assertRaisesRegex(RuntimeError, "complete frozen T0 ontology"):
            evaluator.verify_scoring_ontology(ontology / "empty.json", other)

    def test_evaluator_rejects_cached_ranking_with_different_donor_policy(self):
        bundle = self.base / "bundle.json"
        bundle.write_text(json.dumps({"protein": {}, "candidate_sources": {"go_candidates": []}}))
        row = {"targetId": "sample", "bundlePath": str(bundle), "bundleSha256": evaluator.sha256_file(bundle)}
        args = (ROOT, "training", row, self.base, ROOT / "resources/ontology/full.json",
                "replay", "fixture/decision", 12, 3)
        self.assertEqual(evaluator.run_one_target(*args, "per_source"), ("sample", 0, 0))
        manifest = settings.read(self.base / "prediction-runtime/training/runs/sample/run_manifest.json")
        self.assertEqual(manifest["aspects"], list(settings.ASPECTS))
        self.assertEqual(manifest["donorPolicy"], "per_source")
        self.assertEqual(manifest["modelId"], "fixture/decision")
        self.assertEqual((manifest["maxCardsPerBoard"], manifest["globalTopPerBatch"]), (12, 3))
        self.assertEqual(evaluator.run_one_target(*args, "per_source"), ("sample", 0, 0))
        with self.assertRaisesRegex(RuntimeError, "prediction binding changed"):
            evaluator.run_one_target(*args, "canonical")

    def test_local_override_is_for_paths_only(self):
        self.assertEqual(settings.load_settings(self.file), settings.load_settings(self.file, portable=True))
        self.local.write_text(json.dumps({"paths": {"blast_db": "/private/reference"}}))
        local = settings.load_settings(self.file)
        self.assertEqual(local["retrieval"]["paths"]["blast_db"], "/private/reference")
        self.assertEqual(settings.load_settings(self.file, portable=True), self.config)
        self.local.write_text(json.dumps({"paths": {}, "mode": "live"}))
        with self.assertRaisesRegex(ValueError, "Unknown local resources"):
            settings.load_settings(self.file)
        self.local.write_text(json.dumps({"paths": {"blasst_db": "typo"}}))
        with self.assertRaisesRegex(ValueError, "Unknown local paths"):
            settings.load_settings(self.file)

    def test_profile_and_override_precedence(self):
        custom = self.base / "retrieval.json"
        budget = dict(sequence=2, structure=3, plm=4, annotations=5)
        profile = settings.read(settings.DEFAULT)
        self.file.write_text(json.dumps({**profile, "rankingOntologyMode": "full"}))
        custom.write_text(json.dumps({**profile["retrieval"], "budget": budget}))
        cfg = settings.load_settings(self.file, retrieval_path=custom, aspects=["cellular_component"],
                                     device="cuda:2", report_mode="live")
        self.assertEqual(cfg["retrieval"], {**self.config["retrieval"], "budget": budget})
        self.assertEqual(cfg["rankingOntologyMode"], "full")
        self.assertEqual(cfg["aspects"], ["cellular_component"])
        self.assertEqual((cfg["device"], cfg["reportMode"]), ("cuda:2", "live"))
        result = subprocess.run([
            sys.executable, ROOT / "python/farmer_config.py", "--portable", "--config", self.file,
            "--retrieval-config", custom, "--aspects", "cellular_component", "--device", "cuda:2",
        ], cwd=self.base, env=local_env(self.base), check=True, capture_output=True, text=True, timeout=10)
        self.assertNotIn("sha256", result.stdout)
        self.assertEqual(json.loads(result.stdout), {**cfg, "retrieval": {**profile["retrieval"], "budget": budget},
                                                     "reportMode": "off"})

    def test_replay_is_reserved_for_bound_evaluation(self):
        self.assertEqual(settings.load_settings(self.file)["mode"], "live")
        self.file.write_text(json.dumps({**self.config, "resourceDirectory": "archive"}))
        with self.assertRaisesRegex(ValueError, "Archived runs"):
            settings.load_settings(self.file)
        for mode in ("mock", "replay"):
            self.file.write_text(json.dumps({**self.config, "mode": mode}))
            with self.assertRaisesRegex(ValueError, "does not request Jev scoring"):
                settings.load_settings(self.file)
        result = subprocess.run([
            ROOT / "node_modules/.bin/tsx", "scripts/jev_go_level_rank.ts",
            "--evidence-bundle", self.base / "unused.json", "--output", self.base / "out",
        ], cwd=ROOT, capture_output=True, text=True, timeout=30,
            env={**local_env(self.base), "JEV_P3_MODE": "replay"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Replay is reserved for the evaluator", result.stderr)
        self.assertFalse((self.base / "out").exists())
        # Empty evidence exercises the evaluator entry point without a model request.
        bundle = self.base / "empty.json"
        bundle.write_text(json.dumps({"protein": {}, "candidate_sources": {"go_candidates": []}}))
        row = {"targetId": "sample", "bundlePath": str(bundle), "bundleSha256": evaluator.sha256_file(bundle)}
        self.assertEqual(evaluator.run_one_target(
            ROOT, "training", row, self.base, ROOT / "resources/ontology/full.json",
            "replay", "offline", 70, 8, "per_source"), ("sample", 0, 0))

    def test_invalid_values_do_not_start_retrieval(self):
        for changes in ({"rankingOntologyMode": "partial"}, {"mode": "auto"}, {"aspects": []},
                        {"donorPolicy": "unknown"}, {"aspects": ["molecular_function"] * 2},
                        {"maxCardsPerBoard": 71}, {"globalTopPerBatch": 71}, {"globalTopPerBatch": True},
                        {"reportMode": "auto"}, {"reportMode": "mock"}, {"reportTransport": "auto"}, {"modelID": "typo"},
                        {"retrieval": {**self.config["retrieval"], "threads": 0}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.file.write_text(json.dumps({**self.config, **changes}))
                settings.load_settings(self.file)
        self.file.write_text('{"mode":"live","mode":"mock"}')
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            settings.load_settings(self.file)
        self.config["retrieval"]["budget"]["plm"] = 0
        self.file.write_text(json.dumps(self.config))
        out = self.base / "invalid"
        result = self.pipeline(out)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("plm must be a positive integer", result.stderr)
        self.assertFalse(out.exists())

    def test_optional_resources_are_checked_only_when_needed(self):
        r = {**self.config["retrieval"], "paths": {}}
        required = "\n".join(missing_resources(r, structure=False, precomputed_plm=True))
        self.assertIn("blastp_bin", required)
        self.assertNotIn("foldseek", required)
        self.assertNotIn("models", required)
        all_files = "\n".join(missing_resources(r))
        self.assertIn("foldseek", all_files)
        self.assertIn("models", all_files)
        self.assertIn("plm_index", all_files)

    def pipeline(self, out, env=None):
        return subprocess.run([
            sys.executable, ROOT / "scripts/pipeline.py", "--config", self.file, "--portable",
            "--fasta", FIXTURES / "query.fasta", "--structure", FIXTURES / "query.cif",
            "--observations", FIXTURES / "observations.json", "--output", out,
        ], cwd=self.base, capture_output=True, text=True, timeout=90, env=env or local_env(self.base))

    def test_one_profile_reaches_evidence_and_ranking(self):
        self.config.update(rankingOntologyMode="full", aspects=["molecular_function"],
                           maxCardsPerBoard=12, globalTopPerBatch=3, reportMode="off",
                           reportTransport="chat-completions")
        self.config["retrieval"]["budget"] = dict(sequence=1, structure=2, plm=3, annotations=4)
        self.file.write_text(json.dumps(self.config))
        out = self.base / "prediction run"
        with jev_server(self.base) as (env, requests):
            result = self.pipeline(out, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(requests), 1)
        self.assertEqual(settings.read(out / "effective_config.json"), {**self.config, "jevApiUrl": env["JEV_API_URL"]})
        evidence = settings.read(out / "query/evidence/evidence_bundle.json")
        self.assertEqual(evidence["runtime"]["budget"], self.config["retrieval"]["budget"])
        run = settings.read(out / "prediction/run_manifest.json")
        for key in ("mode", "modelId", "aspects", "donorPolicy", "rankingOntologyMode",
                    "maxCardsPerBoard", "globalTopPerBatch"):
            self.assertEqual(run[key], self.config[key])
        self.assertEqual(len(run["requestHashes"]), 1)
        self.assertFalse((out / "report").exists())
