#!/usr/bin/env python3
"""Prepare a FARMER self-improvement run."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import farmer_config
from jev_go_level_input_manifest import build, verify_manifest, sha256_file
from model_settings import evaluation_jev, stage_env
from refresh_rsi_baseline import BASELINE, POLICY, baseline
from validate_data_split import LABELS, canonical, load, normalized_sequence, verify


def save(path: Path, value: dict) -> str:
    with path.open("x", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    return str(path)


def command(script: str, args: list[str], env: list[str], timeout: int) -> dict:
    return {
        "executable": sys.executable,
        "args": [str(ROOT / "scripts" / script), *args],
        "inheritEnv": ["HOME", "PATH", *env],
        "timeoutMs": timeout,
    }


def check_development_data(data: Path, split: dict, rows: dict, ontology: Path) -> None:
    """Reject mismatched evaluation files before starting any searches."""
    sys.path.insert(0, str(ROOT / "evaluator"))
    import evaluate_candidate as scorer
    from jev_go_level_evaluator import verify_scoring_ontology

    private = data / "evaluation"
    suite = private / "temporal_gold/all"
    public = suite / "public"
    for path in (private / "private.manifest.json", suite / "evaluator_private/gold.json",
                 public / "manifest.json", public / "targets.fasta", public / "IA.tsv", public / "go-basic.obo"):
        if not path.resolve().is_relative_to(data) or not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing or invalid evaluation file: {path}")
    verify_scoring_ontology(ontology, public / "go-basic.obo")
    manifest = farmer_config.read(private / "private.manifest.json")
    metadata = farmer_config.read(public / "manifest.json")
    gold = farmer_config.read(suite / "evaluator_private/gold.json")
    targets = {}
    for record in (public / "targets.fasta").read_text().split(">")[1:]:
        target = record.split(maxsplit=1)[0]
        if target in targets:
            raise ValueError(f"Duplicate evaluation target: {target}")
        targets[target] = hashlib.sha256(normalized_sequence(">" + record).encode()).hexdigest()
    for doc in (manifest, metadata, gold):
        scorer.validate_hash(doc, "evaluation data")
        if doc.get("suiteId") != scorer.SUITE_ID or doc.get("targetCount") != len(targets):
            raise ValueError("The evaluation files do not match the FARMER benchmark.")
    if manifest.get("partition") == "test" or gold.get("publicManifestHash") != metadata["canonicalHash"]:
        raise ValueError("Use matching development data and labels for self-improvement.")
    cases = {case["proteinId"]: case for case in gold["cases"]}
    if set(cases) != targets.keys() or len(cases) != len(gold["cases"]):
        raise ValueError("The evaluation labels and target sequences must cover the same proteins.")
    for label in LABELS:
        if any(not Path(path).is_relative_to(data) for path in split[label]["fileHashes"]):
            raise ValueError(f"The {label} files must be inside the development directory.")
        aspects = set()
        for row in rows[label]:
            target = row["proteinId"]
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", target):
                raise ValueError(f"Invalid protein ID in {label}")
            if targets.get(target) != row["sequenceHash"]:
                raise ValueError(f"Check the benchmark ID and sequence for {target}.")
            if farmer_config.read(Path(row["goldGoIds"])).get("case") != cases[target]:
                raise ValueError(f"Labels for {target} disagree with the evaluation files.")
            aspects.update(cases[target]["scoredAspects"])
        if not set(scorer.ASPECTS).issubset(aspects):
            raise ValueError(f"The {label} set must cover all three GO aspects.")


def prepare_bundles(root: Path, rows: dict) -> None:
    """Publish one complete retrieval at a time so interrupted runs can reuse it."""
    if root.is_symlink():
        raise ValueError("Use --bundles to supply an external evidence directory.")
    root.mkdir(exist_ok=True)
    settings = farmer_config.load_settings()
    config, device = settings["retrieval"], settings["device"]
    expected = {"schema": "farmer.evidence-manifest.v1", "status": "completed", "device": device,
                "effective_retrieval_sha256": canonical(config), "label_obo_sha256": sha256_file(ROOT / config["labels"])}

    def check_retrieval(target, row):
        receipt = target / "evidence_manifest.json"
        bundle = target / "evidence/evidence_bundle.json"
        if any(not p.resolve().is_relative_to(target) or not p.is_file() for p in (receipt, bundle)):
            raise ValueError(f"Incomplete evidence in {target}. Move it aside and repeat preparation.")
        record = farmer_config.read(receipt)
        if (any(record.get(k) != v for k, v in expected.items())
                or record.get("fasta_sha256") != sha256_file(Path(row["sequence"]))
                or record.get("structure_sha256") != row["structureHash"]
                or record.get("outputs", {}).get("sha256") != sha256_file(bundle)):
            raise ValueError(f"Stale evidence for {row['proteinId']}. Move {target} aside and repeat preparation.")

    pending = []
    for label in LABELS:
        for row in rows[label]:
            target = root / row["proteinId"]
            if target.is_symlink() or (target / "evidence_bundle.json").exists():
                raise ValueError(f"Unexpected bundle layout at {target}. Supply prebuilt data with --bundles.")
            if target.exists():
                check_retrieval(target, row)
            else:
                pending.append(row)
    if not pending:
        return
    with TemporaryDirectory(dir=root) as tmp:
        snapshot = save(Path(tmp) / "retrieval.json", config)
        for index, row in enumerate(pending, 1):
            target = root / row["proteinId"]
            stage = Path(tmp) / "query"
            print(f"Retrieving evidence ({index}/{len(pending)})", file=sys.stderr, flush=True)
            cmd = [sys.executable, ROOT / "python/farmer_evidence.py", "--config", snapshot, "--portable",
                   "--device", device, "--fasta", row["sequence"], "--out", stage]
            if row["structure"]:
                cmd.extend(["--structure", row["structure"]])
            result = subprocess.run(cmd, cwd=ROOT, env=stage_env("evidence", {}, {}), stdout=subprocess.DEVNULL)
            if result.returncode:
                raise ValueError(f"Retrieval failed for {target.name}. Repeat preparation to resume.")
            check_retrieval(stage, row)
            stage.rename(target)


def main() -> None:
    ap = argparse.ArgumentParser(prog="./farmer improve prepare", description=__doc__)
    inputs = ap.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--data", type=Path, help="Development directory with split.json and evaluation/")
    inputs.add_argument("--split", type=Path, help="Training and validation split file for separate inputs")
    ap.add_argument("--out", required=True, type=Path, help="New output directory outside FARMER")
    ap.add_argument("--campaign-id", help="Run name (defaults to the output directory name)")
    ap.add_argument("--bundles", type=Path, help="Use precomputed evidence instead of running retrieval")
    ap.add_argument("--private", type=Path, help="Data directory for the FARMER temporal evaluator")
    ap.add_argument("--evaluator-command", type=Path, help="Custom evaluator command JSON for another benchmark")
    ap.add_argument("--research-command", type=Path, help="Custom method research command JSON")
    ap.add_argument("--ontology", choices=["empty", "full"], default="empty")
    ap.add_argument("--max-iterations", type=int, choices=range(1, 101), metavar="1..100")
    args = ap.parse_args()
    out = args.out.resolve()
    if out.is_relative_to(ROOT) or out.exists():
        ap.error("--out must be a new directory outside FARMER")
    if args.campaign_id is None:
        args.campaign_id = out.name
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}", args.campaign_id):
        ap.error("invalid campaign ID")
    if args.data:
        if args.private or args.evaluator_command:
            ap.error("use --split with --private or --evaluator-command")
        args.data = args.data.resolve()
        args.split = args.data / "split.json"
        args.private = args.data / "evaluation"
        if args.data.is_relative_to(ROOT) or not args.split.resolve().is_relative_to(args.data):
            ap.error("use a development directory with its own split.json outside FARMER")
    elif args.evaluator_command:
        if args.private or args.bundles or args.ontology != "empty":
            ap.error("a custom evaluator owns all prediction, data and ontology settings")
    elif not args.private or not args.bundles:
        ap.error("provide --private and --bundles for the FARMER temporal evaluator, or --evaluator-command")
    if load(BASELINE) != baseline():
        ap.error("baseline bindings differ from the installed policy, evaluator or resources")
    policy = load(ROOT / POLICY)
    if not args.evaluator_command:
        # The evaluator reads credentials at scoring time.
        args.model, args.api_url, _ = evaluation_jev()
    split = load(args.split)
    # Resolve the draft once, then bind every file used by the controller.
    for label in ("training", "validation", "test"):
        if label in split:
            for key in ("proteinsFile", "goldRoot"):
                split[label][key] = str((args.split.resolve().parent / split[label][key]).resolve())
    rows = verify(split, seal=True)
    if split["validation"]["evaluationPhase"] == "after_freeze_only" and not args.evaluator_command:
        ap.error("the FARMER temporal evaluator requires aggregate validation during development")
    os.umask(0o077)
    if args.data:
        check_development_data(args.data, split, rows, ROOT / "resources/ontology" / f"{args.ontology}.json")
        if not args.bundles:
            args.bundles = args.data / "bundles"
            if out.is_relative_to(args.bundles):
                ap.error("choose a run directory separate from evidence bundles")
            prepare_bundles(args.bundles, rows)
    if args.private and not (args.private / "private.manifest.json").is_file():
        ap.error("missing private.manifest.json in the evaluation directory")
    out.mkdir(parents=True)
    try:
        write_profile(args, out, split, rows, policy)
    except BaseException:
        shutil.rmtree(out)
        raise


def write_profile(args, out, split, rows, policy):
    split_path = save(out / "split.json", split)

    if args.evaluator_command:
        evaluator = load(args.evaluator_command)
    else:
        private = args.private.resolve()
        # Keep evaluator inputs separate from the campaign's training read tool.
        inputs = out / "evidence.json"
        paths = {}
        for label in ("training", "validation"):
            ids = out / f"{label}.txt"
            ids.write_text("".join(row["proteinId"] + "\n" for row in rows[label]), encoding="utf-8")
            paths[label] = ids
        build(argparse.Namespace(
            ontology=ROOT / "resources/ontology" / f"{args.ontology}.json",
            train_bundles=args.bundles, validation_bundles=args.bundles,
            train_target_ids=paths["training"], validation_target_ids=paths["validation"],
            output=inputs,
        ))
        manifest = verify_manifest(inputs)
        for label in ("training", "validation"):
            for row, bound in zip(rows[label], manifest["splits"][label]["targets"], strict=True):
                if load(bound["bundlePath"])["protein"]["sequence_sha256"] != row["sequenceHash"]:
                    raise ValueError(f"sequence and evidence disagree for {row['proteinId']}")
        env = ["JEV_API_KEY", "JEV_API_URL", "JEV_TIMEOUT_MS",
               "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY"]
        evaluator = command("jev_go_level_evaluator.py", [
            "--input-manifest", str(inputs), "--manifest-sha256", sha256_file(inputs),
            "--train-proteins", split["training"]["proteinsFile"],
            "--train-gold-root", split["training"]["goldRoot"],
            "--validation-proteins", split["validation"]["proteinsFile"],
            "--private", str(private), "--model", args.model, "--api-url", args.api_url,
            "--max-cards-per-board", str(policy["maxCardsPerBoard"]),
            "--global-top-per-batch", str(policy["globalTopPerBatch"]),
        ], env, 86_400_000)
    research = load(args.research_command) if args.research_command else command("method_research.py", [], [], 120_000)
    profile = {
        "schemaVersion": "farmer.self-improvement-profile.v1",
        "campaignId": args.campaign_id, "runRoot": str(out / "run"),
        "dataSplitManifest": split_path,
        "researchCommandFile": save(out / "research.json", research),
        "evaluatorCommandFile": save(out / "evaluator.json", evaluator),
        "evaluatorContractHash": canonical(evaluator),
        "publishedHistory": None,
        **{key: policy[key] for key in (
            "metricId", "minimumImprovement", "plateauPatience", "maxStageAttempts", "developmentObjective"
        )},
        "maxIterations": args.max_iterations or policy["maxIterations"],
    }
    print(save(out / "profile.json", profile))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, IndexError) as exc:
        sys.exit(f"Could not prepare self-improvement. {exc}")
