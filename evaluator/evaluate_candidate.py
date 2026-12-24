#!/usr/bin/env python3
"""Score a FARMER workflow on a temporal benchmark or a selected split.

Report the primary score and separate sequence and label similarity diagnostics.
The similarity strata do not affect the primary objective.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import tempfile
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import temporal_metrics as base
from temporal_contract import ASPECT_NAMES, Ontology, canonical_bytes

SUITE_ID = "farmer-temporal-v1"
GROUPS = ("all",)
ASPECTS = ("molecular_function", "biological_process", "cellular_component")
SHORT = {"molecular_function": "F", "biological_process": "P", "cellular_component": "C"}
ONTOLOGY_SCOPES = ASPECTS
METRICS_16 = (
    ("ontology_mean", "Fmax"), ("ontology_mean", "AUPR"), ("ontology_mean", "IA-wFmax"),
    ("overall", "nSmin"),
    ("molecular_function", "Fmax"), ("molecular_function", "AUPR"),
    ("molecular_function", "IA-wFmax"), ("molecular_function", "Smin"),
    ("biological_process", "Fmax"), ("biological_process", "AUPR"),
    ("biological_process", "IA-wFmax"), ("biological_process", "Smin"),
    ("cellular_component", "Fmax"), ("cellular_component", "AUPR"),
    ("cellular_component", "IA-wFmax"), ("cellular_component", "Smin"),
)
SEQ_BINS = ("S0", "S1", "S2", "S3")
LABEL_BINS = ("L0", "L1", "L2")


class CanonicalEvaluationError(RuntimeError):
    pass


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def validate_hash(document: dict[str, Any], label: str) -> str:
    claimed = document.get("canonicalHash")
    body = {key: value for key, value in document.items() if key != "canonicalHash"}
    observed = hashlib.sha256(canonical_bytes(body)).hexdigest()
    if claimed != observed:
        raise CanonicalEvaluationError(f"{label} canonical hash mismatch")
    return observed


def optional_float(value: Any) -> float | None:
    return None if value is None else float(value)


def compact_scope(report: dict[str, Any] | None) -> dict[str, Any] | None:
    """Retain the selected operating points on one membership/aspect curve."""
    if report is None:
        return None
    return {
        "proteinCount": int(report["proteinCount"]),
        "thresholdPolicy": str(report["thresholdPolicy"]),
        "Fmax": float(report["Fmax"]["f"]),
        "FmaxThreshold": float(report["Fmax"]["threshold"]),
        "FmaxPrecision": float(report["Fmax"]["precision"]),
        "FmaxRecall": float(report["Fmax"]["recall"]),
        "FmaxCoverage": float(report["Fmax"]["coverage"]),
        "AUPR": float(report["AUPR"]),
        "IA-wFmax": float(report["IA-wFmax"]["f"]),
        "IA-wFmaxThreshold": float(report["IA-wFmax"]["threshold"]),
        "IA-wFmaxPrecision": float(report["IA-wFmax"]["precision"]),
        "IA-wFmaxRecall": float(report["IA-wFmax"]["recall"]),
        "IA-wFmaxCoverage": float(report["IA-wFmax"]["coverage"]),
        "Smin": float(report["Smin"]["smin"]),
        "SminThreshold": optional_float(report["Smin"]["threshold"]),
        "SminRemainingUncertainty": float(report["Smin"]["remainingUncertainty"]),
        "SminMisinformation": float(report["Smin"]["misinformation"]),
        "nSmin": float(report["nSmin"]["nsmin"]),
        "nSminThreshold": optional_float(report["nSmin"]["threshold"]),
        "nSminRemainingUncertainty": float(report["nSmin"]["remainingUncertainty"]),
        "nSminMisinformation": float(report["nSmin"]["misinformation"]),
    }


def strict_ontology_mean(scopes: dict[str, dict[str, Any] | None], metric: str) -> float | None:
    values = [scopes.get(scope) for scope in ONTOLOGY_SCOPES]
    if any(value is None for value in values):
        return None
    return sum(float(value[metric]) for value in values if value is not None) / 3


def available_ontology_mean(scopes: dict[str, dict[str, Any] | None], metric: str) -> float | None:
    values = [float(scopes[scope][metric]) for scope in ONTOLOGY_SCOPES if scopes.get(scope) is not None]
    return sum(values) / len(values) if values else None


def score_primary_group(
    private: Path, predictions_path: Path, group: str, selected_ids: set[str] | None,
    private_manifest: dict[str, Any],
) -> dict[str, Any]:
    benchmark = private / "temporal_gold" / group
    public = benchmark / "public"
    manifest = json.loads((public / "manifest.json").read_text(encoding="utf-8"))
    gold = json.loads((benchmark / "evaluator_private/gold.json").read_text(encoding="utf-8"))
    validate_hash(manifest, f"{group} public manifest")
    validate_hash(gold, f"{group} Temporal Gold")
    if gold.get("publicManifestHash") != manifest.get("canonicalHash"):
        raise CanonicalEvaluationError(f"{group} public/private binding mismatch")
    ontology = Ontology(public / "go-basic.obo")
    ia = base.load_ia(public / "IA.tsv", ontology)
    target_ids = base.target_ids(public / "targets.fasta")
    for source in (private_manifest, manifest, gold):
        if source.get("suiteId") != private_manifest["suiteId"]:
            raise CanonicalEvaluationError(f"{group} benchmark identity mismatch")
        if not target_ids or source.get("targetCount") != len(target_ids):
            raise CanonicalEvaluationError(f"{group} target count does not match the frozen benchmark")
    if selected_ids is not None:
        if not selected_ids.issubset(target_ids):
            raise CanonicalEvaluationError(f"{group} selection contains unknown targets")
        target_ids = selected_ids
    raw = base.load_predictions(predictions_path, target_ids, ontology)
    closed = base.close_predictions(raw, ontology)
    scopes: dict[str, dict[str, Any] | None] = {}
    counts: dict[str, dict[str, int]] = {}
    if selected_ids is not None:
        gold = {"cases": [item for item in gold["cases"] if item["proteinId"] in selected_ids]}
    for name, short in [("overall", None), *[(name, short) for short, name in ASPECT_NAMES.items()]]:
        cases = base.load_cases(gold, closed, ontology, short, None)
        scopes[name] = compact_scope(base.scope_report(cases, ia))
        counts[name] = {"proteinCount": len(cases), "positiveProteinCount": len(cases)}
    columns: dict[str, float | None] = {}
    for scope, metric in METRICS_16:
        columns[f"{scope}:{metric}"] = (
            strict_ontology_mean(scopes, metric) if scope == "ontology_mean"
            else (None if scopes[scope] is None else float(scopes[scope][metric]))
        )
    return {
        "aggregationMode": "group_evaluation",
        "memberExecutionUnits": [group],
        "thresholdScope": "execution_unit_x_aspect",
        "predictionSha256": sha256_file(predictions_path),
        "submittedTargetCount": len(raw),
        "counts": counts,
        "scopes": scopes,
        "metrics16": columns,
    }


def gold_context(private: Path, selected_ids: set[str] | None = None) -> tuple[Ontology, dict[str, float], list[dict[str, Any]], dict[str, str]]:
    first_public = private / "temporal_gold/all/public"
    ontology = Ontology(first_public / "go-basic.obo")
    ia = base.load_ia(first_public / "IA.tsv", ontology)
    cases: list[dict[str, Any]] = []
    target_group: dict[str, str] = {}
    for group in GROUPS:
        document = json.loads((private / "temporal_gold" / group / "evaluator_private/gold.json").read_text(encoding="utf-8"))
        validate_hash(document, f"{group} Temporal Gold")
        for item in document["cases"]:
            if selected_ids is not None and item["proteinId"] not in selected_ids:
                continue
            copied = dict(item)
            copied["group"] = group
            cases.append(copied)
            target_group[item["proteinId"]] = group
    expected = base.target_ids(first_public / "targets.fasta") if selected_ids is None else selected_ids
    if len(cases) != len(expected) or set(target_group) != expected:
        raise CanonicalEvaluationError("Temporal Gold target subset is incomplete")
    return ontology, ia, cases, target_group


def combined_predictions(private: Path, predictions: Path, ontology: Ontology, selected_ids: set[str] | None = None) -> tuple[dict[str, Any], dict[str, str]]:
    combined: dict[str, Any] = {}
    hashes = {}
    for group in GROUPS:
        path = predictions / f"{group}.tsv"
        targets = base.target_ids(private / "temporal_gold" / group / "public/targets.fasta")
        if selected_ids is not None:
            targets = [target_id for target_id in targets if target_id in selected_ids]
        raw = base.load_predictions(path, targets, ontology)
        if set(combined).intersection(raw):
            raise CanonicalEvaluationError("duplicate target across prediction groups")
        combined.update(base.close_predictions(raw, ontology))
        hashes[group] = sha256_file(path)
    return combined, hashes


def item_terms(item: dict[str, Any]) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    gold = {aspect: set() for aspect in ASPECTS}
    known = {aspect: set() for aspect in ASPECTS}
    for term in item.get("terms", []):
        gold[term["aspect"]].add(term["goId"])
    for term in item.get("knownTerms", []):
        known[term["aspect"]].add(term["goId"])
    for aspect in ASPECTS:
        gold[aspect].difference_update(known[aspect])
    return gold, known


def sliced_cases(
    gold_cases: list[dict[str, Any]], predictions: dict[str, Any],
    positive_mapping: dict[tuple[str, str], set[str]], aspect_filter: str | None,
) -> list[dict[str, Any]]:
    cases = []
    for item in gold_cases:
        target = item["proteinId"]
        all_gold, known = item_terms(item)
        positive: set[str] = set()
        neutral: set[str] = set()
        selected_aspects = []
        for aspect in item["scoredAspects"]:
            if aspect_filter is not None and SHORT[aspect] != aspect_filter:
                continue
            selected = set(positive_mapping.get((target, aspect), set())).intersection(all_gold[aspect])
            if not selected:
                continue
            selected_aspects.append(aspect)
            positive.update(selected)
            neutral.update((all_gold[aspect] | known[aspect]) - selected)
        if not positive:
            continue
        neutral.difference_update(positive)
        predicted: dict[str, float] = {}
        for aspect in selected_aspects:
            for go_id, score in predictions.get(target, {}).get(SHORT[aspect], {}).items():
                if go_id not in neutral:
                    predicted[go_id] = max(predicted.get(go_id, 0.0), score)
        cases.append({"proteinId": target, "group": item["group"], "gold": positive, "predictions": predicted})
    return cases


def load_masks(private: Path, gold_cases: list[dict[str, Any]]) -> dict[str, dict[str, dict[tuple[str, str], set[str]]]]:
    all_gold: dict[tuple[str, str], set[str]] = {}
    for item in gold_cases:
        gold, _ = item_terms(item)
        for aspect in item["scoredAspects"]:
            all_gold[(item["proteinId"], aspect)] = gold[aspect]
    seq_target_bin = {}
    with (private / "strata/i_seq_v1.tsv").open(encoding="utf-8") as handle:
        for row in csv.DictReader(handle, delimiter="\t"):
            seq_target_bin[row["target_id"]] = row["main_bin"]
    if set(seq_target_bin) != {item["proteinId"] for item in gold_cases}:
        raise CanonicalEvaluationError("I_seq mask must cover the benchmark targets")
    views: dict[str, dict[str, dict[tuple[str, str], set[str]]]] = {"i_seq_v1": {}, "i_label_v1": {}}
    for bin_id in SEQ_BINS:
        views["i_seq_v1"][bin_id] = {key: set(terms) for key, terms in all_gold.items() if seq_target_bin[key[0]] == bin_id}
    label_maps = {bin_id: defaultdict(set) for bin_id in LABEL_BINS}
    observed_pairs = set()
    with (private / "strata/i_label_v1.tsv").open(encoding="utf-8") as handle:
        for row in csv.DictReader(handle, delimiter="\t"):
            bin_id = row["main_bin"]
            if bin_id not in label_maps:
                raise CanonicalEvaluationError(f"unexpected I_label bin {bin_id}")
            key3 = (row["target_id"], row["aspect"], row["gold_go_id"])
            if key3 in observed_pairs:
                raise CanonicalEvaluationError("duplicate I_label pair")
            observed_pairs.add(key3)
            label_maps[bin_id][(row["target_id"], row["aspect"])].add(row["gold_go_id"])
    expected_pairs = {(target, aspect, term) for (target, aspect), terms in all_gold.items() for term in terms}
    if observed_pairs != expected_pairs:
        raise CanonicalEvaluationError("I_label masks do not reconstruct Temporal Gold")
    views["i_label_v1"] = {key: dict(value) for key, value in label_maps.items()}
    return views


def score_bin(
    bin_id: str, mapping: dict[tuple[str, str], set[str]], predictions: dict[str, Any],
    ontology: Ontology, ia: dict[str, float], gold_cases: list[dict[str, Any]],
) -> dict[str, Any]:
    per_aspect = {}
    unique = set()
    pair_count = 0
    for aspect in ASPECTS:
        selected = {target: terms for (target, observed), terms in mapping.items() if observed == aspect and terms}
        unique.update(selected)
        pair_count += sum(len(terms) for terms in selected.values())
        per_aspect[aspect] = {
            "positiveCaseCount": len(selected), "positiveTermCount": sum(len(terms) for terms in selected.values()),
        }
    scopes: dict[str, dict[str, Any] | None] = {}
    scopes["overall"] = compact_scope(base.scope_report(sliced_cases(gold_cases, predictions, mapping, None), ia))
    for aspect in ASPECTS:
        cases = sliced_cases(gold_cases, predictions, mapping, SHORT[aspect])
        scopes[aspect] = compact_scope(base.scope_report(cases, ia)) if cases else None
    means = {
        "strictOntologyMean": {}, "availableOntologyMean": {},
        "allAspectsPresent": all(scopes[aspect] is not None for aspect in ASPECTS),
    }
    for metric in ("Fmax", "AUPR", "IA-wFmax"):
        means["strictOntologyMean"][metric] = strict_ontology_mean(scopes, metric)
        means["availableOntologyMean"][metric] = available_ontology_mean(scopes, metric)
    return {
        "binId": bin_id,
        "counts": {
            "uniqueProteinCount": len(unique), "positiveProteinAspectCount": sum(value["positiveCaseCount"] for value in per_aspect.values()),
            "positiveGoldPairCount": pair_count, "perAspect": per_aspect,
        },
        "lowPower": any(per_aspect[aspect]["positiveCaseCount"] < 15 for aspect in ASPECTS),
        "scopes": scopes, "mean": means,
    }


def score_diagnostics(private: Path, predictions: Path) -> dict[str, Any]:
    ontology, ia, gold_cases, _ = gold_context(private)
    closed, hashes = combined_predictions(private, predictions, ontology)
    masks = load_masks(private, gold_cases)
    views = {}
    for view_id, bins in masks.items():
        views[view_id] = {
            "role": "post_hoc_diagnostic_not_primary_objective",
            "predictionSha256ByGroup": hashes,
            "bins": {bin_id: score_bin(bin_id, mapping, closed, ontology, ia, gold_cases) for bin_id, mapping in bins.items()},
        }
    return views


def score_all_scored(private: Path, predictions: Path, selected_ids: set[str] | None = None) -> dict[str, Any]:
    ontology, ia, gold_cases, _ = gold_context(private, selected_ids)
    closed, hashes = combined_predictions(private, predictions, ontology, selected_ids)
    gold = {"cases": [{key: value for key, value in item.items() if key != "group"} for item in gold_cases]}
    scopes: dict[str, dict[str, Any] | None] = {}
    counts = {}
    for name, short in [("overall", None), *[(name, short) for short, name in ASPECT_NAMES.items()]]:
        selected = base.load_cases(gold, closed, ontology, short, None)
        scopes[name] = compact_scope(base.scope_report(selected, ia))
        counts[name] = {"proteinCount": len(selected), "positiveProteinCount": len(selected)}
    columns = {}
    for scope, metric in METRICS_16:
        columns[f"{scope}:{metric}"] = strict_ontology_mean(scopes, metric) if scope == "ontology_mean" else (None if scopes[scope] is None else float(scopes[scope][metric]))
    return {
        "aggregationMode": "pooled_reoptimized",
        "membershipId": "scored_targets",
        "memberExecutionUnits": list(GROUPS),
        "thresholdScope": "pooled_membership_x_aspect",
        "predictionSha256ByGroup": hashes,
        "submittedTargetCount": len(closed),
        "counts": counts,
        "scopes": scopes,
        "metrics16": columns,
    }


@contextmanager
def prediction_subset(predictions: Path, selected_ids: set[str] | None):
    if selected_ids is None:
        yield predictions
        return
    with tempfile.TemporaryDirectory(prefix="farmer-subset-") as directory:
        scoring_predictions = Path(directory)
        for group in GROUPS:
            source = predictions / f"{group}.tsv"
            destination = scoring_predictions / f"{group}.tsv"
            with source.open(encoding="utf-8", newline="") as handle, destination.open("w", encoding="utf-8", newline="") as out:
                reader = csv.DictReader(handle, delimiter="\t")
                writer = csv.DictWriter(out, fieldnames=["target_id", "go_id", "score"], delimiter="\t", lineterminator="\n")
                writer.writeheader()
                for row in reader:
                    if row["target_id"] in selected_ids:
                        writer.writerow(row)
        yield scoring_predictions


def evaluate(args: argparse.Namespace) -> dict[str, Any]:
    private = Path(args.private).resolve()
    predictions = Path(args.predictions).resolve()
    output = Path(args.output).resolve()
    private_manifest = json.loads((private / "private.manifest.json").read_text(encoding="utf-8"))
    private_hash = validate_hash(private_manifest, "private materialization manifest")
    selected_ids = None
    if getattr(args, "target_ids", None):
        selected_ids = {line.strip() for line in Path(args.target_ids).read_text(encoding="utf-8").splitlines() if line.strip()}
        if not selected_ids:
            raise CanonicalEvaluationError("target ID subset is empty")
    if private_manifest.get("suiteId") != SUITE_ID:
        # Only the frozen reference benchmark can omit the current suite ID.
        references = Path(__file__).resolve().parents[1] / "resources/locks/references.json"
        if private_hash != json.loads(references.read_bytes())["temporalManifestSha256"]:
            raise CanonicalEvaluationError("private suite mismatch")
    with prediction_subset(predictions, selected_ids) as scoring_predictions:
        groups = {}
        for group in GROUPS:
            path = scoring_predictions / f"{group}.tsv"
            if not path.is_file():
                raise CanonicalEvaluationError(f"missing prediction file: {group}.tsv")
            groups[group] = score_primary_group(private, path, group, selected_ids, private_manifest)
        all_scored = score_all_scored(private, scoring_predictions, selected_ids)
        value = all_scored["metrics16"]["ontology_mean:Fmax"]
        if value is None:
            raise CanonicalEvaluationError("all-scored Temporal Gold requires all ontology scopes")
        diagnostics = None if getattr(args, "primary_only", False) else score_diagnostics(private, scoring_predictions)
    primary = {
        "goldId": "temporal_gold",
        "targetIdSubset": None if selected_ids is None else sorted(selected_ids),
        "primaryObjectiveEligible": True,
        "metric": {"metricId": "ontology_mean_fmax", "value": float(value)},
        "allScored": all_scored,
        "executionUnits": groups,
        "combined": {
            "scored_targets": {
                "memberExecutionUnits": list(GROUPS),
                "groupEqualMean": {
                    "status": "not_applicable",
                    "reason": "single_execution_unit",
                },
                "pooledReoptimized": all_scored,
            }
        },
    }
    body = {
        "schemaVersion": "farmer-temporal-evaluation.v2",
        "suiteId": SUITE_ID, "ontologyRole": "formal_t0_primary",
        "privateMaterializationHash": private_hash,
        "primary": primary, "diagnostics": diagnostics,
    }
    document = {**body, "canonicalHash": hashlib.sha256(canonical_bytes(body)).hexdigest()}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return document


def parser() -> argparse.ArgumentParser:
    value = argparse.ArgumentParser(description=__doc__)
    value.add_argument("--private", required=True)
    value.add_argument("--predictions", required=True)
    value.add_argument("--output", required=True)
    value.add_argument("--primary-only", action="store_true", help="omit post-hoc identity diagnostics")
    value.add_argument("--target-ids", help="IDs for one training, validation or test split (default: all targets in the benchmark)")
    return value


if __name__ == "__main__":
    result = evaluate(parser().parse_args())
    print(json.dumps({"ok": True, "metric": result["primary"]["metric"], "diagnosticViews": [] if result["diagnostics"] is None else sorted(result["diagnostics"])}, indent=2))
