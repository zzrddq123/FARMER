"""Offline checks for exact-version coordinate and alignment companions."""
import gzip
from importlib.util import find_spec
import io
import json
import os
from pathlib import Path
import signal
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/reporting/python"))
sys.path.insert(0, str(ROOT / "python"))
import alphafold_archive as archive
from evidence_pipeline import display_alignment, FOLDSEEK_FIELDS
from render_function_report import with_alignment
from pdb_backbone import restore_backbone
from report_geometry import alphafold_backbone, ca_records, frozen_pairs, sha, verified_backbone


TARGET = "AF-Q00001-F1-model_v5"
HIT = {"reference_database": "swissprot", "target": TARGET}


def donor():
    atoms = []
    for number, name in enumerate(("ALA", "MET", "GLY", "SER", "GLU", "ILE", "TYR", "PHE"), 1):
        for offset, atom in enumerate(("N", "CA", "C", "O")):
            atoms.append(f"ATOM  {len(atoms)+1:5d} {atom:^4} {name} A{number:4d}    "
                         f"{number*3.:8.3f}{offset*1.:8.3f}{2.:8.3f}")
    return "\n".join(atoms) + "\n"


class ReportGeometry(unittest.TestCase):
    def setUp(self):
        self.addCleanup(archive._window.cache_clear)

    def test_download_timeout_stops_retries_and_restores_signal_handler(self):
        budget = archive.CoordinateDownloads()
        previous = signal.getsignal(signal.SIGALRM)
        with patch.dict(os.environ, {}, clear=True), patch.object(signal, "setitimer") as timer:
            with self.assertRaisesRegex(RuntimeError, "time limit"), budget.request(Path("first.pdb")):
                signal.getsignal(signal.SIGALRM)(signal.SIGALRM, None)
            self.assertEqual(signal.getsignal(signal.SIGALRM), previous)
            timer.assert_called_with(signal.ITIMER_REAL, 0)
            with self.assertRaisesRegex(RuntimeError, "time limit"), budget.request(Path("next.pdb")):
                self.fail("A new download started after the budget expired")

    def test_offline_and_invalid_alphafold_target_skip_download(self):
        with TemporaryDirectory() as temp, patch("urllib.request.urlopen") as fetch:
            root = Path(temp)
            with patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES="0"):
                with self.assertRaises(FileNotFoundError):
                    alphafold_backbone(HIT, TARGET, root, root / "cache")
            with patch.dict(os.environ, {}, clear=True):
                with self.assertRaises(ValueError):
                    alphafold_backbone(HIT, TARGET + "/../other", root, root / "cache")
                with self.assertRaises(ValueError):
                    alphafold_backbone({"reference_database": "other"}, TARGET, root, root / "cache")
            fetch.assert_not_called()

    def test_direct_download_is_bounded_and_budget_is_shared_with_rcsb(self):
        with TemporaryDirectory() as temp, patch.dict(os.environ, {}, clear=True), \
                patch.object(archive.downloads, "remaining", 1), \
                patch.object(archive.time, "monotonic", side_effect=[10, 11]), \
                patch("report_geometry.LIMIT", 8), patch("urllib.request.urlopen") as fetch:
            root = Path(temp)
            stream = fetch.return_value.__enter__.return_value
            stream.read.return_value = b"x" * 9
            with self.assertRaisesRegex(ValueError, "size"):
                alphafold_backbone(HIT, TARGET, root, root / "cache")
            stream.read.assert_called_once_with(9)
            with self.assertRaisesRegex(RuntimeError, "time limit"):
                restore_backbone("1abc-assembly1_A", {}, root, root / "cache")
            fetch.assert_called_once()
            self.assertFalse(list(root.iterdir()))

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_default_fetch_then_verified_alphafold_archive_cache_works_offline(self):
        body = donor().encode()
        frozen = ca_records(donor())
        url = archive.ARCHIVE + "#" + TARGET + ".pdb.gz"
        with TemporaryDirectory() as temp, patch.dict(os.environ, {}, clear=True):
            root, cache = Path(temp), Path(temp) / "cache"
            missing = HTTPError("https://alphafold.ebi.ac.uk/", 403, "Unavailable", {}, None)
            with patch("urllib.request.urlopen", side_effect=missing) as fetch, \
                    patch("report_geometry.fetch_v5", return_value=(body, url)) as exact:
                path, source, *_ = verified_backbone(HIT, frozen, root, cache)
                fetch.assert_called_once_with("https://alphafold.ebi.ac.uk/files/" + TARGET + ".pdb", timeout=15)
                exact.assert_called_once_with(TARGET)
            self.assertEqual(source, url)
            self.assertEqual((cache / path.name).read_bytes(), body)
            self.assertEqual(json.loads((cache / (TARGET + ".source.json")).read_text()), {"url": url, "sha256": sha(path)})
            out = root / "second"
            out.mkdir()
            with patch.dict(os.environ, FARMER_REPORT_FETCH_COORDINATES="0"), patch("urllib.request.urlopen") as fetch:
                copied, source, *_ = verified_backbone(HIT, frozen, out, cache)
                self.assertEqual(copied.read_bytes(), body)
                self.assertEqual(source, url)
                fetch.assert_not_called()

    @unittest.skipUnless(find_spec("numpy"), "Requires the report environment")
    def test_unverified_alphafold_downloads_are_not_cached_or_retried(self):
        text = donor()
        frozen = ca_records(text)
        for issue, bad in {
            "sequence": text.replace("SER", "TYR"),
            "single outlier": text.replace("   6.000", "   6.005"),
            "mixed chains": text.replace("ALA A", "ALA B", 1),
            "CA only": "\n".join(line for line in text.splitlines() if line[12:16].strip() == "CA"),
        }.items():
            with self.subTest(issue=issue), TemporaryDirectory() as temp, patch.dict(os.environ, {}, clear=True), \
                    patch("urllib.request.urlopen", return_value=io.BytesIO(bad.encode())) as fetch:
                root, cache = Path(temp), Path(temp) / "cache"
                with self.assertRaises(ValueError):
                    verified_backbone(HIT, frozen, root, cache)
                self.assertFalse(cache.exists())
                with self.assertRaisesRegex(FileNotFoundError, "already attempted"):
                    verified_backbone(HIT, frozen, root / "other", cache)
                fetch.assert_called_once()

    def test_alignment_companion_binds_exclusively_to_its_saved_hit(self):
        row = dict(qstart="1", qend="3", tstart="5", tend="6", qaln="ACD", taln="A-D")
        self.assertTrue(set(row).issubset(FOLDSEEK_FIELDS))
        hit = {"evidence_id": "STR-1", "target": "fixed"}
        with TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "evidence_bundle.json"
            bundle.write_text("{}")
            sidecar = root / "structure_alignments.json"
            doc = {"schema": "farmer.structure-alignments.v1", "bundleSha256": sha(bundle),
                   "hits": {"STR-1": display_alignment(row)}}
            sidecar.write_text(json.dumps(doc))
            inputs = {"alignmentSha256": sha(sidecar)}
            merged = with_alignment(hit, root, inputs)
            self.assertEqual(frozen_pairs(merged, [31, 32, 44]), [(31, 5), (44, 6)])
            self.assertEqual(set(hit), {"evidence_id", "target"})
            with self.assertRaisesRegex(ValueError, "checksum"):
                with_alignment(hit, root, {})
            doc["hits"]["STR-1"]["target"] = "different"
            sidecar.write_text(json.dumps(doc))
            with self.assertRaisesRegex(ValueError, "invalid"):
                with_alignment(hit, root, {"alignmentSha256": sha(sidecar)})
            bundle.write_text('{"changed":true}')
            with self.assertRaisesRegex(ValueError, "different bundle"):
                with_alignment(hit, root, {"alignmentSha256": sha(sidecar)})

    def test_tar_range_lookup_validates_exact_version_and_member(self):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w") as tar:
            for index in range(45):
                name = f"AF-Q{index:05d}-F1-model_v5"
                body = gzip.compress(name.encode())
                info = tarfile.TarInfo(name + ".pdb.gz")
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
        raw = stream.getvalue()

        def bounded(start, length):
            return raw[start:start + length], len(raw)

        with patch.object(archive, "_range", side_effect=bounded) as ranges, patch.object(archive, "WINDOW", 2048):
            for index in (0, 12, 26, 44):
                target = f"AF-Q{index:05d}-F1-model_v5"
                value, url = archive.fetch_v5(target)
                self.assertEqual(value, target.encode())
                self.assertTrue(url.endswith("#" + target + ".pdb.gz"))
            self.assertEqual(sum(c.args == (0, archive.BLOCK) for c in ranges.call_args_list), 1)
            with self.assertRaises(FileNotFoundError):
                archive.fetch_v5("AF-Q99999-F1-model_v5")
            with self.assertRaises(ValueError):
                archive.fetch_v5("AF-Q00000-F1-model_v6")

    def test_range_retries_transient_errors_and_short_responses_only(self):
        def response(body, bounds="bytes 8-11/16"):
            stream = io.BytesIO(body)
            stream.status = 206
            stream.headers = {"Content-Range": bounds}
            return stream

        with patch.object(archive.time, "sleep"), patch.object(
                archive.urllib.request, "urlopen",
                side_effect=[TimeoutError(), response(b"ab"), response(b"abcd")]) as fetch:
            self.assertEqual(archive._range(8, 4), (b"abcd", 16))
            self.assertEqual(fetch.call_count, 3)
            self.assertTrue(all(call.args[0].get_header("Range") == "bytes=8-11"
                                for call in fetch.call_args_list))
        with patch.object(archive.time, "sleep"), patch.object(
                archive.urllib.request, "urlopen", side_effect=lambda *a, **kw: response(b"ab")) as fetch:
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                archive._range(8, 4)
            self.assertEqual(fetch.call_count, 3)
        for invalid in (response(b"abcde"), response(b"abcd", "bytes 7-10/16")):
            with patch.object(archive.urllib.request, "urlopen", return_value=invalid) as fetch:
                with self.assertRaisesRegex(ValueError, "range"):
                    archive._range(8, 4)
                fetch.assert_called_once()

    def test_archive_reuses_a_complete_member_in_a_verified_window(self):
        target = "AF-Q00001-F1-model_v5"
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w") as tar:
            entry = tarfile.TarInfo(target + ".pdb.gz")
            body = gzip.compress(b"coordinates")
            entry.size = len(body)
            tar.addfile(entry, io.BytesIO(body))
        raw = stream.getvalue()
        with patch.object(archive, "_range", side_effect=[
                (raw[:archive.BLOCK], len(raw)), (raw, len(raw))]) as fetch:
            self.assertEqual(archive.fetch_v5(target)[0], b"coordinates")
            self.assertEqual(fetch.call_count, 2)

    def test_local_coordinate_provenance_is_bound_to_the_copied_bytes(self):
        target = "AF-Q00001-F1-model_v5"
        with TemporaryDirectory() as temp, patch.object(archive.urllib.request, "urlopen") as fetch:
            cache = Path(temp)
            local = cache / (target + ".pdb")
            local.write_text("coordinates")
            sidecar = cache / (target + ".source.json")
            url = archive.ARCHIVE + "#" + target + ".pdb.gz"
            for case, digest in [("valid", sha(local)), ("mismatch", "bad"), ("invalid", None)]:
                assets = cache / case
                assets.mkdir()
                sidecar.write_text(json.dumps({"url": url, "sha256": digest}) if digest else "{")
                path, origin = alphafold_backbone({"reference_database": "swissprot"}, target, assets, cache)
                self.assertEqual(path.read_bytes(), local.read_bytes())
                if case == "valid":
                    self.assertEqual(origin, url)
                    self.assertEqual(json.loads((assets / sidecar.name).read_text()), json.loads(sidecar.read_text()))
                else:
                    self.assertNotEqual(origin, url)
                    self.assertFalse((assets / sidecar.name).exists())
            fetch.assert_not_called()

    def test_no_archive_body_read_if_server_ignores_range(self):
        with patch.object(archive.urllib.request, "urlopen") as urlopen:
            response = urlopen.return_value.__enter__.return_value
            response.status = 200
            response.headers = {}
            with self.assertRaisesRegex(ValueError, "range"):
                archive._range(0, 512)
            response.read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
