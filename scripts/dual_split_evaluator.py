"""FARMER score reporting and evaluator-owned training diagnostics."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile

EVALUATOR_WORKERS = 2
PARALLEL_RUNTIME_SCHEMA = "pi-farmer-parallel-evaluator-runtime.v1"
TRAINING_DIAGNOSTIC_SCHEMA = "farmer.training-diagnostic.v1"


def load_rows(path: Path) -> list[dict]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    rows = raw if isinstance(raw, list) else raw.get("proteins") if isinstance(raw, dict) else None
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"invalid proteins file: {path}")
    out = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("proteinId"), str):
            raise ValueError(f"invalid protein row in {path}")
        out.append(row)
    return out


def bind_runtime_root(
    root: Path,
    candidate_commit: str,
    data_split_manifest_hash: str,
    prediction_binding: str | None = None,
) -> None:
    body = {
        "schemaVersion": PARALLEL_RUNTIME_SCHEMA,
        "candidateCommit": candidate_commit,
        "dataSplitManifestHash": data_split_manifest_hash,
        "workerCount": EVALUATOR_WORKERS,
        "checkpointPolicy": "per_target_prediction_and_hash_bound_runtime",
    }
    if prediction_binding is not None:
        body["predictionBinding"] = prediction_binding
    path = root / "runtime-binding.json"
    if path.is_file():
        stored = json.loads(path.read_text(encoding="utf-8"))
        body_stored = {key: value for key, value in stored.items() if key != "canonicalHash"}
        if stored.get("canonicalHash") != sha256_bytes(canonical_bytes(body_stored)):
            raise RuntimeError("evaluation runtime binding hash mismatch")
        if body_stored.get("candidateCommit") != candidate_commit or body_stored.get("dataSplitManifestHash") != data_split_manifest_hash:
            raise RuntimeError("evaluation runtime binding does not match candidate or data split")
        if prediction_binding is not None and body_stored.get("predictionBinding") != prediction_binding:
            raise RuntimeError("evaluation runtime binding does not match the frozen prediction inputs")
        return
    path.write_text(json.dumps({**body, "canonicalHash": sha256_bytes(canonical_bytes(body))}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def metric_report(payload: dict) -> dict:
    primary = payload["primary"]
    all_scored = primary["allScored"]
    metrics16 = all_scored["metrics16"]
    primary_metric = primary["metric"]
    if payload.get("schemaVersion") == "farmer-temporal-evaluation.v1":
        metrics16 = {k.replace("ontology_macro:", "ontology_mean:"): v for k, v in metrics16.items()}
        primary_metric = {**primary_metric, "metricId": "ontology_mean_fmax"}
    selected_keys = (
        "ontology_mean:Fmax", "ontology_mean:AUPR", "ontology_mean:IA-wFmax",
        "overall:nSmin", "molecular_function:Fmax", "biological_process:Fmax",
        "cellular_component:Fmax",
    )
    selected = {key: metrics16.get(key) for key in selected_keys}
    if any(value is None or not math.isfinite(float(value)) for value in selected.values()):
        raise RuntimeError("FARMER temporal evaluator returned an incomplete metric report")
    return {
        "primaryMetric": primary_metric,
        "selectedMetrics": selected,
        "metrics16": metrics16,
        "aggregationMode": all_scored.get("aggregationMode"),
        "counts": all_scored.get("counts"),
    }


def score(prediction: Path, rows: list[dict], benchmark: Path, private: Path, output: Path) -> tuple[float, dict]:
    with tempfile.NamedTemporaryFile(mode="w", dir=prediction.parent, encoding="utf-8") as ids:
        ids.writelines(row["proteinId"] + "\n" for row in rows)
        ids.flush()
        command = [sys.executable, str(benchmark / "evaluator" / "evaluate_candidate.py"),
                   "--private", str(private), "--predictions", str(prediction.parent),
                   "--output", str(output), "--target-ids", ids.name]
        result = subprocess.run(command, cwd=benchmark, text=True, capture_output=True, timeout=3600)
    if result.returncode:
        raise RuntimeError("FARMER temporal evaluator failed: " + result.stderr[-4000:])
    payload = json.loads(output.read_text(encoding="utf-8"))
    value = float(payload["primary"]["metric"]["value"])
    return value, metric_report(payload)


def _javascript_json_value(value: object) -> object:
    """Match JSON.stringify for integral scores when hashing training diagnostics."""
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    if isinstance(value, list):
        return [_javascript_json_value(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _javascript_json_value(item) for key, item in value.items()}
    return value


def canonical_bytes(value: object) -> bytes:
    return json.dumps(
        _javascript_json_value(value),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def file_inventory_hash(rows: list[dict]) -> str:
    """Bind the diagnostic to the exact operator-provided training Gold files."""
    digest = hashlib.sha256()
    for row in rows:
        path = Path(row["gold"]).resolve()
        if not path.is_file():
            raise RuntimeError(f"training Gold file is missing: {path}")
        digest.update(row["proteinId"].encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def training_diagnostic(
    prediction: Path,
    rows: list[dict],
    benchmark: Path,
    private: Path,
    output: Path,
    candidate_commit: str,
    data_split_manifest_hash: str,
    campaign_dir: Path,
) -> dict:
    """Create a training-only case view for the Diagnose/Plan read tool.

    The artifact intentionally contains term-level prediction/Gold comparisons,
    because it stays in the evaluator-owned runtime and is exposed only through
    the Host's bound training-diagnostic tool. It is never added to validation
    feedback or to the candidate worktree. Case labels are stable ordinal aliases
    rather than benchmark target identifiers.
    """
    if not data_split_manifest_hash or len(data_split_manifest_hash) != 64:
        raise RuntimeError("training diagnostic requires a bound data-split manifest hash")
    if not rows:
        raise RuntimeError("training diagnostic requires nonempty training data")
    if not campaign_dir.is_dir():
        raise RuntimeError(f"training diagnostic campaign root is missing: {campaign_dir}")

    evaluator_dir = benchmark / "evaluator"
    sys.path.insert(0, str(evaluator_dir))
    try:
        import evaluate_candidate as scorer  # type: ignore
        import temporal_metrics as metrics  # type: ignore

        selected_ids = {row["proteinId"] for row in rows}
        ontology, ia, gold_cases, _ = scorer.gold_context(private, selected_ids)
        private_cases = {
            item["proteinId"]: {key: value for key, value in item.items() if key != "group"}
            for item in gold_cases
        }
        # The diagnostic must describe the operator-bound training Gold files,
        # not merely the evaluator's private copy. Verify the parallel views at the
        # case-object level before deriving any rows.
        for row in rows:
            gold_path = Path(row["gold"]).resolve()
            try:
                local_document = json.loads(gold_path.read_text(encoding="utf-8"))
                local_case = local_document["case"]
            except (OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
                raise RuntimeError(f"invalid bound training Gold file: {gold_path}") from exc
            if local_case != private_cases.get(row["proteinId"]):
                raise RuntimeError(
                    "bound training Gold differs from evaluator-private temporal Gold "
                    f"for {row['proteinId']}"
                )
        closed, prediction_hashes = scorer.combined_predictions(private, prediction.parent, ontology, selected_ids)
        gold_document = {"cases": [{key: value for key, value in item.items() if key != "group"} for item in gold_cases]}
        by_target_aspect: dict[tuple[str, str], dict] = {}
        thresholds: dict[str, float] = {}
        for aspect, short in scorer.SHORT.items():
            selected = metrics.load_cases(gold_document, closed, ontology, short, selected_ids=selected_ids)
            if not selected:
                continue
            report = metrics.scope_report(selected, ia)
            if report is None or report["Fmax"]["threshold"] is None:
                raise RuntimeError(f"training diagnostic could not derive an Fmax threshold for {aspect}")
            threshold = float(report["Fmax"]["threshold"])
            thresholds[aspect] = threshold
            for item in selected:
                by_target_aspect[(item["proteinId"], aspect)] = item

        diagnostic_rows: list[dict] = []
        status_counts: dict[str, dict[str, int]] = {aspect: {"correct": 0, "partial": 0, "miss": 0} for aspect in scorer.ASPECTS}
        for ordinal, row in enumerate(rows, 1):
            target = row["proteinId"]
            sample_id = f"train_{ordinal:03d}"
            for aspect in scorer.ASPECTS:
                item = by_target_aspect.get((target, aspect))
                if item is None:
                    continue
                threshold = thresholds[aspect]
                gold_terms = set(item["gold"])
                all_predictions = sorted(
                    ((go_id, float(score)) for go_id, score in item["predictions"].items()),
                    key=lambda pair: (-pair[1], pair[0]),
                )
                selected_predictions = {go_id for go_id, score in all_predictions if score > 0 and score >= threshold}
                true_positive = selected_predictions.intersection(gold_terms)
                false_positive = selected_predictions - gold_terms
                false_negative = gold_terms - selected_predictions
                if not false_positive and not false_negative:
                    status = "correct"
                elif true_positive:
                    status = "partial"
                else:
                    status = "miss"
                status_counts[aspect][status] += 1
                diagnostic_rows.append({
                    "sampleId": sample_id,
                    "aspect": aspect,
                    "status": status,
                    "threshold": threshold,
                    "goldTerms": sorted(gold_terms),
                    "predictions": [
                        {"goId": go_id, "score": score, "selected": go_id in selected_predictions}
                        for go_id, score in all_predictions[:128]
                    ],
                    "truePositiveTerms": sorted(true_positive),
                    "falsePositiveTerms": sorted(false_positive),
                    "falseNegativeTerms": sorted(false_negative),
                    "counts": {
                        "gold": len(gold_terms),
                        "predicted": len(selected_predictions),
                        "truePositive": len(true_positive),
                        "falsePositive": len(false_positive),
                        "falseNegative": len(false_negative),
                    },
                })
    finally:
        try:
            sys.path.remove(str(evaluator_dir))
        except ValueError:
            pass

    if len({row["sampleId"] for row in diagnostic_rows}) != len(rows):
        raise RuntimeError("training diagnostic does not cover all training samples")
    body = {
        "schemaVersion": TRAINING_DIAGNOSTIC_SCHEMA,
        "split": "training",
        "candidateCommit": candidate_commit,
        "dataSplitManifestHash": data_split_manifest_hash,
        "trainingGoldInventoryHash": file_inventory_hash(rows),
        "targetCount": len(rows),
        "predictionSha256": prediction_hashes,
        "statusCounts": status_counts,
        "rows": diagnostic_rows,
    }
    document = {**body, "canonicalHash": sha256_bytes(canonical_bytes(body))}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        relative_path = output.resolve().relative_to(campaign_dir.resolve()).as_posix()
    except ValueError as exc:
        raise RuntimeError("training diagnostic escaped the campaign directory") from exc
    return {
        "schemaVersion": TRAINING_DIAGNOSTIC_SCHEMA,
        "relativePath": relative_path,
        "canonicalHash": document["canonicalHash"],
        "candidateCommit": candidate_commit,
        "dataSplitManifestHash": data_split_manifest_hash,
        "targetCount": len(rows),
        "rowCount": len(diagnostic_rows),
    }
