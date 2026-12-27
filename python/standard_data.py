"""Install T0 from a local directory, HTTP mirror or pinned Hugging Face dataset."""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "resources/locks/t0.json"
DATA = ROOT / "resources/databases"
BLOCK = 4 * 1024 * 1024
HUB_PIN = ROOT / "resources/locks/references.json"
ESMC_AGREEMENT = "licenses/ESMC-Non-Commercial-Agreement.html"


def default_source():
    """A local distribution remains usable without an account or network."""
    if os.environ.get("FARMER_STANDARD_SOURCE"):
        return os.environ["FARMER_STANDARD_SOURCE"]
    local = ROOT.parent / "FARMER_Standard_T0"
    if not HUB_PIN.is_file():
        return str(local)
    # A sibling mirror may still contain an earlier release after a Git update.
    try:
        local_lock = json.loads((local / "t0.json").read_bytes())
    except (OSError, ValueError):
        local_lock = None
    if local_lock is not None and local_lock == json.loads(LOCK.read_bytes()):
        return str(local)
    return json.loads(HUB_PIN.read_bytes())["source"]


def hub_source(source):
    if not str(source).startswith("hf://"):
        return None
    match = re.fullmatch(r"hf://datasets/([\w][\w.-]*/[\w][\w.-]*)@([a-f0-9]{40})/T0/?",
                         str(source), flags=re.ASCII)
    if not match:
        raise ValueError("Expected hf://datasets/OWNER/NAME@FULL_40_CHARACTER_COMMIT/T0")
    return {"repoId": match[1], "revision": match[2]}


