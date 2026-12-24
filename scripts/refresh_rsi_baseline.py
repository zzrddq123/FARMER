#!/usr/bin/env python3
"""Bind the FARMER policy, scoring sources and ontology snapshots to a new baseline."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from jev_go_level_input_manifest import canonical_bytes, sha256_file

ROOT = Path(__file__).resolve().parents[1]
POLICY = "configs/self_improvement/policy.json"
BASELINE = ROOT / "resources/locks/baseline.json"
FILES = (
    "resources/locks/references.json",
    "resources/ontology/empty.json",
    "resources/ontology/full.json",
    "resources/ontology/go-basic.obo",
    "scripts/jev_go_level_evaluator.py",
    "scripts/dual_split_evaluator.py",
    "scripts/jev_go_level_input_manifest.py",
    "scripts/method_research.py",
    "evaluator/evaluate_candidate.py",
    "evaluator/temporal_contract.py",
    "evaluator/temporal_metrics.py",
)


def baseline() -> dict:
    body = {
        "schemaVersion": "farmer.self-improvement-baseline.v1",
        "baselineId": "farmer-baseline",
        "runtimeBinding": {
            "modelProvider": "openai-codex",
            "modelId": "gpt-6.1-sol",
            "thinkingLevel": "high",
            "policyPath": POLICY,
            "policySha256": sha256_file(ROOT / POLICY),
        },
        "evidenceBindings": [{"path": name, "sha256": sha256_file(ROOT / name)} for name in FILES],
    }
    return {**body, "canonicalHash": hashlib.sha256(canonical_bytes(body)).hexdigest()}


if __name__ == "__main__":
    BASELINE.write_text(json.dumps(baseline(), indent=2) + "\n", encoding="utf-8")
