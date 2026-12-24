#!/usr/bin/env python3
"""Evaluate FARMER on a temporal split and return per-protein diagnostics for training only."""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from dual_split_evaluator import (
    EVALUATOR_WORKERS,
    bind_runtime_root,
    load_rows,
    score,
    training_diagnostic,
)
from jev_go_level_input_manifest import verify_manifest, sha256_file

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from model_settings import evaluation_jev

PRIMARY_METRIC_ID = "validation_mean_fmax"
PREDICTION_TIMEOUT_SECONDS = max(60, int(os.environ.get("FARMER_JEV_GO_LEVEL_TIMEOUT_SECONDS", "900")))
NPM = os.environ.get("FARMER_NPM", "npm")


def verify_scoring_ontology(ranking: Path, scoring: Path) -> None:
    """Both ranking modes and the full scoring graph must share the frozen GO release."""
    baseline = Path(__file__).resolve().parents[1] / "resources/locks/baseline.json"
    bindings = json.loads(baseline.read_bytes())["evidenceBindings"]
    expected = next((row["sha256"] for row in bindings if row["path"] == "resources/ontology/go-basic.obo"), None)
    if not expected or json.loads(ranking.read_bytes()).get("sourceSha256") != expected:
        raise RuntimeError("The ranking ontology must use the frozen T0 GO release")
    if sha256_file(scoring) != expected:
        raise RuntimeError("Scoring requires the complete frozen T0 ontology")


def evaluator_env(name: str, default: str | None = None) -> str | None:
    return os.environ.get(f"FARMER_{name}", os.environ.get(f"PI_AUTONOMOUS_RSI_{name}", default))


