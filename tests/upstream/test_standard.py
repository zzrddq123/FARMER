"""Exercise the Standard transfer and installation rules using small local files."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(ROOT / "scripts"))
import setup_standard as setup
import standard_data as data
import standard_weights as weights


def record(buf):
    return {"bytes": len(buf), "sha256": hashlib.sha256(buf).hexdigest()}


class SetupCommandTests(unittest.TestCase):
    def test_install_layout_checks_resources_independently_of_query_settings(self):
        retrieval = setup.farmer_config.load_settings(portable=True)["retrieval"]
        setup.check_install_layout(retrieval)
        setup.check_install_layout({**retrieval, "budget": dict(sequence=2, structure=3, plm=4, annotations=5),
                                    "segmenters": [], "require_segmenters": False})
        with self.assertRaises(ValueError):
            swapped = {**retrieval["paths"], "foldseek_swissprot_db": retrieval["paths"]["foldseek_pdb_db"]}
            setup.check_install_layout({**retrieval, "paths": swapped})
        for key in ("annotations", "blast_db", "foldseek_swissprot_db", "foldseek_pdb_db",
                    "plm_index", "models", "blastp_bin"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                setup.check_install_layout({**retrieval, "paths": {**retrieval["paths"], key: "custom/resource"}})

    def test_renderer_is_local_and_offline_setup_skips_browser_downloads(self):
        for offline in (False, True):
            with self.subTest(offline=offline), tempfile.TemporaryDirectory() as tmp, \
                    patch.object(setup, "RUNTIME", Path(tmp)), patch.object(setup.subprocess, "run") as run, \
                    contextlib.redirect_stderr(io.StringIO()):
                run.return_value.returncode = int(offline)
                result = setup.install_report_renderer({"UV_OFFLINE": str(int(offline))}, offline)
                self.assertEqual(result["staticPreviews"], not offline)
                commands = [c.args[0] for c in run.call_args_list]
                self.assertEqual(sum("chromium" in cmd for cmd in commands), int(not offline))
                self.assertIn(setup.ROOT / "resources/locks/report.txt", commands[1])
                self.assertEqual(commands[-1][0], Path(tmp) / "report/bin/python")
                for call in run.call_args_list:
                    self.assertEqual(call.kwargs["env"]["PLAYWRIGHT_BROWSERS_PATH"], str(Path(tmp) / "report/browsers"))

    def test_setup_only_installs_even_with_model_credentials(self):
        keys = {"JEV_API_KEY_ENV": "TEST_JEV_KEY", "TEST_JEV_KEY": "unused",
                "JEV_API_KEY": "unused", "AI_GATEWAY_API_KEY": "unused", "FARMER_REPORT_API_KEY": "unused"}
        for flags in ([], ["--offline"], ["--install-only"]):
            with (
                self.subTest(flags=flags),
                tempfile.TemporaryDirectory() as work,
                patch.object(setup, "RUNTIME", Path(work)),
                patch.dict(os.environ, keys),
                patch.object(sys, "argv", ["setup", *flags]),
                patch.object(setup, "install") as install,
                patch.object(setup.subprocess, "run") as run,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                setup.main()
                install.assert_called_once()
                args, env = install.call_args.args
                self.assertEqual(args.offline, "--offline" in flags)
                for key in ("TEST_JEV_KEY", "JEV_API_KEY", "AI_GATEWAY_API_KEY", "FARMER_REPORT_API_KEY"):
                    self.assertNotIn(key, env)
                run.assert_not_called()

    def test_setup_does_not_offer_prediction_options(self):
        output = io.StringIO()
        with (
            patch.object(sys, "argv", ["setup", "--help"]),
            contextlib.redirect_stdout(output),
            self.assertRaises(SystemExit) as error,
        ):
            setup.main()
        self.assertEqual(error.exception.code, 0)
        self.assertIn("--offline", output.getvalue())
        self.assertNotIn("--install-only", output.getvalue())
        for flag in ("--mode", "--output", "--fasta", "--structure"):
            self.assertNotIn(flag, output.getvalue())
            with (
                self.subTest(flag=flag),
                patch.object(sys, "argv", ["setup", flag, "value"]),
                contextlib.redirect_stderr(io.StringIO()),
                patch.object(setup, "install") as install,
                self.assertRaises(SystemExit) as error,
            ):
                setup.main()
            self.assertEqual(error.exception.code, 2)
            install.assert_not_called()


class StandardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.source = self.base / "source"
        self.dest = self.base / "dest"
        self.content = b"example reference"
        self.name = "foldseek/example"
        self.original = self.source / self.name
        self.original.parent.mkdir(parents=True)
        self.original.write_bytes(self.content)
        self.lock = self.base / "lock.json"
        self.lock.write_text(json.dumps({"schema": "farmer.standard-data.v1", "snapshot": "test",
            "files": {self.name: record(self.content)}, "aliases": {"foldseek/copy": self.name}}))
        (self.source / "t0.json").write_bytes(self.lock.read_bytes())

    def install(self):
        return data.install(self.source, self.dest, manifest=self.lock)

    def test_local_mirror_recovers_and_does_not_depend_on_source(self):
        part = self.dest / "foldseek/.example.part"
        part.parent.mkdir(parents=True)
        part.write_bytes(self.content[:4])
        self.assertEqual(self.install()["transferred"], 1)
        self.assertFalse(part.exists())
        self.assertFalse((self.dest / data.ESMC_AGREEMENT).exists())
        self.original.unlink()
        self.assertEqual(self.install()["transferred"], 0)
        self.assertEqual((self.dest / "foldseek/copy").read_bytes(), self.content)
        (self.dest / self.name).write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "mismatched"):
            data.install(None, self.dest, manifest=self.lock, verify_only=True)
        self.original.write_bytes(self.content)
        self.assertEqual(self.install()["transferred"], 1)

    def test_wrong_release_or_content_never_committed(self):
        (self.source / "t0.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "differs"):
            self.install()
        (self.source / "t0.json").write_bytes(self.lock.read_bytes())
        self.original.write_bytes(b"x" * len(self.content))
        with self.assertRaisesRegex(ValueError, "Could not verify"):
            self.install()
        self.assertFalse((self.dest / self.name).exists())

    def test_range_resume_and_server_ignoring_range(self):
        target = self.base / "new"
        for status in (206, 200):
            with self.subTest(status=status):
                (self.base / ".new.part").write_bytes(self.content[:3])
                response = io.BytesIO(self.content[3:] if status == 206 else self.content)
                response.status = status
                response.headers = {"Content-Range": "bytes 3-16/17"}
                with patch.object(data, "urlopen", return_value=response) as request:
                    data.fetch("https://example.test", "object", target, record(self.content))
                self.assertEqual(request.call_args.args[0].get_header("Range"), "bytes=3-")
                self.assertEqual(target.read_bytes(), self.content)

    def test_local_model_import_and_offline_verification(self):
        self.lock.write_text(json.dumps({"schema": "farmer.standard-weights.v1",
            "groups": {"x": {"directory": "foldseek", "files": {"example": record(self.content)},
                              "baseUrl": "https://example.test"}}}))
        with patch.object(data, "urlopen", side_effect=AssertionError("network")):
            self.assertEqual(weights.install(self.dest, self.source, manifest=self.lock)["transferred"], 1)
            self.original.unlink()
            self.assertEqual(weights.install(self.dest, offline=True, manifest=self.lock)["transferred"], 0)
            (self.dest / self.name).write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError, "differs"):
                weights.install(self.dest, offline=True, manifest=self.lock)

    def test_reference_lock_matches_profile_and_matrices(self):
        lock = json.loads(data.LOCK.read_bytes())
        profile = setup.farmer_config.load_settings(portable=True)["retrieval"]
        sqlite = Path(profile["paths"]["annotations"]).relative_to("resources/databases")
        self.assertEqual(lock["files"][str(sqlite)]["sha256"], profile["annotation_sha256"])
        manifest = (Path(__file__).parent / "fixtures/plm-index.json").read_bytes()
        self.assertEqual(record(manifest), lock["files"]["plm/manifest.json"])
        plm = json.loads(manifest)
        self.assertEqual(lock["release"]["references"], plm["count"])
        for filename, digest in plm["files"].items():
            self.assertEqual(lock["files"]["plm/" + filename]["sha256"], digest)
        for path, target in lock["aliases"].items():
            self.assertIn(target, lock["files"])
            self.assertEqual(Path(path).parent, Path(target).parent)
        self.assertTrue(all(Path(name).parts[0] in {"annotations", "blast", "foldseek", "plm", "example"}
                            for name in lock["files"]))
