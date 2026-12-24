"""Per-query, per-segmenter recovery with content-bound completion receipts."""
from __future__ import annotations

import csv
import os
import shutil
from pathlib import Path

import evidence_pipeline as engine


def validate_domains(method: str, directory: Path, domains: list) -> list:
    """Return unique domains, rejecting partial or conflicting tool output."""
    output = directory / "query.tsv"
    with output.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle, delimiter="\t"))
    if len(rows) != 1 or "ndom" not in rows[0]:
        raise ValueError(f"Incomplete {method} query summary")
    count = int(rows[0]["ndom"])
    by_index = {}
    for domain in domains:
        index = domain["domain_index"]
        if not Path(domain["_absolute_path"]).is_file():
            raise ValueError(f"Missing {method} domain coordinates for {index}")
        if not engine.pdb_chain_sequences(Path(domain["_absolute_path"])):
            raise ValueError(f"Empty {method} domain coordinates for {index}")
        if index in by_index and by_index[index] != domain:
            raise ValueError(f"Conflicting {method} domain {index}")
        by_index[index] = domain
    if len(by_index) != count or len({d["residue_range"] for d in by_index.values()}) != count:
        raise ValueError(f"Expected {count} distinct {method} domains")
    return list(by_index.values())


def segment(method, structure, out, chain, config, databases):
    if method not in {"merizo", "chainsaw"}:
        raise ValueError("Unknown segmenter")
    paths = {
        "merizo": ["predict.py", *(f"weights/weights_part_{i}.pt" for i in range(3))],
        "chainsaw": ["get_predictions.py", "saved_models/model_v3/weights.pt", "stride/stride"],
    }
    tool = engine.optional_tool_identity(os.getenv(method.upper() + "_ROOT", ""), paths[method])
    executable = Path(os.getenv(method.upper() + "_PYTHON", ""))
    fingerprint = engine.canonical_json_sha256({
        "query": engine.sha256_file(structure), "chain": chain, "config": config,
        "tool": tool, "cutoff": 0.4, "databases": databases,
        "python": engine.sha256_file(executable) if executable.is_file() else None,
        "engine": engine.sha256_file(Path(engine.__file__)),
        "recovery": engine.sha256_file(Path(__file__)),
    })
    raw = out / "raw"
    work = raw / method
    receipt = raw / f"{method}.json"
    raw.mkdir(parents=True, exist_ok=True)
    if receipt.is_file():
        try:
            stage = engine.read_json(receipt)
            if (stage["status"] == "completed" and stage["fingerprint"] == fingerprint and
                    engine.file_inventory(work, out) == stage["files"]):
                domains = []
                for item in stage["domains"]:
                    path = (out / item["structure_file"]).resolve()
                    if not path.is_relative_to(work.resolve()):
                        raise ValueError("Invalid domain path")
                    domains.append({**item, "_absolute_path": str(path)})
                return validate_domains(method, work, domains), {**stage, "cache_hit": True}
        except (KeyError, TypeError, ValueError, OSError):
            pass
    # Never append to a previous run. The other segmenter has its own directory.
    if work.exists():
        if not receipt.exists():
            raise ValueError(f"Refusing to overwrite unowned directory {work}")
        shutil.rmtree(work)
    stage = {"status": "running", "fingerprint": fingerprint, "cache_hit": False, "tool": tool}
    engine.write_json(receipt, stage)
    try:
        domains, records = engine.run_segmenter(structure, raw, out, chain, config["threads"], 0.4, method)
        stage["command"] = records[method]
        stage["status"] = records[method]["status"]
        if stage["status"] != "completed":
            domains = []
        else:
            domains = validate_domains(method, work, domains)
            stage["domains"] = [{k: v for k, v in row.items() if k != "_absolute_path"} for row in domains]
            stage["files"] = engine.file_inventory(work, out)
    except (ValueError, OSError, engine.PipelineError) as error:
        stage.update({"status": "failed", "reason": str(error)})
        domains = []
    engine.write_json(receipt, stage)
    return domains, stage
