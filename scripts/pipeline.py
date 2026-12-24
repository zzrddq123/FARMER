#!/usr/bin/env python3
"""Build evidence, rank GO terms and optionally render a report for one query."""
import argparse
import hashlib
import json
import shutil
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
import farmer_config
from model_settings import stage_env
from query_confidence import query_confidence


def main():
    parser = argparse.ArgumentParser(prog="./farmer predict", description=__doc__,
                                     epilog="Set the default output with report.enabled in configs/farmer.local.json.")
    farmer_config.add_query_inputs(parser)
    farmer_config.add_options(parser)
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--go-only", dest="report_mode", action="store_const", const="off",
                        help="Predict and rank GO terms only.")
    output.add_argument("--report", dest="report_mode", action="store_const", const="live",
                        help="Include a function report with the ranked GO terms.")
    output.add_argument("--no-report", dest="report_mode", action="store_const", const="off",
                        help=argparse.SUPPRESS)
    parser.add_argument("--plddt-from-b-factor", action="store_true",
                        help="Confirm that an unlabelled PDB stores pLDDT in its B-factor column.")
    parser.add_argument("--output", type=Path, required=True, help="Directory for predictions and the optional report")
    args = parser.parse_args()
    if args.plddt_from_b_factor and (not args.structure or args.structure.suffix.lower() != ".pdb"):
        parser.error("--plddt-from-b-factor requires a PDB structure.")
    credentials = {}
    config = farmer_config.from_cli(args, parser, credentials=credentials)
    out = args.output.resolve()
    if (out / "prediction").exists():
        parser.error("Prediction output already exists. Use a new --output directory.")
    try:
        ranking_env = stage_env("rank", config, credentials)
        key_name = ranking_env["JEV_API_KEY_ENV"]
        if not ranking_env[key_name]:
            parser.error(f"Set jev.apiKey in configs/farmer.local.json or set {key_name} for the selected endpoint.")
        if "jevApiUrl" in config:
            config["jevApiUrl"] = ranking_env.get("JEV_API_URL", config["jevApiUrl"])
        if config["reportMode"] == "live":
            report_env = stage_env("report", config, credentials)
            for field, var in (("reportApiUrl", "FARMER_REPORT_API_URL"),
                               ("reportModelId", "FARMER_REPORT_MODEL"),
                               ("reportReasoningEffort", "FARMER_REPORT_REASONING_EFFORT")):
                if report_env.get(var):
                    config[field] = report_env[var]
            if config["reportTransport"] == "codex":
                if not shutil.which("codex"):
                    parser.error("Install and authenticate the Codex CLI for the selected report transport.")
            else:
                from report_responses_transport import report_credentials
                report_credentials(report_env)
    except ValueError as error:
        parser.error(str(error))
    out.mkdir(parents=True, exist_ok=True)
    snapshot = out / "effective_config.json"
    # Both stages consume the same snapshot even if the source file changes mid-run.
    if snapshot.exists():
        if farmer_config.read(snapshot) != config:
            parser.error("The output directory contains different settings. Choose a new --output.")
    else:
        with snapshot.open("x", encoding="utf-8") as stream:
            json.dump(config, stream, indent=2)
            stream.write("\n")
    build = [sys.executable, ROOT / "python/farmer_evidence.py", "--fasta", args.fasta.resolve(),
             "--out", out / "query", "--config", snapshot, "--portable"]
    for name in ["structure", "observations", "plm"]:
        path = getattr(args, name)
        if path:
            build.extend(["--" + name, path.resolve()])
    retrieval_env = stage_env("evidence", config, credentials)
    subprocess.run(build, check=True, cwd=ROOT, env=retrieval_env)
    tsx = ROOT / "node_modules/.bin/tsx"
    evidence = out / "query/evidence/evidence_bundle.json"
    subprocess.run([tsx, "scripts/jev_go_level_rank.ts", "--config", snapshot,
                    "--evidence-bundle", evidence, "--output", out / "prediction"], check=True, cwd=ROOT,
                   env=ranking_env)
    if config["reportMode"] == "live":
        # Resolve confidence only for display, after Jev has finished scoring.
        confidence = None
        if args.structure:
            source = args.structure.resolve()
            manifest = farmer_config.read(out / "query/evidence_manifest.json")
            if source.is_file() and hashlib.sha256(source.read_bytes()).hexdigest() == manifest.get("structure_sha256"):
                confidence = query_confidence(source, out / "query/input/structure.pdb", args.plddt_from_b_factor)
        report_input = {"runDir": str(out), "rankingOntologyMode": config["rankingOntologyMode"],
                        "queryConfidence": confidence}
        subprocess.run([tsx, "scripts/jev_function_report.ts"], input=json.dumps(report_input),
                       text=True, check=True, cwd=ROOT, env=report_env)


if __name__ == "__main__":
    main()
