"""Exercise verified tool downloads against an in-memory HTTP range server."""
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
import standard_data as data
import standard_tools as tools


def digest(blob):
    return hashlib.sha256(blob).hexdigest()


def response(blob, status=200, **headers):
    stream = io.BytesIO(blob)
    stream.status = status
    stream.headers = headers
    return stream


class ToolDownloadTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)
        self.payload = b"abcdefghijk"
        self.spec = {
            "archive": "example.tar.gz", "url": "https://example.test/example.tar.gz",
            "bytes": len(self.payload), "sha256": digest(self.payload), "chunkBytes": 4,
            "chunks": [digest(self.payload[i:i + 4]) for i in range(0, len(self.payload), 4)],
        }
        self.archive = self.cache / self.spec["archive"]
        self.interrupted = False
        self.corrupt = False
        self.requests = []
        self.enterContext(patch.object(tools.urllib.request, "urlopen", side_effect=self.serve))
        self.fallback = self.enterContext(patch.object(data, "urlopen", side_effect=AssertionError("unexpected fallback")))
        self.enterContext(patch.object(tools.time, "sleep"))

    def serve(self, request, timeout):
        field = request.get_header("Range")
        self.requests.append(field)
        self.assertIn(field, ("bytes=0-3", "bytes=4-7", "bytes=8-10"))
        start, end = map(int, field.removeprefix("bytes=").split("-"))
        if self.interrupted and start == 8:
            raise TimeoutError("simulated interruption")
        blob = self.payload[start:end + 1]
        if self.corrupt and start == 4:
            blob = b"x" * len(blob)
        return response(blob, 206, **{"Content-Range": f"bytes {start}-{end}/{len(self.payload)}"})

    def download(self, offline=False):
        return tools.download(self.spec, self.cache, offline=offline)

    def test_interruption_reuses_verified_chunks_and_complete_archive_offline(self):
        self.interrupted = True
        with self.assertRaises(TimeoutError):
            self.download()
        self.assertFalse(self.archive.exists())
        self.assertEqual(self.requests.count("bytes=8-10"), 3)
        self.requests.clear()
        self.interrupted = False
        self.assertEqual(self.download().read_bytes(), self.payload)
        self.assertEqual(self.requests, ["bytes=8-10"])
        self.requests.clear()
        self.assertEqual(self.download(offline=True), self.archive)
        self.assertEqual(self.requests, [])

    def test_reject_bad_chunk_then_recover(self):
        self.corrupt = True
        with self.assertRaisesRegex(ValueError, "Could not verify chunk 2"):
            self.download()
        self.assertFalse(self.archive.exists())
        self.assertEqual(self.requests.count("bytes=4-7"), 3)
        self.corrupt = False
        self.assertEqual(self.download().read_bytes(), self.payload)

    def test_valid_chunks_still_require_whole_file_digest(self):
        self.spec["sha256"] = digest(b"different")
        with self.assertRaisesRegex(ValueError, "Could not verify the complete archive"):
            self.download()
        self.assertFalse(self.archive.exists())

    def test_rejects_unexpected_content_range_even_with_correct_bytes(self):
        def wrong_range(*args, **kwargs):
            return response(self.payload[:4], 206, **{"Content-Range": "bytes 1-4/11"})
        with patch.object(tools.urllib.request, "urlopen", side_effect=wrong_range):
            with self.assertRaisesRegex(ValueError, "Invalid response range"):
                self.download()
        self.assertFalse(self.archive.exists())

    def test_server_ignoring_ranges_uses_verified_full_download(self):
        with patch.object(tools.urllib.request, "urlopen", side_effect=lambda *a, **kw: response(self.payload)):
            self.fallback.side_effect = lambda *a, **kw: response(self.payload)
            self.assertEqual(self.download().read_bytes(), self.payload)
            self.fallback.assert_called_once()