def run_process(command: list[str], cwd: Path, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    process = subprocess.Popen(
        command,
        cwd=cwd,
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=PREDICTION_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as exc:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout_after, stderr_after = process.communicate()
        raise RuntimeError(
            f"prediction timed out after {PREDICTION_TIMEOUT_SECONDS}s: "
            f"{(stdout_after or exc.stdout or '')[-2000:]} {(stderr_after or exc.stderr or '')[-2000:]}"
        ) from exc
    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


def install_candidate_dependencies(workspace: Path) -> None:
    tsx = workspace / "node_modules/.bin/tsx"
    if tsx.is_file():
        return
    env = {name: os.environ[name] for name in ("PATH", "HOME") if name in os.environ}
    result = subprocess.run([NPM, "ci", "--ignore-scripts"], cwd=workspace, env=env, text=True, capture_output=True, timeout=3600)
    if result.returncode != 0 or not tsx.is_file():
        raise RuntimeError(f"candidate dependency install failed: {result.stderr[-4000:]}")


def bundle_evidence_ids(bundle: Path) -> set[str]:
    document = json.loads(bundle.read_text(encoding="utf-8"))
    values = document.get("evidence_ids", [])
    return {str(value) for value in values if isinstance(value, str) and value}


def validate_request_artifacts(run_dir: Path, bundle: Path, target: str) -> tuple[int, int]:
    """Fixed evaluator-side audit of serialized Jev requests.

    The candidate implementation performs the same check before transport.  A
    second check here is intentionally independent of candidate code: a request
    cannot contain a GO ID, bound target identifier, or raw host evidence ID.
    """
    request_files = sorted(run_dir.glob("jev_go_level_request_*.json"))
    if not request_files:
        aggregation = json.loads((run_dir / "go_level_evidence_aggregation.json").read_text(encoding="utf-8"))
        by_aspect = aggregation.get("cardsByAspect", {})
        aspects = ("molecular_function", "biological_process", "cellular_component")
        if all(by_aspect.get(aspect) == [] for aspect in aspects) and not read_ranked_prediction(
            run_dir / "go_level_ranked_predictions.json", target
        ):
            return 0, 0
        raise RuntimeError(f"no Jev request artifacts were produced for {target}")
    forbidden = bundle_evidence_ids(bundle) | {target}
    total_candidates = 0
    for path in request_files:
        document = json.loads(path.read_text(encoding="utf-8"))
        request = document.get("request")
        if not isinstance(request, dict):
            raise RuntimeError(f"invalid Jev request artifact: {path}")
        serialized = json.dumps(request, ensure_ascii=False, sort_keys=True)
        if "GO:" in serialized.upper() or any(token in serialized for token in forbidden):
            raise RuntimeError(f"Jev request leaks host identifiers: {path}")
        state = request.get("state")
        board = state.get("board") if isinstance(state, dict) else None
        candidates = board.get("candidates") if isinstance(board, dict) else None
        if not isinstance(candidates, list) or not candidates:
            raise RuntimeError(f"Jev request has no candidate board: {path}")
        tokens = [candidate.get("cardToken") for candidate in candidates if isinstance(candidate, dict)]
        if len(tokens) != len(candidates) or any(not isinstance(token, str) for token in tokens) or len(tokens) != len(set(tokens)):
            raise RuntimeError(f"Jev request candidate tokens are invalid: {path}")
        total_candidates += len(candidates)
    return len(request_files), total_candidates


def read_ranked_prediction(path: Path, target: str) -> list[tuple[str, str, str]]:
    document = json.loads(path.read_text(encoding="utf-8"))
    if document.get("schemaVersion") != "farmer-go-level-ranked-predictions.v1":
        raise RuntimeError(f"unsupported Jev ranked prediction schema: {path}")
    rows = document.get("rows")
    if not isinstance(rows, list):
        raise RuntimeError(f"ranked prediction rows are missing: {path}")
    scores: dict[str, float] = {}
    for row in rows:
        if not isinstance(row, dict):
            raise RuntimeError(f"invalid ranked prediction row: {path}")
        go_id = row.get("goId")
        if not isinstance(go_id, str) or not re.fullmatch(r"GO:\d{7}", go_id):
            raise RuntimeError(f"invalid GO identifier in ranked prediction: {path}")
        raw_score = row.get("globalProbability")
        if raw_score is None:
            raw_score = row.get("localProbability")
        try:
            score_value = float(raw_score)
        except (TypeError, ValueError) as exc:
            raise RuntimeError(f"invalid Jev score in ranked prediction: {path}") from exc
        if not math.isfinite(score_value) or score_value < 0 or score_value > 1:
            raise RuntimeError(f"Jev score is outside [0,1]: {path}")
        scores[go_id] = max(scores.get(go_id, 0.0), score_value)
    return [(target, go_id, f"{value:.12g}") for go_id, value in sorted(scores.items())]


def ranking_environment(mode: str, model: str, endpoint: str | None = None) -> dict[str, str]:
    """Keep provider credentials out of the profile, replay and other workers."""
    allowed = ("PATH", "JEV_TIMEOUT_MS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY")
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env["JEV_P3_MODE"] = mode
    if mode == "replay":
        if "JEV_REPLAY_DIR" in os.environ:
            env["JEV_REPLAY_DIR"] = os.environ["JEV_REPLAY_DIR"]
        return env
    configured_model, url, key = evaluation_jev()
    if endpoint is not None and (url != endpoint or model != configured_model):
        raise ValueError("Jev settings changed. Restore the original endpoint and model or prepare a new run.")
    if not key:
        raise ValueError("Set jev.apiKey in configs/farmer.local.json or set JEV_API_KEY for the selected endpoint.")
    env.update(JEV_API_URL=url, JEV_API_KEY=key, JEV_API_KEY_ENV="JEV_API_KEY")
    return env


def run_one_target(
    workspace: Path,
    split: str,
    target_row: dict[str, Any],
    root: Path,
    ontology: Path,
    mode: str,
    model: str,
    max_cards: int,
    global_top: int,
    donor_policy: str,
    rank_env: dict[str, str] | None = None,
) -> tuple[str, int, int]:
    target = str(target_row["targetId"])
    bundle = Path(str(target_row["bundlePath"])).resolve()
    if not bundle.is_file():
        raise RuntimeError(f"missing bound evidence bundle: {bundle}")
    run_dir = root / "prediction-runtime" / split / "runs" / target
    ranked = run_dir / "go_level_ranked_predictions.json"
    output_dir = run_dir
    receipt = run_dir / "run_manifest.json"
    incomplete = (run_dir / "prediction.lock").exists() or not ranked.is_file() or not receipt.is_file()
    if incomplete:
        if mode == "live" and run_dir.exists():
            raise RuntimeError(f"interrupted live request for {target} requires reconciliation before retry")
        if run_dir.exists():
            shutil.rmtree(run_dir)
        output_dir.mkdir(parents=True, exist_ok=True)
        command = [
            str(workspace / "node_modules/.bin/tsx"),
            "scripts/jev_go_level_rank.ts",
            "--evidence-bundle", str(bundle),
            "--output", str(output_dir),
            "--ontology", str(ontology),
            "--model", model,
            "--max-cards-per-board", str(max_cards),
            "--global-top-per-batch", str(global_top),
        ]
        result = run_process(command, workspace, rank_env or ranking_environment(mode, model))
        (run_dir / "jev_go_level.stdout.log").write_text(result.stdout + "\n" + result.stderr, encoding="utf-8")
        if result.returncode != 0 or not ranked.is_file():
            raise RuntimeError(f"GO-level Jev prediction failed for {split}/{target}: {result.stderr[-4000:]}")
    if (run_dir / "prediction.lock").exists():
        raise RuntimeError(f"incomplete ranking output for {target}")
    metadata = json.loads(receipt.read_text(encoding="utf-8"))
    expected = {
        "mode": mode, "modelId": model, "maxCardsPerBoard": max_cards,
        "globalTopPerBatch": global_top, "ontologySha256": sha256_file(ontology),
        "evidenceBundleSha256": target_row["bundleSha256"], "donorPolicy": donor_policy,
    }
    if any(metadata.get(key) != value for key, value in expected.items()):
        raise RuntimeError(f"prediction binding changed for {target}")
    request_count, candidate_count = validate_request_artifacts(run_dir, bundle, target)
    rows = read_ranked_prediction(ranked, target)
    combined = run_dir / "go_predictions.tsv"
    with combined.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle, delimiter="\t", lineterminator="\n")
        writer.writerow(["target_id", "go_id", "score"])
        writer.writerows(rows)
    return target, request_count, candidate_count


def run_split(
    workspace: Path,
    split: str,
    rows: list[dict[str, Any]],
    root: Path,
    ontology: Path,
    mode: str,
    model: str,
    max_cards: int,
    global_top: int,
    donor_policy: str,
    rank_env: dict[str, str],
) -> tuple[Path, int, int, int]:
    split_root = root / split
    split_root.mkdir(parents=True, exist_ok=True)
    completed: dict[str, tuple[int, int]] = {}
    pending = rows
    if pending:
        with ThreadPoolExecutor(max_workers=EVALUATOR_WORKERS, thread_name_prefix=f"jev-{split}") as executor:
            futures = {
                executor.submit(run_one_target, workspace, split, row, root, ontology, mode, model,
                                max_cards, global_top, donor_policy, rank_env): row["targetId"]
                for row in pending
            }
            for future in as_completed(futures):
                target, request_count, candidate_count = future.result()
                completed[target] = (request_count, candidate_count)
    combined = split_root / "all.tsv"
    total_requests = 0
    total_candidates = 0
    with combined.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle, delimiter="\t", lineterminator="\n")
        writer.writerow(["target_id", "go_id", "score"])
        for row in rows:
            target = str(row["targetId"])
            per_target = root / "prediction-runtime" / split / "runs" / target / "go_predictions.tsv"
            if not per_target.is_file():
                raise RuntimeError(f"missing completed Jev prediction: {per_target}")
            request_count, candidate_count = completed.get(target, (0, 0))
            total_requests += request_count
            total_candidates += candidate_count
            with per_target.open(encoding="utf-8", newline="") as source:
                reader = csv.DictReader(source, delimiter="\t")
                for item in reader:
                    writer.writerow([target, item["go_id"], item["score"]])
    return combined, len(rows), total_requests, total_candidates


