#!/usr/bin/env python3
"""Install or verify the pinned query models and ProTrek inference source."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import shutil

if __package__:
    from .standard_data import checked_path, fetch, matches, sha256
else:
    from standard_data import checked_path, fetch, matches, sha256


REPO = Path(__file__).resolve().parents[1]
MANIFEST = REPO / "resources/locks/weights.json"
DEFAULT = REPO / "resources/models/plm"


def install(root: Path = DEFAULT, source: Path | None = None, *, offline: bool = False,
            manifest: Path = MANIFEST) -> dict:
    """Use a local source exclusively when given. Existing files must match their pins."""
    root = root.resolve()
    if source is not None:
        source = source.expanduser().resolve()
    lock = json.loads(manifest.read_bytes())
    if lock["schema"] != "farmer.standard-weights.v1":
        raise ValueError("Unsupported PLM manifest")
    jobs = []
    count = size = 0
    for group in lock["groups"].values():
        directory = group["directory"]
        origin = checked_path(source, directory) if source is not None else group["baseUrl"]
        for name, spec in group["files"].items():
            rel = Path(directory) / name
            dest = checked_path(root, rel)
            count += 1
            size += spec["bytes"]
            if dest.is_symlink():
                raise ValueError(f"Expected a regular model file for {rel}")
            if dest.exists():
                if not matches(dest, spec):
                    raise ValueError(f"Existing file differs from the pinned model. Check or move {dest}")
                continue
            if offline and source is None:
                raise FileNotFoundError(f"Missing offline PLM resource {dest}")
            if source is not None:
                local = checked_path(source, rel)
                if not local.is_file() or local.stat().st_size != spec["bytes"]:
                    raise ValueError(f"Missing or incomplete PLM source file {local}")
            jobs.append((origin, name, dest, spec))

    if jobs:
        root.mkdir(parents=True, exist_ok=True)
        space = sum(job[3]["bytes"] for job in jobs)
        if shutil.disk_usage(root).free < space:
            raise ValueError(f"The remaining PLM files require {space / 1e9:.2f} GB of free space.")
        # Start all three large transfers before fetching the tokenizer and source files.
        jobs.sort(key=lambda job: -job[3]["bytes"])
        print(f"Installing {len(jobs)} PLM files ({space / 1e9:.2f} GB)", flush=True)
        with ThreadPoolExecutor(max_workers=4) as executor:
            tasks = [executor.submit(fetch, *job) for job in jobs]
            for task in tasks:
                task.result()
    return {"manifestSha256": sha256(manifest), "bytes": size, "files": count,
            "transferred": len(jobs), "source": "local" if source is not None else "official" if jobs else "installed"}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT)
    parser.add_argument("--source", type=Path, help="Local PLM root with models/ and src/. Never fetches remote files.")
    parser.add_argument("--offline", action="store_true", help="Require installed resources or local --source")
    args = parser.parse_args()
    try:
        result = install(args.root, args.source, offline=args.offline)
    except (ValueError, RuntimeError, OSError, EOFError) as exc:
        parser.exit(1, f"PLM installation failed. {exc}\n")
    print(f"Verified {result['files']} PLM files in {args.root}")


if __name__ == "__main__":
    main()
