"""Check the Standard Hub installer against a local stand-in for the hf CLI."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
import standard_data as data

REPO = "owner/references"
REVISION = "0123456789abcdef" * 2 + "01234567"
SOURCE = f"hf://datasets/{REPO}@{REVISION}/T0"
FILE = "plm/esmc.npy"

# The executable reads only the fixture directory. Log its exact arguments so
# that the test can audit which files and revisions the installer requested.
FAKE_HF = r"""
import json
import os
from pathlib import Path
import sys

base = Path(__file__).parent
args = sys.argv[1:]
with (base / "calls.jsonl").open("a") as log:
    print(json.dumps(args), file=log)
dest = Path(args[args.index("--local-dir") + 1])
for name in args:
    if name.startswith("T0/"):
        path = dest / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if (base / "interrupt").exists() and name != "T0/t0.json":
            path.write_bytes(b"partial")
            sys.exit("Private download URL " + os.environ["HF_TOKEN"])
        path.write_bytes((base / "mirror" / name).read_bytes())
"""


class StandardHubTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.dest = self.base / "installed"
        self.source = self.base / "mirror/T0"
        self.payload = b"reference data"
        (self.source / FILE).parent.mkdir(parents=True)
        (self.source / FILE).write_bytes(self.payload)
        self.lock = self.base / "lock.json"
        self.lock.write_text(json.dumps({
            "schema": "farmer.standard-data.v1", "snapshot": "test",
            "files": {FILE: {"bytes": len(self.payload), "sha256": hashlib.sha256(self.payload).hexdigest()}},
            "aliases": {},
        }))
        (self.source / "t0.json").write_bytes(self.lock.read_bytes())
        cli = self.base / "hf"
        cli.write_text(f"#!{sys.executable}\n" + FAKE_HF)
        cli.chmod(0o700)
        self.enterContext(patch.dict(os.environ, {
            "PATH": str(self.base), "HOME": str(self.base), "HF_HOME": str(self.base / "hf-home"),
            "HF_TOKEN": "test-only-hub-value",
        }, clear=True))
        self.enterContext(patch.object(data, "urlopen", side_effect=AssertionError("unexpected network call")))

    def calls(self):
        log = self.base / "calls.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def install(self, source=SOURCE):
        return data.install(source, self.dest, manifest=self.lock)

    def test_only_pinned_files_are_requested_and_verified_files_are_reused(self):
        receipt = self.install()
        self.assertEqual(receipt["hub"]["repoId"], REPO)
        self.assertEqual(receipt["hub"]["revision"], REVISION)
        self.assertEqual(receipt["transferred"], 1)
        self.assertEqual((self.dest / FILE).read_bytes(), self.payload)
        self.assertEqual((self.dest / data.ESMC_AGREEMENT).read_bytes(),
                         (ROOT / data.ESMC_AGREEMENT).read_bytes())
        calls = self.calls()
        self.assertEqual([[a for a in args if a.startswith("T0/")] for args in calls],
                         [["T0/t0.json"], [f"T0/{FILE}"]])
        for args in calls:
            self.assertEqual(args[:2], ["download", REPO])
            self.assertEqual(args[args.index("--repo-type") + 1], "dataset")
            self.assertEqual(args[args.index("--revision") + 1], REVISION)
            self.assertNotIn("--token", args)
        self.assertNotIn(os.environ["HF_TOKEN"], json.dumps([receipt, calls]))
        self.assertEqual(self.install()["transferred"], 0)
        self.assertEqual(self.calls(), calls)

    def test_missing_or_changed_agreement_is_repaired_offline(self):
        self.install()
        copy = self.dest / data.ESMC_AGREEMENT
        original = (ROOT / data.ESMC_AGREEMENT).read_bytes()
        self.assertIn(b"Built with ESM", original)
        with patch.dict(os.environ, {"PATH": ""}, clear=True):
            for value in (None, b"incomplete"):
                with self.subTest(value=value):
                    if value is None:
                        copy.unlink()
                    else:
                        copy.write_bytes(value)
                    with self.assertRaisesRegex(ValueError, "ESMC agreement"):
                        data.install(None, self.dest, manifest=self.lock, verify_only=True)
                    self.assertEqual(copy.read_bytes() if copy.exists() else None, value)
                    self.assertEqual(data.install(None, self.dest, manifest=self.lock)["transferred"], 0)
                    self.assertEqual(copy.read_bytes(), original)
                    data.install(None, self.dest, manifest=self.lock, verify_only=True)
        self.assertEqual(len(self.calls()), 2)

    def test_local_install_includes_agreement_and_rejects_symlinks(self):
        self.install(self.source)
        copy = self.dest / data.ESMC_AGREEMENT
        self.assertEqual(copy.read_bytes(), (ROOT / data.ESMC_AGREEMENT).read_bytes())
        copy.unlink()
        copy.symlink_to(self.dest / FILE)
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.install(self.source)
        self.assertEqual((self.dest / FILE).read_bytes(), self.payload)
        self.assertEqual(self.calls(), [])

    def test_branch_is_rejected_before_download(self):
        with self.assertRaises(ValueError):
            self.install(SOURCE.replace(REVISION, "main"))
        self.assertEqual(self.calls(), [])

    def test_release_defaults_to_pinned_hub_or_available_local_copy(self):
        source = json.loads(data.HUB_PIN.read_bytes())["source"]
        hub = data.hub_source(source)
        self.assertEqual(hub["repoId"], "zzrddq123/FARMER-Reference-Database")
        self.assertTrue(data.remote(source))
        with patch.object(data, "ROOT", self.base / "FARMER"), patch.object(data, "LOCK", self.lock):
            self.assertEqual(data.default_source(), source)
            local = self.base / "FARMER_Standard_T0"
            local.mkdir()
            for stale in ('{"snapshot":"older"}', '{'):
                (local / "t0.json").write_text(stale)
                self.assertEqual(data.default_source(), source)
            (local / "t0.json").write_bytes(self.lock.read_bytes())
            self.assertEqual(data.default_source(), str(local))
            os.environ["FARMER_STANDARD_SOURCE"] = SOURCE
            self.assertEqual(data.default_source(), SOURCE)
        self.assertEqual(self.calls(), [])

    def test_complete_database_without_client_or_credentials(self):
        self.install()
        with patch.dict(os.environ, {"PATH": ""}, clear=True):
            self.assertEqual(data.install(None, self.dest, manifest=self.lock)["transferred"], 0)
            self.assertEqual(self.install()["transferred"], 0)
            (self.dest / FILE).unlink()
            with self.assertRaisesRegex(ValueError, "Hugging Face CLI"):
                self.install()
        self.assertEqual(len(self.calls()), 2)

    def test_wrong_lock_stops_before_data_transfer(self):
        (self.source / "t0.json").write_text("{}")
        with self.assertRaises(ValueError):
            self.install()
        names = [a for args in self.calls() for a in args if a.startswith("T0/")]
        self.assertEqual(names, ["T0/t0.json"])
        self.assertFalse((self.dest / "t0.json").exists())

    def test_bad_download_is_never_installed_and_can_be_retried(self):
        (self.source / FILE).write_bytes(b"x" * len(self.payload))
        with self.assertRaises(ValueError):
            self.install()
        self.assertFalse((self.dest / FILE).exists())
        self.assertFalse((self.dest / "t0.json").exists())
        (self.source / FILE).write_bytes(self.payload)
        self.assertEqual(self.install()["transferred"], 1)
        self.assertEqual((self.dest / FILE).read_bytes(), self.payload)

    def test_interruption_hides_private_diagnostics_and_allows_retry(self):
        flag = self.base / "interrupt"
        flag.touch()
        with self.assertRaises(ValueError) as failure:
            self.install()
        self.assertNotIn(os.environ["HF_TOKEN"], str(failure.exception))
        self.assertFalse((self.dest / FILE).exists())
        self.assertFalse((self.dest / "t0.json").exists())
        flag.unlink()
        self.assertEqual(self.install()["transferred"], 1)
        self.assertEqual((self.dest / FILE).read_bytes(), self.payload)
