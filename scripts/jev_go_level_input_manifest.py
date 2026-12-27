#!/usr/bin/env python3
"""Build and verify the external input manifest for the GO-level Jev campaign.

The manifest binds the paths and bytes of evidence bundles and the ranking ontology so a campaign can replay the same upstream
evidence while self-improvement changes only the candidate worktree.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

SCHEMA = "farmer-jev-go-level-input-manifest.v1"


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def target_ids(path: Path) -> list[str]:
    values = [line.strip() for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if not values or len(values) != len(set(values)):
        raise ValueError(f"target ID file is empty or contains duplicates: {path}")
    if any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value) for value in values):
        raise ValueError(f"invalid target ID in {path}")
    return values


def make_split(name: str, bundle_root: Path, ids_path: Path) -> dict[str, Any]:
    bundle_root = bundle_root.resolve()
    ids_path = ids_path.resolve()
    ids = target_ids(ids_path)
    targets: list[dict[str, str]] = []
    for target in ids:
        bundle = bundle_root / target / "evidence_bundle.json"
        if not bundle.is_file():
            bundle = bundle_root / target / "evidence" / "evidence_bundle.json"
        if not bundle.is_file():
            bundle = bundle_root / f"{target}.json"
        if not bundle.is_file():
            raise FileNotFoundError(f"missing {name} evidence bundle: {bundle}")
        document = json.loads(bundle.read_text(encoding="utf-8"))
        if document.get("schema_version") != "pi-function-evidence.v3":
            raise ValueError(f"unsupported evidence schema in {bundle}")
        protein = document.get("protein")
        if not isinstance(protein, dict) or protein.get("protein_id") not in (None, "anonymous_query"):
            raise ValueError(f"evidence bundle is not anonymous in {bundle}")
        targets.append({
            "targetId": target,
            "bundlePath": str(bundle),
            "bundleSha256": sha256_file(bundle),
        })
    return {
        "targetIdsPath": str(ids_path),
        "targetIdsSha256": sha256_file(ids_path),
        "bundleRoot": str(bundle_root),
        "targetCount": len(targets),
        "targets": targets,
    }


def build(args: argparse.Namespace) -> Path:
    ontology = args.ontology.resolve()
    if not ontology.is_file():
        raise FileNotFoundError(ontology)
    json.loads(ontology.read_text(encoding="utf-8"))
    body: dict[str, Any] = {
        "schemaVersion": SCHEMA,
        "ontology": {"path": str(ontology), "sha256": sha256_file(ontology)},
        "splits": {
            "training": make_split("training", args.train_bundles, args.train_target_ids),
            "validation": make_split("validation", args.validation_bundles, args.validation_target_ids),
        },
        "bindingPolicy": "read_only_external_evidence_and_ontology; candidate changes are limited to the FARMER prediction allowlist",
    }
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({**body, "canonicalHash": sha256_bytes(canonical_bytes(body))}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return output


def verify_manifest(path: Path) -> dict[str, Any]:
    manifest_document = json.loads(path.resolve().read_text(encoding="utf-8"))
    if not isinstance(manifest_document, dict) or manifest_document.get("schemaVersion") != SCHEMA:
        raise ValueError("unsupported GO-level Jev input manifest")
    body = {key: value for key, value in manifest_document.items() if key != "canonicalHash"}
    if manifest_document.get("canonicalHash") != sha256_bytes(canonical_bytes(body)):
        raise ValueError("GO-level Jev input manifest canonical hash mismatch")
    ontology = body.get("ontology")
    if not isinstance(ontology, dict):
        raise ValueError("manifest ontology binding is missing")
    ontology_path = Path(str(ontology.get("path", ""))).resolve()
    if not ontology_path.is_file() or sha256_file(ontology_path) != ontology.get("sha256"):
        raise ValueError("manifest ontology bytes do not match")
    if not isinstance(json.loads(ontology_path.read_text(encoding="utf-8")), dict):
        raise ValueError("manifest ontology is not a JSON object")
    splits = body.get("splits")
    if not isinstance(splits, dict) or set(splits) != {"training", "validation"}:
        raise ValueError("manifest must bind training and validation")
    all_targets: set[str] = set()
    for name, split in splits.items():
        if not isinstance(split, dict):
            raise ValueError(f"invalid {name} split binding")
        ids_path = Path(str(split.get("targetIdsPath", ""))).resolve()
        ids = target_ids(ids_path)
        if sha256_file(ids_path) != split.get("targetIdsSha256") or len(ids) != split.get("targetCount"):
            raise ValueError(f"{name} target ID binding mismatch")
        target_rows = split.get("targets")
        if not isinstance(target_rows, list) or [row.get("targetId") for row in target_rows if isinstance(row, dict)] != ids:
            raise ValueError(f"{name} target order does not match its ID file")
        for row in target_rows:
            if not isinstance(row, dict):
                raise ValueError(f"invalid {name} target binding")
            target = row.get("targetId")
            bundle = Path(str(row.get("bundlePath", ""))).resolve()
            if not isinstance(target, str) or target in all_targets:
                raise ValueError("duplicate or invalid target ID in manifest")
            if not bundle.is_file() or sha256_file(bundle) != row.get("bundleSha256"):
                raise ValueError(f"{name}/{target} bundle bytes do not match")
            bundle_document = json.loads(bundle.read_text(encoding="utf-8"))
            if bundle_document.get("schema_version") != "pi-function-evidence.v3":
                raise ValueError(f"unsupported evidence schema for {name}/{target}")
            protein = bundle_document.get("protein")
            if not isinstance(protein, dict) or protein.get("protein_id") not in (None, "anonymous_query"):
                raise ValueError(f"evidence bundle is not anonymous for {name}/{target}")
            all_targets.add(target)
    return manifest_document


def verify(args: argparse.Namespace) -> Path:
    verify_manifest(args.manifest)
    return args.manifest.resolve()


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    build_parser = sub.add_parser("build")
    build_parser.add_argument("--train-bundles", type=Path, required=True)
    build_parser.add_argument("--train-target-ids", type=Path, required=True)
    build_parser.add_argument("--validation-bundles", type=Path, required=True)
    build_parser.add_argument("--validation-target-ids", type=Path, required=True)
    build_parser.add_argument("--ontology", type=Path, required=True)
    build_parser.add_argument("--output", type=Path, required=True)
    build_parser.set_defaults(function=build)
    verify_parser = sub.add_parser("verify")
    verify_parser.add_argument("--manifest", type=Path, required=True)
    verify_parser.set_defaults(function=verify)
    args = parser.parse_args()
    print(args.function(args))


if __name__ == "__main__":
    main()
