#!/usr/bin/env python3
"""Install the three CPU PLM workers and check their actual inference imports."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess

from farmer_evidence import MODEL_ENVS


REPO = Path(__file__).resolve().parents[1]
IMPORTS = {
    "esm2": "from transformers import AutoTokenizer, EsmModel",
    "esmc": """
from esm.models.esmc import ESMC
from esm.sdk.api import ESMProtein, LogitsConfig
from esm.tokenization import get_esmc_model_tokenizers
""",
    "protrek": """
sys.path.insert(0, sys.argv[1])
from model.ProTrek.protrek_trimodal_model import ProTrekTrimodalModel
""",
}


def install(root: Path, name: str, uv: str, env: dict[str, str]) -> dict:
    venv = root / "envs" / MODEL_ENVS[name]
    python = venv / "bin/python"
    lock = REPO / f"resources/locks/plm-{name}-cpu.txt"
    if not python.is_file():
        subprocess.run([uv, "venv", "--quiet", "--python", "3.11", venv], check=True, env=env)
    if not (venv / "pyvenv.cfg").is_file():
        raise RuntimeError(f"Expected a Python virtual environment at {venv}")
    subprocess.run([uv, "pip", "install", "--quiet", "--python", python, "--require-hashes",
                    "--only-binary", ":all:", "--link-mode", "copy", "--strict", "-r", lock],
                   check=True, env=env)
    # A package metadata check alone misses imports required by the upstream workers.
    code = (
        "import json, sys, torch, numpy, transformers\n" + IMPORTS[name] +
        "\nprint(json.dumps(dict(python=sys.version.split()[0], torch=torch.__version__, "
        "numpy=numpy.__version__, transformers=transformers.__version__)))"
    )
    versions = subprocess.check_output(
        [python, "-I", "-B", "-c", code, root / "src/ProTrek-t0"], env=env, text=True,
    )
    return {"lockSha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
            "versions": json.loads(versions.strip().splitlines()[-1])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=REPO / "resources/models/plm")
    parser.add_argument("--offline", action="store_true", help="Use the local uv cache only")
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        parser.error("The pinned CPU wheels require x86-64 Linux")
    uv = shutil.which(os.environ.get("FARMER_UV", "uv"))
    if not uv:
        parser.error("Install uv and add it to PATH")
    root = args.root.resolve()
    if not (root / "src/ProTrek-t0/model/ProTrek/protrek_trimodal_model.py").is_file():
        parser.error("Install the model files with standard_weights.py before checking the workers")
    env = {**os.environ, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}
    env.setdefault("UV_HTTP_TIMEOUT", "180")
    if args.offline:
        env["UV_OFFLINE"] = "1"
    workers = {}
    for name in MODEL_ENVS:
        workers[name] = install(root, name, uv, env)
    receipt = root / "standard-plm-env.json"
    receipt.write_text(json.dumps(workers, indent=2) + "\n", encoding="utf-8")
    print("Verified all three PLM environments.")


if __name__ == "__main__":
    main()
