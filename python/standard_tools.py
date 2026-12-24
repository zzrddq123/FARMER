#!/usr/bin/env python3
"""Install the pinned Linux CPU search tools and domain segmenters for FARMER."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException

if __package__:
    from . import standard_data
else:
    import standard_data

REPO = Path(__file__).resolve().parents[1]
MANIFEST = REPO / "resources/locks/tools.json"


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def download_chunks(spec, archive):
    """Retain verified ranges across interruptions and validate the complete archive."""
    width, total, chunks = spec["chunkBytes"], spec["bytes"], spec["chunks"]
    if width <= 0 or total <= 0 or len(chunks) != (total + width - 1) // width:
        raise ValueError("Incorrect tool archive chunk manifest")
    directory = archive.with_name("." + archive.name + ".chunks")
    if directory.is_symlink():
        raise ValueError("Unexpected symlink for the tool archive cache")
    directory.mkdir(exist_ok=True)

    def get_piece(i):
        start = i * width
        end = min(total, start + width) - 1
        size = end - start + 1
        path = directory / str(i)
        if path.is_symlink():
            raise ValueError("Unexpected symlink in the tool archive cache")
        if path.is_file() and path.stat().st_size == size and sha256(path) == chunks[i]:
            return path
        req = urllib.request.Request(spec["url"], headers={
            "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=120) as response:
                    if response.status == 200:
                        return None  # Server ignores Range. Use the ordinary download.
                    if (response.status != 206 or
                            response.headers.get("Content-Range") != f"bytes {start}-{end}/{total}"):
                        raise ValueError(f"Invalid response range for {archive.name}, chunk {i + 1}")
                    payload = response.read(size + 1)
                if len(payload) != size or hashlib.sha256(payload).hexdigest() != chunks[i]:
                    raise ValueError(f"Could not verify chunk {i + 1} of {archive.name}. Run setup again.")
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
                    tmp.write(payload)
                Path(tmp.name).replace(path)
                return path
            except (HTTPException, OSError, ValueError):
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)

    first = get_piece(0)
    if first is None:
        return False
    with ThreadPoolExecutor(max_workers=3) as pool:
        pieces = [first, *pool.map(get_piece, range(1, len(chunks)))]
    if None in pieces:
        return False
    with tempfile.TemporaryDirectory(dir=archive.parent) as temp:
        combined = Path(temp) / "archive"
        with combined.open("wb") as output:
            for piece in pieces:
                with piece.open("rb") as src:
                    shutil.copyfileobj(src, output)
        if not standard_data.matches(combined, spec):
            raise ValueError(f"Could not verify the complete archive {archive.name}. Check the tool release.")
        combined.replace(archive)
    for piece in pieces:
        piece.unlink()
    return True


def download(spec, cache: Path, offline: bool) -> Path:
    archive = cache / spec["archive"]
    if archive.is_file():
        if sha256(archive) != spec["sha256"]:
            raise ValueError(f"Checksum mismatch in tool cache. Replace {archive} with {spec['url']}")
        return archive
    if offline:
        raise FileNotFoundError(f"Missing offline archive {archive}")
    archive.parent.mkdir(parents=True, exist_ok=True)
    if not spec.get("chunks") or not download_chunks(spec, archive):
        standard_data.fetch(*spec["url"].rsplit("/", 1), archive, spec)
    return archive


def install_files(root: Path, name: str, spec, cache: Path, offline: bool):
    """Read only the named regular files, preserving all matching preinstalled files."""
    missing = {}
    for rel, digest in spec["files"].items():
        dest = root / rel if rel.startswith("bin/") else root / name / rel
        if not dest.resolve().is_relative_to(root):
            raise ValueError(f"Tool file is outside the install directory: {dest}")
        if dest.exists():
            if sha256(dest) != digest:
                raise ValueError(f"{dest} differs from the pinned release. Use a clean tool directory.")
        else:
            missing[f"{spec['prefix']}/{rel}"] = dest, digest
    if not missing:
        return "installed"
    if not offline and not (cache / spec["archive"]).is_file():
        print(f"Downloading {name}", flush=True)
    archive = download(spec, cache, offline)
    with tarfile.open(archive, "r|gz") as tar, tempfile.TemporaryDirectory(dir=root) as tmp:
        for member in tar:
            if member.name not in missing:
                continue
            if not member.isfile():
                raise ValueError(f"Expected regular file in {archive}: {member.name}")
            dest, digest = missing.pop(member.name)
            partial = Path(tmp) / "member"
            with tar.extractfile(member) as src, partial.open("wb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
            if sha256(partial) != digest:
                raise ValueError(f"Checksum mismatch for {member.name}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            partial.chmod(0o755 if dest.parent == root / "bin" else 0o644)
            partial.replace(dest)
            if not missing:
                break
    if missing:
        raise ValueError(f"Missing files in {archive}: {', '.join(missing)}")
    return archive.name


def compile_stride(root: Path, previous: dict) -> str:
    directory = root / "chainsaw/stride"
    exe = directory / "stride"
    if exe.exists():
        expected = previous.get("strideSha256")
        if expected and sha256(exe) != expected:
            raise ValueError(f"Compiled STRIDE differs from its installation receipt: {exe}")
    else:
        # The bundled source predates C23's change in the meaning of empty parameter lists.
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            with tarfile.open(directory / "stride.tgz", "r:gz") as tar:
                for member in tar:
                    if (member.isfile() and Path(member.name).name == member.name
                            and (member.name == "Makefile" or member.name.endswith((".c", ".h")))):
                        with tar.extractfile(member) as src, (Path(tmp) / member.name).open("wb") as dst:
                            shutil.copyfileobj(src, dst)
            subprocess.run(["make", "-s", "-j2", "CC=gcc -O2 -std=gnu17", "stride"], cwd=tmp, check=True)
            (Path(tmp) / "stride").replace(exe)
    subprocess.run([exe, "--help"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return sha256(exe)


def segmenter(root: Path, name: str, script: str, env: dict) -> str:
    directory = root / name
    venv = directory / ".venv"
    python = venv / "bin/python"
    lock = REPO / f"resources/locks/{name}-linux-64.txt"
    if not python.is_file():
        subprocess.run(["uv", "venv", "--quiet", "--python", "3.11", venv], check=True, env=env)
    subprocess.run(["uv", "pip", "install", "--quiet", "--python", python, "--require-hashes", "--only-binary", ":all:",
                    "--link-mode", "copy", "-r", lock], check=True, env=env)
    subprocess.run([python, script, "--help"], cwd=directory, check=True, env=env, stdout=subprocess.DEVNULL)
    return sha256(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=REPO / "resources/tools")
    parser.add_argument("--cache", type=Path, help="Archive cache, by default ROOT/.downloads")
    parser.add_argument("--offline", action="store_true", help="Use local archives and the uv cache only")
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64" or "avx2" not in Path("/proc/cpuinfo").read_text().split():
        parser.error("The pinned CPU releases require x86-64 Linux with AVX2")
    root = args.root.resolve()
    root.mkdir(parents=True, exist_ok=True)
    cache = args.cache or root / ".downloads"
    manifest = json.loads(MANIFEST.read_bytes())
    receipt = root / "standard-tools.json"
    previous = json.loads(receipt.read_bytes()) if receipt.is_file() else {}
    env = {**os.environ, "PYTHONNOUSERSITE": "1", "MPLBACKEND": "Agg"}
    if args.offline:
        env["UV_OFFLINE"] = "1"
    if not shutil.which("uv"):
        parser.error("Install uv and add it to PATH")
    if not (root / "chainsaw/stride/stride").exists() and not (shutil.which("make") and shutil.which("gcc")):
        parser.error("Compiling Chainsaw's STRIDE requires make and gcc")
    for name, spec in manifest.items():
        install_files(root, name, spec, cache, args.offline)
    versions = {}
    for name, flag, expected in (("blastp", "-version", "2.16.0+"), ("blastdbcmd", "-version", "2.16.0+"),
                                 ("foldseek", "version", "941cd33")):
        version = subprocess.check_output([root / "bin" / name, flag], text=True).splitlines()[0].strip()
        if expected not in version:
            raise RuntimeError(f"Unexpected {name} version: {version}")
        versions[name] = version
    result = {
        "manifestSha256": sha256(MANIFEST),
        "archives": {n: spec["sha256"] for n, spec in manifest.items()},
        "versions": versions,
        "strideSha256": compile_stride(root, previous),
        "environmentLocks": {
            "merizo": segmenter(root, "merizo", "predict.py", env),
            "chainsaw": segmenter(root, "chainsaw", "get_predictions.py", env),
        },
    }
    tmp = receipt.with_suffix(".tmp")
    tmp.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    tmp.replace(receipt)
    print("Verified BLAST+, Foldseek, Merizo and Chainsaw")


if __name__ == "__main__":
    main()
