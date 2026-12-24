"""Rank a prepared evidence bundle with the current prediction settings."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
import farmer_config
from model_settings import stage_env


def main():
    command = [ROOT / "node_modules/.bin/tsx", ROOT / "scripts/jev_go_level_rank.ts"]
    parser = argparse.ArgumentParser(prog="./farmer rank", add_help=False, allow_abbrev=False)
    parser.add_argument("--config", type=Path)
    args, remaining = parser.parse_known_args()
    if "--help" in remaining or "-h" in remaining:
        return subprocess.call([*command, "--help"])
    try:
        credentials = {}
        cfg = farmer_config.load_settings(args.config, credentials=credentials)
        env = stage_env("rank", cfg, credentials)
    except (OSError, TypeError, ValueError) as error:
        parser.error(str(error))
    # Never pass the local file or its credentials as command-line arguments.
    return subprocess.run([*command, "--config", "-", *remaining], text=True, input=json.dumps(cfg), env=env).returncode


if __name__ == "__main__":
    sys.exit(main())
