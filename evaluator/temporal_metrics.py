"""Compute temporal GO metrics for a frozen benchmark."""

from __future__ import annotations

import math
from collections import defaultdict
from pathlib import Path
from typing import Any

from temporal_contract import ASPECT_NAMES, GO_ID, ROOTS, Ontology


class EvaluationError(RuntimeError):
    pass


def target_ids(path: Path) -> set[str]:
    output: set[str] = set()
    for raw in path.read_text(encoding="utf-8").splitlines():
        if raw.startswith(">"):
            identifier = raw[1:].split()[0]
            if identifier in output:
                raise EvaluationError(f"duplicate public target: {identifier}")
            output.add(identifier)
    return output


def load_ia(path: Path, ontology: Ontology) -> dict[str, float]:
    output: dict[str, float] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        row = raw.strip().split("\t")
        if len(row) < 2 or not GO_ID.fullmatch(row[0]):
            continue
        go_id = ontology.canonical(row[0])
        if go_id is not None:
            value = float(row[1])
            if not math.isfinite(value) or value < 0:
                raise EvaluationError(f"invalid information accretion for {go_id}")
            output[go_id] = value
    for go_id in ontology.namespace:
        output.setdefault(go_id, 0.0)
    return output


def load_predictions(
    path: Path,
    public_targets: set[str],
    ontology: Ontology,
) -> dict[str, dict[str, float]]:
    output: dict[str, dict[str, float]] = defaultdict(dict)
    with path.open("rt", encoding="utf-8") as handle:
        header = next(handle, "").rstrip("\n").split("\t")
        if header != ["target_id", "go_id", "score"]:
            raise EvaluationError(
                "prediction header must be exactly: target_id<TAB>go_id<TAB>score"
            )
        for line_number, raw in enumerate(handle, start=2):
            row = raw.rstrip("\n").split("\t")
            if len(row) != 3:
                raise EvaluationError(f"prediction row {line_number} must have three columns")
            protein_id, raw_go, raw_score = row
            if protein_id not in public_targets:
                raise EvaluationError(f"prediction row {line_number} has unknown target: {protein_id}")
            go_id = ontology.canonical(raw_go)
            if go_id is None:
                raise EvaluationError(f"prediction row {line_number} has unknown/obsolete GO ID: {raw_go}")
            score = float(raw_score)
            if not math.isfinite(score) or score < 0 or score > 1:
                raise EvaluationError(f"prediction row {line_number} score is outside [0,1]")
            output[protein_id][go_id] = max(score, output[protein_id].get(go_id, 0.0))
    return output


def close_predictions(
    raw: dict[str, dict[str, float]], ontology: Ontology
) -> dict[str, dict[str, dict[str, float]]]:
    output: dict[str, dict[str, dict[str, float]]] = {}
    for protein_id, terms in raw.items():
        by_aspect = {aspect: {} for aspect in ROOTS}
        for go_id, score in terms.items():
            aspect = ontology.namespace[go_id]
            for ancestor in ontology.ancestors(go_id):
                if ancestor == ROOTS[aspect]:
                    continue
                current = by_aspect[aspect].get(ancestor, 0.0)
                by_aspect[aspect][ancestor] = max(current, score)
        output[protein_id] = by_aspect
    return output