def hub_download(hub, dest, names):
    """The official client owns login, redirects, private transfers and partial downloads."""
    client = shutil.which("hf")
    if not client:
        raise ValueError("Install the Hugging Face CLI (hf) and run hf auth login for private data. "
                         "Alternatively supply --source with a local T0 directory.")
    stage = dest / (".hf-" + hub["revision"])
    if stage.is_symlink() or (stage / "T0").is_symlink():
        raise ValueError("Unexpected symlink in the Hub staging directory")
    stage.mkdir(parents=True, exist_ok=True)
    for name in names:
        if checked_path(stage, "T0/" + name).is_symlink():
            raise ValueError("Invalid Hub download path")
    env = {k: v for k, v in os.environ.items() if k in {
        "PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_CACHE_HOME",
        "HF_HOME", "HF_TOKEN", "HF_TOKEN_PATH", "HF_HUB_CACHE", "HF_XET_CACHE",
        "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE",
    }}
    env.update(HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_PROGRESS_BARS="1",
               HF_HUB_DOWNLOAD_TIMEOUT="120", HF_ENDPOINT="https://huggingface.co")
    args = [client, "download", hub["repoId"], *["T0/" + n for n in names],
            "--repo-type", "dataset", "--revision", hub["revision"], "--local-dir", str(stage)]
    # Never include signed download URLs or a client's auth diagnostics in a run receipt.
    result = subprocess.run(args, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if result.returncode:
        raise ValueError(f"Hub download failed for {hub['repoId']} (exit {result.returncode}). "
                         "Check the dataset revision and the network. Private mirrors also require access. "
                         "Rerun setup to resume.")
    return stage / "T0"


def install_hub(hub, dest, need, files):
    print(f"[data] Downloading {len(need)} files from {hub['repoId']}", flush=True)
    staged = hub_download(hub, dest, need)
    for name in need:
        item = checked_path(staged, name)
        if item.is_symlink() or not matches(item, files[name]):
            if item.is_file() and not item.is_symlink():
                item.unlink()
            raise ValueError(f"Could not verify the downloaded file {name}. Run setup again.")
        target = checked_path(dest, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        item.replace(target)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def matches(path, record):
    return (path.is_file() and path.stat().st_size == record["bytes"]
            and sha256(path) == record["sha256"])


def checked_path(root, name):
    path = root / name
    if Path(name).is_absolute() or ".." in Path(name).parts or not path.parent.resolve().is_relative_to(root):
        raise ValueError(f"Invalid data path: {name}")
    return path


def remote(source):
    return source and urlsplit(str(source)).scheme in {"http", "https", "hf"}


@contextmanager
def open_input(source, name, offset):
    if not remote(source):
        with (Path(source) / name).open("rb") as stream:
            stream.seek(offset)
            yield stream, offset
        return
    url = source.rstrip("/") + "/" + quote(name)
    headers = {"Accept-Encoding": "identity"}
    if offset:
        headers["Range"] = f"bytes={offset}-"
    with urlopen(Request(url, headers=headers), timeout=120) as response:
        if response.status == 206:
            if not response.headers.get("Content-Range", "").startswith(f"bytes {offset}-"):
                raise ValueError(f"Invalid range for {name}")
        elif response.status == 200:
            # A static server may ignore Range. Restart the file instead of appending twice.
            offset = 0
        else:
            raise ValueError(f"Unexpected HTTP status {response.status} for {name}")
        yield response, offset


def fetch(source, name, target, record):
    """Keep interrupted transfers resumable. Only publish a verified file."""
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name("." + target.name + ".part")
    if part.is_symlink() or target.is_symlink():
        raise ValueError(f"Expected a regular destination for {name}")
    size = record["bytes"]
    for attempt in range(3):
        offset = part.stat().st_size if part.exists() else 0
        if offset >= size and matches(part, record):
            part.replace(target)
            return
        if offset >= size:
            offset = 0
        try:
            with open_input(source, name, offset) as (stream, start):
                remaining = size - start
                with part.open("ab" if start else "wb") as out:
                    while remaining:
                        buf = stream.read(min(BLOCK, remaining))
                        if not buf:
                            raise EOFError(f"Truncated transfer of {name}")
                        out.write(buf)
                        remaining -= len(buf)
                    if stream.read(1):
                        raise ValueError(f"Unexpected extra data for {name}")
        except (EOFError, OSError, http.client.HTTPException):
            if attempt == 2 or not remote(source):
                raise
            time.sleep(2 ** attempt)
            continue
        if matches(part, record):
            part.replace(target)
            return
        part.unlink()
        if not start:
            raise ValueError(f"Could not verify {name}. Check the source file and release version.")
        # The existing partial file was stale. One clean transfer can recover it.
    raise ValueError(f"Unable to verify {name}")


def check_source(source, lock, dest=DATA):
    if not source:
        raise ValueError("Supply --source with the T0 data directory or mirror URL. See docs/standard.md")
    hub = hub_source(source)
    if hub:
        folder = hub_download(hub, dest.resolve(), ["t0.json"])
        if json.loads((folder / "t0.json").read_bytes()) != lock:
            raise ValueError("Hub t0.json differs from the repository lock")
        return source
    if not remote(source):
        source = Path(source).expanduser().resolve()
        if not (source / "t0.json").is_file():
            raise ValueError("T0 data not found. Supply --source with the reference directory or URL. See docs/standard.md")
    with open_input(source, "t0.json", 0) as (stream, _):
        if json.loads(stream.read(1024 * 1024)) != lock:
            raise ValueError("Source t0.json differs from the repository lock")
    return source


def ensure_esmc_agreement(dest, *, verify_only):
    """Keep the agreement with the reference matrix, including on offline installs."""
    target = checked_path(dest, ESMC_AGREEMENT)
    if target.is_symlink() or target.parent.is_symlink():
        raise ValueError(f"Unexpected symlink for the ESMC agreement: {target}")
    agreement = (ROOT / ESMC_AGREEMENT).read_bytes()
    if target.is_file() and target.read_bytes() == agreement:
        return
    if verify_only:
        raise ValueError(f"Missing or incorrect ESMC agreement: {target}. Rerun ./farmer setup.")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp) / target.name
        staged.write_bytes(agreement)
        staged.replace(target)


def install(source, dest=DATA, *, manifest=LOCK, verify_only=False):
    lock = json.loads(manifest.read_bytes())
    if lock["schema"] != "farmer.standard-data.v1":
        raise ValueError("Unsupported standard data manifest")
    dest = dest.resolve()
    dest.mkdir(parents=True, exist_ok=True)
    files, aliases = lock["files"], lock["aliases"]
    need = []
    for name, record in files.items():
        path = checked_path(dest, name)
        if path.is_symlink():
            raise ValueError(f"Expected a regular installed file for {name}")
        if not matches(path, record):
            need.append(name)
    if need and verify_only:
        raise ValueError("Missing or mismatched standard data: " + ", ".join(need))
    if "plm/esmc.npy" in files:
        ensure_esmc_agreement(dest, verify_only=verify_only)
    hub = hub_source(source) if not verify_only else None
    if need:
        source = check_source(source, lock, dest)
        if source == dest:
            raise ValueError("Cannot repair the data directory from itself")
        space = sum(files[name]["bytes"] for name in need)
        if shutil.disk_usage(dest).free < space:
            raise ValueError(f"The remaining reference files require {space / 1e9:.2f} GB of free space.")
        if hub:
            install_hub(hub, dest, need, files)
        else:
            print(f"Installing {len(need)} reference files ({space / 1e9:.2f} GB)", flush=True)
            for name in need:
                fetch(source, name, checked_path(dest, name), files[name])
    for name, target in aliases.items():
        alias = checked_path(dest, name)
        if target not in files or alias.parent != (dest / target).parent:
            raise ValueError(f"Unexpected Foldseek alias {name}")
        if alias.is_symlink() and os.readlink(alias) == Path(target).name:
            continue
        if verify_only or alias.exists() or alias.is_symlink():
            raise ValueError(f"Missing or incorrect Foldseek alias {name}")
        alias.symlink_to(Path(target).name)
    if not verify_only:
        tmp = dest / ".t0.json.tmp"
        if tmp.is_symlink():
            raise ValueError("Invalid manifest destination")
        shutil.copyfile(manifest, tmp)
        tmp.replace(dest / "t0.json")
    return {"snapshot": lock["snapshot"], "sha256": sha256(manifest), "files": len(files),
            "aliases": len(aliases), "transferred": len(need),
            **({"hub": hub} if hub and need else {}),
            "bytes": sum(item["bytes"] for item in files.values())}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--source", help="T0 directory, mirror URL or pinned hf:// dataset. Defaults to installed data for export.")
    cli.add_argument("--root", type=Path, default=DATA)
    cli.add_argument("--verify-only", action="store_true")
    args = cli.parse_args()
    result = install(args.source or DATA, args.root, verify_only=args.verify_only)
    print(f"Verified {result['files']} reference files in {args.root}")
