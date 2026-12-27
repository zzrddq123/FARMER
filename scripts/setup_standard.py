#!/usr/bin/env python3
"""Install and verify FARMER tools, the T0 reference database and PLM weights."""
from __future__ import annotations

import argparse
import ctypes
import fcntl
import json
import os
import platform
import shutil
import subprocess
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
import farmer_config
import standard_data as data
import standard_weights as weights
from resource_check import missing_resources

TOOLS = ROOT / "resources/tools"
PLM = ROOT / "resources/models/plm"
RUNTIME = ROOT / ".runtime/standard"


def save(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def bootstrap_uv(offline):
    """Pin the installer locally so no system Python packages need to change."""
    spec = json.loads((ROOT / "resources/locks/uv.json").read_bytes())
    binary = RUNTIME / "uv"
    if binary.exists():
        if data.sha256(binary) != spec["binarySha256"]:
            raise ValueError(f"Unexpected uv binary in {RUNTIME}")
        return
    archive = RUNTIME / "uv.whl"
    if not data.matches(archive, spec):
        if offline:
            raise ValueError("No verified local uv wheel. Run the initial installation online.")
        data.fetch(*spec["url"].rsplit("/", 1), archive, spec)
    tmp = binary.with_suffix(".partial")
    with zipfile.ZipFile(archive) as wheel, wheel.open(spec["member"]) as stream, tmp.open("wb") as out:
        shutil.copyfileobj(stream, out)
    if data.sha256(tmp) != spec["binarySha256"]:
        raise ValueError("uv binary checksum mismatch")
    tmp.chmod(0o755)
    tmp.replace(binary)


def check_machine():
    if sys.version_info < (3, 11):
        raise ValueError("Standard requires Python 3.11 or newer")
    if platform.system() != "Linux" or platform.machine() != "x86_64" or "avx2" not in Path("/proc/cpuinfo").read_text().split():
        raise ValueError("Standard requires Linux x86-64 with AVX2")
    missing = [exe for exe in ("gcc", "make", "node", "npm") if not shutil.which(exe)]
    if missing:
        raise ValueError("Missing programs: " + ", ".join(missing))
    ctypes.CDLL("libgomp.so.1")
    version = subprocess.check_output(["node", "-p", "process.versions.node"], text=True).strip()
    if tuple(map(int, version.split(".")[:2])) < (22, 19):
        raise ValueError("Use Node.js 22.19 or newer")


def check_install_layout(retrieval):
    """Verify the installation targets against the T0 release, independent of query settings."""
    paths = retrieval["paths"]
    files = farmer_config.read(data.LOCK)["files"]
    checksums = farmer_config.reference_checksums(retrieval)
    if (set(paths) != farmer_config.PATHS or "labels_sha256" not in checksums
            or "annotation_sha256" not in checksums):
        raise ValueError("Setup requires the bundled T0 paths. Set custom paths in configs/farmer.local.json.")

    indexes = {
        "blast_db": ("blast/swissprot_", ".pin"),
        "foldseek_swissprot_db": ("foldseek/afdb_swissprot_", ".dbtype"),
        "foldseek_pdb_db": ("foldseek/pdb", ".dbtype"),
        "plm_index": ("plm/", "/manifest.json"),
    }
    for key, (prefix, suffix) in indexes.items():
        name = paths[key].removeprefix("resources/databases/").rstrip("/")
        entry = name + suffix
        if (not paths[key].startswith("resources/databases/") or not entry.startswith(prefix)
                or entry not in files):
            raise ValueError(f"Unknown T0 reference path for {key}. Set custom paths in configs/farmer.local.json.")

    targets = {"blastp_bin": TOOLS / "bin/blastp", "foldseek_bin": TOOLS / "bin/foldseek", "models": PLM}
    for tool in ("merizo", "chainsaw"):
        targets[tool + "_root"] = TOOLS / tool
        targets[tool + "_python"] = TOOLS / tool / ".venv/bin/python"
    for key, target in targets.items():
        if ROOT / paths[key] != target:
            raise ValueError(f"Unexpected installation path for {key}.")


def install_report_renderer(env, offline):
    """Install the HTML renderer independently of the system and PLM interpreters."""
    root = RUNTIME / "report"
    python = root / "bin/python"
    runtime = {**env, "PLAYWRIGHT_BROWSERS_PATH": str(root / "browsers")}
    if not python.is_file():
        subprocess.run(["uv", "venv", "--quiet", "--python", "3.11", root], check=True, env=runtime)
    subprocess.run(["uv", "pip", "install", "--quiet", "--python", python,
                    "--only-binary", ":all:", "--strict", "-r", ROOT / "resources/locks/report.txt"],
                   env=runtime, check=True)
    if not offline:
        # A blocked browser CDN should not prevent retrieval, ranking or interactive reports.
        subprocess.run([python, "-m", "playwright", "install", "--only-shell", "chromium", "--no-progress"],
                       env=runtime, check=False)
    # Some headless hosts lack Chromium system libraries. The embedded WebGL
    # viewer still works on the reader's machine.
    probe = subprocess.run([python, "-c",
        "import numpy, PIL; from playwright.sync_api import sync_playwright\n"
        "with sync_playwright() as p: p.chromium.launch(headless=True).close()"],
        env=runtime, capture_output=True, text=True)
    if probe.returncode:
        print("Chromium could not start. Reports will use the embedded 3D viewer without static previews.",
              file=sys.stderr)
    return {"staticPreviews": probe.returncode == 0}


def install(args, env):
    check_machine()
    cfg = farmer_config.load_settings(portable=True)
    check_install_layout(cfg["retrieval"])
    source = None if args.offline and data.remote(args.source) else args.source
    if not data.hub_source(source) and not (data.DATA / "t0.json").is_file():
        data.check_source(source, json.loads(data.LOCK.read_bytes()))
    bootstrap_uv(args.offline)
    env.update(PATH=str(RUNTIME) + os.pathsep + env["PATH"], UV_PYTHON_INSTALL_DIR=str(RUNTIME / "python"),
               UV_CACHE_DIR=str(RUNTIME / "uv-cache"), UV_PYTHON_PREFERENCE="only-managed",
               FARMER_UV=str(RUNTIME / "uv"), UV_HTTP_TIMEOUT="180", PYTHONNOUSERSITE="1")
    if args.offline:
        env.update(UV_OFFLINE="1", npm_config_offline="true")
    def run(*cmd):
        subprocess.run(cmd, cwd=ROOT, env=env, check=True)
    lock = data.sha256(ROOT / "package-lock.json")
    marker = ROOT / "node_modules/.farmer-npm-lock"
    if not (marker.is_file() and marker.read_text().strip() == lock and (ROOT / "node_modules/.bin/tsx").is_file()):
        run("npm", "ci", "--include=dev", "--no-audit", "--no-fund")
        marker.write_text(lock + "\n")
    run("uv", "python", "install", "3.11", "--no-bin")
    offline = ["--offline"] if args.offline else []
    if data.hub_source(source):
        # The Hub client gets an isolated environment, separate from model dependencies.
        if not shutil.which("hf"):
            client = RUNTIME / "hub-client"
            if not (client / "bin/python").is_file():
                run("uv", "venv", "--quiet", "--python", "3.11", str(client))
            run("uv", "pip", "install", "--quiet", "--python", str(client / "bin/python"),
                "-r", str(ROOT / "resources/locks/hub-client.txt"))
            # standard_data invokes hf from the setup process, outside the model workers.
            os.environ["PATH"] = str(client / "bin") + os.pathsep + os.environ["PATH"]
        if not (data.DATA / "t0.json").is_file():
            data.check_source(source, json.loads(data.LOCK.read_bytes()))
    renderer = install_report_renderer(env, args.offline)
    print("Checking reference data, tools and PLM weights", flush=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        databases = pool.submit(data.install, source)
        models = pool.submit(weights.install, PLM, args.weights_source, offline=args.offline)
        tools = pool.submit(run, sys.executable, "python/standard_tools.py", "--root", TOOLS, *offline)
        model_stats = models.result()
        run(sys.executable, "python/standard_plm_env.py", "--root", PLM, *offline)
        tools.result()
        data_stats = databases.result()
    missing = missing_resources(cfg["retrieval"])
    if missing:
        raise ValueError("Missing Standard resources:\n" + "\n".join(missing))
    tool_stats = json.loads((TOOLS / "standard-tools.json").read_bytes())
    workers = json.loads((PLM / "standard-plm-env.json").read_bytes())
    result = {"schema": "farmer.standard-install.v1", "database": data_stats, "models": model_stats,
              "renderer": renderer,
              "tools": tool_stats, "workers": workers, "npmLockSha256": lock}
    save(RUNTIME / "installation.json", result)
    if farmer_config.initialise_settings():
        print("Created configs/farmer.local.json for your models and prediction settings.", flush=True)
    print("FARMER installation verified.", flush=True)
    return result


def main():
    p = argparse.ArgumentParser(prog="./farmer setup", description=__doc__)
    p.add_argument("--profile", choices=["standard"], default="standard", help=argparse.SUPPRESS)
    p.add_argument("--source", default=data.default_source(),
                   help="T0 directory, mirror URL or hf://datasets/OWNER/NAME@COMMIT/T0")
    p.add_argument("--weights-source", type=Path, help="Local PLM root instead of official model downloads")
    p.add_argument("--offline", action="store_true", help="Require local files and warm dependency caches")
    p.add_argument("--install-only", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()
    key = os.environ.get("JEV_API_KEY_ENV") or "AI_GATEWAY_API_KEY"
    exclude = {key, "JEV_API_KEY", "JEV_API_KEY_ENV", "JEV_API_URL", "AI_GATEWAY_API_KEY", "FARMER_REPORT_API_KEY", "PYTHONPATH", "PYTHONHOME",
               "VIRTUAL_ENV", "STRIDE_EXE", "HF_TOKEN", "HF_TOKEN_PATH", "HF_HOME",
               "HUGGING_FACE_HUB_TOKEN", "HF_HUB_CACHE", "HF_XET_CACHE"}
    env = {k: v for k, v in os.environ.items() if k not in exclude}
    for name in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        env.setdefault(name, "4")
    RUNTIME.mkdir(parents=True, exist_ok=True)
    with (RUNTIME / "setup.lock").open("a") as guard:
        fcntl.flock(guard.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        start = time.monotonic()
        install(args, env)
        print(f"Completed in {time.monotonic()-start:.1f} s", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, EOFError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Standard setup stopped. {exc}")