def require_rows(path: Path, expected_ids: list[str]) -> list[dict[str, Any]]:
    rows = load_rows(path.resolve())
    observed = [str(row["proteinId"]) for row in rows]
    if observed != expected_ids:
        raise RuntimeError(f"{path} does not exactly match the bound evidence target order")
    return rows


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-manifest", type=Path, required=True)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--train-gold-root", type=Path, required=True)
    parser.add_argument("--train-proteins", type=Path, required=True)
    parser.add_argument("--validation-proteins", type=Path, required=True)
    parser.add_argument("--benchmark", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--private", type=Path, required=True)
    # Only the evaluator can replay responses bound to an input manifest.
    parser.add_argument("--mode", choices=("live", "replay"), default="live", help=argparse.SUPPRESS)
    parser.add_argument("--model", default="typesafe-ai/jev")
    parser.add_argument("--api-url")
    parser.add_argument("--max-cards-per-board", type=int, default=70)
    parser.add_argument("--global-top-per-batch", type=int, default=8)
    args = parser.parse_args()
    if not (2 <= args.max_cards_per_board <= 70 and 1 <= args.global_top_per_batch <= args.max_cards_per_board):
        parser.error("require 2..70 cards per board and 1..board-size promotions")
    if evaluator_env("EVALUATION_SPLIT", "training") != "training_and_validation":
        raise RuntimeError("GO-level Jev evaluator requires training_and_validation")
    if sha256_file(args.input_manifest) != args.manifest_sha256:
        raise RuntimeError("the frozen evidence manifest changed")
    manifest = verify_manifest(args.input_manifest.resolve())
    train_targets = manifest["splits"]["training"]["targets"]
    val_targets = manifest["splits"]["validation"]["targets"]
    if not train_targets or not val_targets:
        raise RuntimeError("FARMER requires both training and validation evidence")
    train_ids = [str(row["targetId"]) for row in train_targets]
    val_ids = [str(row["targetId"]) for row in val_targets]
    train_rows = require_rows(args.train_proteins, train_ids)
    for row in train_rows:
        path = (args.train_gold_root / row.get("gold", row.get("goldGoIds"))).resolve()
        if not path.is_relative_to(args.train_gold_root.resolve()):
            raise ValueError("training label path escaped the sealed gold directory")
        row["gold"] = str(path)
    val_rows = require_rows(args.validation_proteins, val_ids)
    workspace = Path(evaluator_env("WORKSPACE", os.getcwd())).resolve()
    output = evaluator_env("OUTPUT")
    if not output:
        raise RuntimeError("FARMER_OUTPUT is required")
    output_path = Path(output).resolve()
    candidate_commit = evaluator_env("COMMIT", "unknown")
    campaign_value = evaluator_env("CAMPAIGN")
    split_hash = evaluator_env("DATA_SPLIT_MANIFEST_HASH")
    if not campaign_value or not split_hash or len(split_hash) != 64:
        raise RuntimeError("GO-level Jev evaluator requires Host campaign and data-split bindings")
    root = output_path.parent / "jev-go-level-runtime"
    root.mkdir(parents=True, exist_ok=True)
    ontology_path = Path(str(manifest["ontology"]["path"])).resolve()
    verify_scoring_ontology(ontology_path, args.private / "temporal_gold/all/public/go-basic.obo")
    # The campaign policy fixes donor identity for either ranking ontology.
    policy = workspace / "configs/self_improvement/policy.json"
    donor_policy = json.loads(policy.read_bytes())["donorPolicy"]
    if donor_policy not in ("per_source", "canonical"):
        raise RuntimeError("unknown evaluator donor policy")
    rank_env = ranking_environment(args.mode, args.model, args.api_url)
    binding = hashlib.sha256(json.dumps([
        manifest["canonicalHash"], args.mode, args.model, args.max_cards_per_board,
        args.global_top_per_batch, donor_policy, rank_env.get("JEV_API_URL"), rank_env.get("JEV_REPLAY_DIR")
    ]).encode()).hexdigest()
    bind_runtime_root(root, candidate_commit, split_hash, binding)
    install_candidate_dependencies(workspace)
    train_prediction, train_count, train_requests, train_candidates = run_split(
        workspace, "training", train_targets, root, ontology_path, args.mode, args.model,
        args.max_cards_per_board, args.global_top_per_batch, donor_policy, rank_env,
    )
    train_score, train_report = score(train_prediction, train_rows, args.benchmark.resolve(), args.private.resolve(), root / "train-evaluation.json")
    campaign_root = Path(campaign_value).resolve()
    campaign_root.mkdir(parents=True, exist_ok=True)
    diagnostic_path = campaign_root / "training-diagnostics" / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', candidate_commit)}.json"
    diagnostic_ref = training_diagnostic(
        train_prediction, train_rows, args.benchmark.resolve(), args.private.resolve(),
        diagnostic_path, candidate_commit, split_hash, campaign_root,
    )
    val_prediction, val_count, val_requests, val_candidates = run_split(
        workspace, "validation", val_targets, root, ontology_path, args.mode, args.model,
        args.max_cards_per_board, args.global_top_per_batch, donor_policy, rank_env,
    )
    val_score, val_report = score(val_prediction, val_rows, args.benchmark.resolve(), args.private.resolve(), root / "validation-evaluation.json")
    if not all(math.isfinite(value) and 0 <= value <= 1 for value in (train_score, val_score)):
        raise RuntimeError("The FARMER temporal evaluator returned an invalid mean Fmax")
    feedback = {
        "policy": "jev_go_level_context_quality_campaign",
        "training_mean_fmax": train_score,
        "validation_mean_fmax": val_score,
        "validationStatus": "evaluated",
        "submittedTrainTargets": train_count,
        "submittedValidationTargets": val_count,
        "candidateCommit": candidate_commit,
        "inputManifestHash": str(manifest["canonicalHash"]),
        "requestAudit": {
            "trainBoardRequests": train_requests,
            "validationBoardRequests": val_requests,
            "trainBoardCandidates": train_candidates,
            "validationBoardCandidates": val_candidates,
            "workers": EVALUATOR_WORKERS,
        },
        "metricReports": {"training": train_report, "validation": val_report},
        "contextOptimizationSurface": "src/jev_go_level_context.ts",
        "qualityRule": "Maximise validation mean Fmax. Use training scores for diagnosis only.",
    }
    body = {
        "schemaVersion": "farmer.evaluator-result.v1",
        "metric": {"metricId": PRIMARY_METRIC_ID, "value": val_score},
        "decision": "continue",
        "trainingDiagnostic": diagnostic_ref,
        "feedback": {"metricOnly": feedback, "aggregateMetrics": {
            "training_mean_fmax": train_score,
            "validation_mean_fmax": val_score,
            "training_metrics": train_report["selectedMetrics"],
            "validation_metrics": val_report["selectedMetrics"],
        }},
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(body, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "training_mean_fmax": train_score, "validation_mean_fmax": val_score, "candidateCommit": candidate_commit}))


if __name__ == "__main__":
    main()
