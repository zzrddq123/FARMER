"""Bound public coordinate retrieval and read exact members of EBI's v5 tar."""
from contextlib import contextmanager
from functools import lru_cache
import gzip
import http.client
import io
import os
import re
import signal
import tarfile
import time
import urllib.error
import urllib.request

ARCHIVE = "https://ftp.ebi.ac.uk/pub/databases/alphafold/v5/swissprot_pdb_v5.tar"
BLOCK = tarfile.BLOCKSIZE
WINDOW = 256 * 1024
LIMIT = 8 * 1024 * 1024


class CoordinateDownloads:
    """One synchronous Linux renderer process handles one report, including all hits."""

    def __init__(self, seconds=360):
        self.remaining = seconds
        self.attempted = set()

    @contextmanager
    def request(self, cache_path):
        """Spend time only on cache misses, including any archive retries and backoff."""
        if os.environ.get("FARMER_REPORT_FETCH_COORDINATES", "1") != "1":
            raise FileNotFoundError("Reference coordinates unavailable locally: " + cache_path.name)
        if cache_path in self.attempted:
            raise FileNotFoundError("Reference download already attempted: " + cache_path.name)
        self.attempted.add(cache_path)

        def expired(*_):
            # Stay outside _range's transient socket-error retry handler.
            self.remaining = 0
            raise RuntimeError("Report coordinate download time limit reached")

        if self.remaining <= 0:
            expired()
        # A socket timeout alone cannot bound a slow stream or many byte ranges.
        start = time.monotonic()
        previous = signal.signal(signal.SIGALRM, expired)
        try:
            signal.setitimer(signal.ITIMER_REAL, self.remaining)
            yield
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)
            self.remaining = max(0, self.remaining - (time.monotonic() - start))


downloads = CoordinateDownloads()


class _TruncatedRange(ValueError):
    """The server agreed to the requested byte range but closed it early."""


def _range(start, length):
    end = start + length - 1
    request = urllib.request.Request(ARCHIVE, headers={
        "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity",
    })
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=18) as response:
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
                if response.status != 206 or not match:
                    raise ValueError("EBI did not honor a bounded byte range")
                first, last, size = map(int, match.groups())
                if first != start or last < first or last != min(end, size - 1):
                    raise ValueError("EBI returned a different archive range")
                expected = last - first + 1
                data = response.read(expected + 1)
                if len(data) < expected:
                    raise _TruncatedRange("Incomplete EBI archive range")
                if len(data) > expected:
                    raise ValueError("Oversized EBI archive range")
                return data, size
        except (OSError, http.client.HTTPException, _TruncatedRange) as exc:
            if attempt == 2 or (isinstance(exc, urllib.error.HTTPError) and exc.code < 500):
                raise
            time.sleep(attempt + 1)


# The first few binary-search windows are shared by many targets. Keep only
# small validated ranges in memory for this report (at most 16 MiB).
@lru_cache(maxsize=64)
def _window(start, length):
    return _range(start, length)


def _headers(data, start):
    for offset in range(0, len(data) - BLOCK + 1, BLOCK):
        if not data.startswith(b"AF-", offset):
            continue
        try:
            info = tarfile.TarInfo.frombuf(data[offset:offset + BLOCK], "ascii", "strict")
        except (tarfile.HeaderError, UnicodeError):
            continue
        if info.isfile() and info.name.endswith(".pdb.gz"):
            yield start + offset, info


def fetch_v5(target):
    if not re.fullmatch(r"AF-[A-Z0-9]+(?:-\d+)?-F\d+-model_v5", target):
        raise ValueError("Expected an exact AlphaFold v5 target")
    name = target + ".pdb.gz"
    _, size = _window(0, BLOCK)
    lo, hi = 0, size
    # Binary search file headers. Never unpack the tar or use a tar member as a path.
    for _ in range(32):
        if hi <= lo:
            break
        start = max(lo, ((lo + hi - WINDOW) // (2 * BLOCK)) * BLOCK)
        window = WINDOW
        while True:
            read = _window if window <= WINDOW else _range
            data, total = read(start, min(window, size - start))
            if total != size:
                raise ValueError("EBI archive changed during lookup")
            entries = list(_headers(data, start))
            if entries or window >= LIMIT or start + len(data) >= size:
                break
            window *= 2
        if not entries:
            break
        for pos, info in entries:
            if info.name == name:
                if not 0 < info.size <= LIMIT:
                    raise ValueError("Unexpected compressed coordinate size")
                # A small member may already be fully covered by this verified
                # window. Avoid a redundant second transfer in that case.
                offset = pos + BLOCK - start
                if offset + info.size <= len(data):
                    packed = data[offset:offset + info.size]
                else:
                    packed, total = _range(pos + BLOCK, info.size)
                    if total != size:
                        raise ValueError("EBI archive changed during retrieval")
                if len(packed) != info.size:
                    raise ValueError("Incomplete EBI archive member")
                with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
                    pdb = stream.read(LIMIT + 1)
                if not 0 < len(pdb) <= LIMIT:
                    raise ValueError("Unexpected PDB size")
                return pdb, ARCHIVE + "#" + name
        if name < entries[0][1].name:
            hi = min(start, hi)
        elif name > entries[-1][1].name:
            pos, info = entries[-1]
            lo = pos + BLOCK + ((info.size + BLOCK - 1) // BLOCK) * BLOCK
        else:
            break
    raise FileNotFoundError(f"{name} was not found in the Swiss-Prot v5 archive")
