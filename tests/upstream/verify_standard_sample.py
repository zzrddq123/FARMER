"""Check a completed local evidence run against the T0 sample, without scoring."""
import argparse
import hashlib
import json
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def verify(run: Path):
    expected = json.loads((FIXTURES / "sample.json").read_bytes())
    manifest = json.loads((run / "evidence_manifest.json").read_bytes())
    stages = manifest["stages"]
    if manifest["status"] != "completed" or "observations" in stages:
        raise ValueError("Expected a completed local retrieval")
    if {name: stage["status"] for name, stage in stages["segmenters"].items()} != {
        "merizo": "completed", "chainsaw": "completed",
    }:
        raise ValueError("Both domain segmenters must complete for the T0 sample")
    bundle = json.loads((run / "evidence/evidence_bundle.json").read_bytes())
    if not bundle["sequence_hits"] or not bundle["structure_hits"]:
        raise ValueError("Missing sequence or structure hits for the T0 sample")
    artifact = json.loads((run / "evidence/biolm.json").read_bytes())
    if artifact["sequence_sha256"] != expected["sequenceSha256"]:
        raise ValueError("Expected the T0 sample sequence")
    identities = {}
    for model in artifact["models"]:
        name = model["model"]
        if not (run / "raw/plm" / f"{name}.npy").is_file():
            raise ValueError(f"Missing query embedding for {name}")
        accessions = sorted(item["accession_hash"] for item in model["neighbors"])
        identities[name] = hashlib.sha256("\n".join(accessions).encode()).hexdigest()
    if identities != expected["top20AccessionSetSha256"]:
        raise ValueError("The PLM neighbours differ from the T0 sample")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence_run", type=Path)
    verify(parser.parse_args().evidence_run)
    print("T0 sample retrieval verified.")