def load_cases(
    gold: dict[str, Any],
    predictions: dict[str, dict[str, dict[str, float]]],
    ontology: Ontology,
    aspect_filter: str | None,
    selected_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for item in gold.get("cases", []):
        protein_id = item["proteinId"]
        if selected_ids is not None and protein_id not in selected_ids:
            continue
        scored = set(item["scoredAspects"])
        subset_by_aspect = item["subsetByAspect"]
        aspects = {
            short
            for short, long_name in ASPECT_NAMES.items()
            if long_name in scored
            and (aspect_filter is None or short == aspect_filter)
        }
        if not aspects:
            continue
        gold_terms: set[str] = set()
        known_terms: set[str] = set()
        predicted_terms: dict[str, float] = {}
        for term in item["terms"]:
            go_id = ontology.canonical(term["goId"])
            if go_id is None:
                raise EvaluationError(f"private gold contains unknown GO ID: {term['goId']}")
            aspect = ontology.namespace[go_id]
            if aspect in aspects:
                gold_terms.update(
                    ancestor
                    for ancestor in ontology.ancestors(go_id)
                    if ancestor != ROOTS[aspect]
                )
        for term in item.get("knownTerms", []):
            go_id = ontology.canonical(term["goId"])
            if go_id is None:
                raise EvaluationError(f"private known annotations contain unknown GO ID: {term['goId']}")
            aspect = ontology.namespace[go_id]
            if aspect in aspects and subset_by_aspect.get(ASPECT_NAMES[aspect]) == "PK":
                known_terms.add(go_id)
        # PK gain labels are a set difference between two propagated graphs.
        # Closing a gained child can re-introduce an already-known ancestor;
        # cafaeval's -known mask removes it from both gold and predictions.
        gold_terms.difference_update(known_terms)
        for aspect in aspects:
            for go_id, score in predictions.get(protein_id, {}).get(aspect, {}).items():
                if go_id in known_terms:
                    continue
                predicted_terms[go_id] = max(predicted_terms.get(go_id, 0.0), score)
        if not gold_terms:
            raise EvaluationError(f"empty gold after closure for {protein_id}")
        cases.append({"proteinId": protein_id, "gold": gold_terms, "predictions": predicted_terms})
    return cases


def ratio(numerator: float, denominator: float) -> float:
    return numerator / denominator if denominator else 0.0


def threshold_metrics(
    cases: list[dict[str, Any]], threshold: float | None, ia: dict[str, float]
) -> dict[str, Any]:
    precision_sum = recall_sum = 0.0
    weighted_true_sum = weighted_prediction_sum = weighted_gold_sum = 0.0
    covered = gold_positive = 0
    ru_sum = mi_sum = 0.0
    normalized_ru_sum = normalized_mi_sum = 0.0
    gold_terms = predicted_terms = true_positives = false_positives = false_negatives = 0
    for item in cases:
        predicted = {
            go_id
            for go_id, score in item["predictions"].items()
            if threshold is not None and score > 0 and score >= threshold
        }
        gold = item["gold"]
        true = predicted.intersection(gold)
        if predicted:
            covered += 1
            precision_sum += len(true) / len(predicted)
        if gold:
            gold_positive += 1
            recall_sum += len(true) / len(gold)
        weighted_true_sum += sum(ia[term] for term in true)
        weighted_prediction_sum += sum(ia[term] for term in predicted)
        weighted_gold_sum += sum(ia[term] for term in gold)
        missing = gold - predicted
        wrong = predicted - gold
        remaining_uncertainty = sum(ia[term] for term in missing)
        misinformation = sum(ia[term] for term in wrong)
        union_information = sum(ia[term] for term in gold.union(predicted))
        ru_sum += remaining_uncertainty
        mi_sum += misinformation
        if union_information > 0:
            normalized_ru_sum += remaining_uncertainty / union_information
            normalized_mi_sum += misinformation / union_information
        gold_terms += len(gold)
        predicted_terms += len(predicted)
        true_positives += len(true)
        false_positives += len(wrong)
        false_negatives += len(missing)
    precision = ratio(precision_sum, covered)
    recall = ratio(recall_sum, gold_positive)
    weighted_precision = ratio(weighted_true_sum, weighted_prediction_sum)
    weighted_recall = ratio(weighted_true_sum, weighted_gold_sum)
    remaining_uncertainty = ratio(ru_sum, len(cases))
    misinformation = ratio(mi_sum, len(cases))
    normalized_remaining_uncertainty = ratio(normalized_ru_sum, len(cases))
    normalized_misinformation = ratio(normalized_mi_sum, len(cases))
    return {
        "threshold": threshold,
        "precision": precision,
        "recall": recall,
        "f": ratio(2 * precision * recall, precision + recall),
        "iaWeightedPrecision": weighted_precision,
        "iaWeightedRecall": weighted_recall,
        "iaWeightedF": ratio(
            2 * weighted_precision * weighted_recall,
            weighted_precision + weighted_recall,
        ),
        "coverage": ratio(covered, len(cases)),
        "remainingUncertainty": remaining_uncertainty,
        "misinformation": misinformation,
        "semanticDistance": math.hypot(remaining_uncertainty, misinformation),
        "normalizedRemainingUncertainty": normalized_remaining_uncertainty,
        "normalizedMisinformation": normalized_misinformation,
        "normalizedSemanticDistance": math.hypot(
            normalized_remaining_uncertainty,
            normalized_misinformation,
        ),
        "counts": {
            "proteinCount": len(cases),
            "coveredProteinCount": covered,
            "goldPositiveProteinCount": gold_positive,
            "goldTermCount": gold_terms,
            "predictedTermCount": predicted_terms,
            "truePositiveCount": true_positives,
            "falsePositiveCount": false_positives,
            "falseNegativeCount": false_negatives,
        },
    }


def scope_report(cases: list[dict[str, Any]], ia: dict[str, float]) -> dict[str, Any] | None:
    if not cases:
        return None
    thresholds = [value / 100 for value in range(100, 0, -1)]
    points = [threshold_metrics(cases, threshold, ia) for threshold in thresholds]
    fmax = max(points, key=lambda item: (item["f"], item["threshold"]))
    wfmax = max(points, key=lambda item: (item["iaWeightedF"], item["threshold"]))
    no_prediction = threshold_metrics(cases, None, ia)
    smin = min([no_prediction, *points], key=lambda item: (item["semanticDistance"], -(item["threshold"] or 0)))
    nsmin = min(
        [no_prediction, *points],
        key=lambda item: (item["normalizedSemanticDistance"], -(item["threshold"] or 0)),
    )
    previous_precision = 1.0
    previous_recall = 0.0
    aupr = 0.0
    for point in points:
        recall = max(previous_recall, point["recall"])
        aupr += max(0.0, recall - previous_recall) * (previous_precision + point["precision"]) / 2
        previous_precision = point["precision"]
        previous_recall = recall
    return {
        "proteinCount": len(cases),
        "thresholdPolicy": "0.01 increments from 1.00 to 0.01",
        "Fmax": {key: fmax[key] for key in ("f", "threshold", "precision", "recall", "coverage", "counts")},
        "AUPR": max(0.0, min(1.0, aupr)),
        "IA-wFmax": {
            "f": wfmax["iaWeightedF"],
            "threshold": wfmax["threshold"],
            "precision": wfmax["iaWeightedPrecision"],
            "recall": wfmax["iaWeightedRecall"],
            "coverage": wfmax["coverage"],
        },
        "Smin": {
            "smin": smin["semanticDistance"],
            "threshold": smin["threshold"],
            "remainingUncertainty": smin["remainingUncertainty"],
            "misinformation": smin["misinformation"],
        },
        "nSmin": {
            "nsmin": nsmin["normalizedSemanticDistance"],
            "threshold": nsmin["threshold"],
            "remainingUncertainty": nsmin["normalizedRemainingUncertainty"],
            "misinformation": nsmin["normalizedMisinformation"],
            "normalization": "per-protein IA(gold union prediction)",
        },
    }
