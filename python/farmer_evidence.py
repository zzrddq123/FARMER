#!/usr/bin/env python3
"""Retrieve reference proteins and build an evidence bundle for one query."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import shutil
import subprocess
import sys
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path

import evidence_pipeline as engine
import farmer_config
from biolm_donors import DIRECT_TRANSFER_POLICY, materialize
from cif_to_pdb import convert_mmcif_to_pdb
from evidence_pipeline import canonical_json_sha256, read_json, sha256_file, write_json
from reference_annotations import TemporalInnerContext

ROOT = Path(__file__).resolve().parents[1]
MODELS = ("esm2", "esmc", "protrek")
MODEL_ENVS = {"esm2": "esm2", "esmc": "esmc-t0", "protrek": "protrek-t0"}
ASPECTS = {"molecular_function": "F", "biological_process": "P", "cellular_component": "C"}


def read_labels(path: Path) -> tuple[dict, dict]:
    """Load candidate names from the evidence release independently of ranking."""
    terms, aliases = {}, {}
    term = None
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line.startswith("["):
                term = {} if line == "[Term]" else None
            if term is None:
                continue
            key, _, value = line.partition(": ")
            if key in ("id", "name", "namespace"):
                term[key] = value
                if key == "id":
                    terms[value] = term
            elif key == "alt_id":
                aliases[value] = term["id"]
    if not terms:
        raise ValueError(f"No GO terms in {path}")
    return terms, aliases


def attach_biolm(bundle, path, labels, plm_budget, *, precomputed):
    """Join candidates and per-model links without changing donor ordering."""
    artifact = read_json(path)
    if (artifact.get("schema") != "biolm-evidence.v1" or
            artifact.get("sequence_sha256") != bundle["protein"]["sequence_sha256"]):
        raise ValueError("PLM artifact schema or query sequence hash mismatch")
    models = artifact.get("models", [])
    if not models or len({m["model"] for m in models}) != len(models):
        raise ValueError("Missing or repeated PLM observations")
    for model in models:
        if len(model["neighbors"]) > plm_budget:
            raise ValueError("PLM artifact exceeds the requested k. Rebuild it at this budget.")
        if any(not item.get("donor_context") for item in model["neighbors"]):
            raise ValueError("Each PLM neighbor must have a donor_context")
    sources = json.loads(subprocess.check_output(
        ["node", str(ROOT / "scripts/retrieval/candidates.mjs"), str(path)], text=True
    ))
    sources["providers"][0]["cache_hit"] = precomputed
    terms, aliases = labels
    missing = set()
    for row in sources["go_candidates"]:
        raw = row["go_id"]
        term = terms.get(aliases.get(raw, raw), {})
        code = ASPECTS.get(term.get("namespace"))
        if code and term.get("name"):
            row["term_name"] = term["name"]
            row["aspect"] = code
        else:
            missing.add(raw)
            if row["term_name"] == "GO name available in frozen ontology":
                row["term_name"] = ""
    contexts, links = materialize(artifact)
    bundle.update({
        "candidate_sources": sources,
        "biolm_donor_contexts": contexts,
        "biolm_candidate_links": links,
        "biolm_evidence_resource_binding": artifact.get("resource_binding", {}),
        "jev_baseline_binding": {
            "source": "Local reference evidence and bound PLM donor observations",
            "resourceFileSha256": sha256_file(path),
            "donorCount": len(contexts),
            "linkCount": len(links),
            "directTransferPolicy": DIRECT_TRANSFER_POLICY,
        },
    })
    bundle["evidence_ids"] = list(dict.fromkeys(
        bundle["evidence_ids"] + [row["evidence_id"] for row in sources["go_candidates"]]
    ))
    return {"models": {m["model"]: len(m["neighbors"]) for m in models},
            "missing_labels": sorted(missing), "candidate_count": len(sources["go_candidates"]),
            "donor_count": len(contexts), "link_count": len(links), "artifact_sha256": sha256_file(path)}


def select_observations(observations, metadata, budget):
    if observations.get("schema") != "farmer.observations.v1":
        raise ValueError("Expected farmer.observations.v1")
    source = observations.get("provenance")
    if isinstance(source, dict) and "budget" in source and source["budget"] != budget:
        raise ValueError("Frozen observation budget differs. Rebuild from the local databases.")
    if observations["sequence_sha256"] != metadata["sequence_sha256"]:
        raise ValueError("Observation sequence hash mismatch")
    if observations.get("structure_sha256") != metadata["structure_input_sha256"]:
        raise ValueError("Observation structure hash mismatch")
    seq = observations["sequence_hits"][:budget["sequence"]]
    structure = []
    groups = defaultdict(set)
    for hit in observations["structure_hits"]:
        key = (hit["reference_database"], hit["scope"], hit.get("query_name"))
        if len(groups[key]) >= budget["structure"] or hit["accession"] in groups[key]:
            continue
        if hit["probability"] >= 0.3:
            structure.append(hit)
            groups[key].add(hit["accession"])
    if structure and not metadata["structure_available"]:
        raise ValueError("Structure hits require bound query coordinates")
    annotations = {row["accession"]: row for row in observations["uniprot_annotations"]}
    accessions = engine.round_robin_unique([
        [engine._annotation_accession(h) for h in seq],
        [engine._annotation_accession(h) for h in structure],
    ], budget["annotations"])
    missing = set(accessions) - annotations.keys()
    if missing:
        raise ValueError(f"Missing frozen annotations for {sorted(missing)}")
    domains = {}
    for domain in observations.get("domain_segments", []):
        key = (domain["method"], domain["domain_index"])
        if key in domains and domains[key] != domain:
            raise ValueError(f"Conflicting frozen records for domain {key}")
        domains[key] = domain
    return seq, structure, [annotations[a] for a in accessions], list(domains.values())


def embed_sequences(model_root, sequences, output, device):
    """Use isolated Python environments for each model implementation."""
    output.mkdir(parents=True, exist_ok=True)
    request = output / "sequences.json"
    write_json(request, sequences)
    for model in MODELS:
        subprocess.run([
            str(model_root / "envs" / MODEL_ENVS[model] / "bin/python"), "-I",
            str(ROOT / "python/biolm_embed.py"), "--root", str(model_root),
            "--model", model, "--input", str(request), "--output", str(output / f"{model}.npy"),
            "--device", device,
        ], check=True)


def retrieve_plm(paths, sequence, raw, budget, device):
    q = raw / "plm"
    index = paths["plm_index"]
    embed_sequences(paths["models"], [sequence], q, device)
    engine.write_text(q / "query.fasta", f">anonymous_query\n{sequence}")
    subprocess.run([
        str(paths["models"] / "envs" / MODEL_ENVS["esm2"] / "bin/python"),
        str(ROOT / "python/build_full_biolm_evidence.py"),
        "--targets", str(q / "query.fasta"), "--query-dir", str(q),
        "--donor-dir", str(index), "--references", str(index / "references.json"),
        "--sqlite", str(paths["annotations"]), "--output", str(q), "--k", str(budget["plm"]),
    ], check=True)
    return q / "anonymous_query.json"


def retrieve(args, config, metadata, sequence, fasta, structure, chain, stages):
    from retrieval_stages import segment

    raw = args.out / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    # Preserve venv Python links. Resolving one to its system executable loses site-packages.
    paths = {k: (ROOT / v).absolute() for k, v in config["paths"].items() if v}
    budget, threads = config["budget"], config["threads"]
    for key in ("blastp_bin", "blast_db", "foldseek_bin", "foldseek_pdb_db", "foldseek_swissprot_db",
                "merizo_root", "merizo_python", "chainsaw_root", "chainsaw_python"):
        os.environ[key.upper()] = str(paths.get(key, ""))
    os.environ["PYTHON_BIN"] = sys.executable
    digest = sha256_file(paths["annotations"])
    if config.get("annotation_sha256") and config["annotation_sha256"] != digest:
        raise ValueError("Annotation database SHA-256 mismatch")
    databases = {"blast_db": engine.database_inventory(str(paths["blast_db"]))}
    if structure:
        for key in ("foldseek_swissprot_db", "foldseek_pdb_db"):
            if key in paths:
                databases[key] = engine.database_inventory(str(paths[key]))
    for name, inventory in databases.items():
        if not inventory["file_count"]:
            raise ValueError(f"Missing local database {name}")
    stages["references"] = {"databases": databases, "annotations_sha256": digest}
    context = TemporalInnerContext(paths["annotations"], digest, config["annotation_label"],
                                   canonical_json_sha256(config), databases["blast_db"]["canonical_sha256"])
    seq, stages["blastp"] = engine.run_local_blast(fasta, raw, threads, budget["sequence"])
    stages["blastp"]["version"] = engine.command_version([str(paths["blastp_bin"]), "-version"])
    structure_hits, domains = [], []
    if structure:
        stages["segmenters"] = {}
        for method in config["segmenters"]:
            current, receipt = segment(method, structure, args.out, chain, config, databases)
            stages["segmenters"][method] = receipt
            if receipt["status"] != "completed" and config["require_segmenters"]:
                raise ValueError(f"{method} did not complete. See the segmenter log and manifest.")
            domains.extend(current)
        structure_hits, stages["foldseek"] = engine.run_all_local_foldseek(
            structure, domains, raw, threads, budget["structure"], budget["structure"]
        )
        stages["foldseek_version"] = engine.command_version([str(paths["foldseek_bin"]), "version"])
        stages["pdb_bridge"] = engine.map_pdb_hits_to_t0_uniprot(structure_hits, raw, threads, context)
    annotations, _, stages["annotation"] = engine.fetch_annotations(
        seq, structure_hits, raw / "annotations", budget["annotations"], 0, context
    )
    artifact = args.plm or retrieve_plm(paths, sequence, raw, budget, args.device)
    if read_json(artifact).get("resource_binding", {}).get("sqlite_sha256") != digest:
        raise ValueError("PLM and sequence/structure annotations use different releases")
    return seq, structure_hits, annotations, domains, artifact


@contextmanager
def output_lock(out):
    out.mkdir(parents=True, exist_ok=True)
    with (out / ".evidence.lock").open("a+") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def build(args, manifest):
    config = args.retrieval
    budget = config["budget"]
    labels_path = ROOT / config["labels"]
    labels_hash = sha256_file(labels_path)
    if config.get("labels_sha256") and config["labels_sha256"] != labels_hash:
        raise ValueError("Label OBO SHA-256 mismatch")
    stages = manifest["stages"]
    manifest.update({"config": config, "config_sha256": sha256_file(args.config),
                     "effective_retrieval_sha256": canonical_json_sha256(config), "device": args.device,
                     "label_obo_sha256": labels_hash, "fasta_sha256": sha256_file(args.fasta)})
    input_dir = args.out / "input"
    input_dir.mkdir(exist_ok=True)
    fasta = input_dir / "sequence.fasta"
    _, sequence = engine.read_fasta(args.fasta)
    if not (args.observations or args.plm) and "J" in sequence:
        raise ValueError("The local PLM tokenizers do not support the ambiguous residue J")
    engine.write_text(fasta, f">anonymous_query\n{sequence}")
    structure = None
    if args.structure:
        manifest["structure_sha256"] = sha256_file(args.structure)
        structure = input_dir / "structure.pdb"
        if args.structure.suffix.lower() in {".cif", ".mmcif"}:
            stages["conversion"] = convert_mmcif_to_pdb(args.structure, structure)
        elif args.structure.suffix.lower() == ".pdb":
            if args.structure.resolve() != structure:
                shutil.copyfile(args.structure, structure)
        else:
            raise ValueError("Provide a PDB, CIF or mmCIF structure")
    metadata, sequence, chain = engine.validate_inputs(fasta, structure, None)
    metadata.update({"protein_id": "anonymous_query", "query_like_accessions": [],
                     "query_lineage": [], "query_lineage_source": "unavailable",
                     "query_lineage_source_evidence_id": None})
    if structure:
        if metadata["sequence_structure_overlap"] < config["minimum_overlap"]:
            raise ValueError("Overlap is below the configured residue threshold")
        if metadata["structure_chain_count"] > 1:
            # All tools must see the same chain as the FASTA alignment.
            lines = [line for line in structure.read_text().splitlines()
                     if line.startswith(("ATOM  ", "HETATM")) and (line[21:22].strip() or "_") == chain]
            engine.write_text(structure, "\n".join([*lines, "TER", "END"]))
            metadata["structure_input_sha256"] = engine.normalized_text_sha256(structure)
    stages["input"] = metadata
    artifact = args.out / "evidence/biolm.json"
    artifact.parent.mkdir(exist_ok=True)
    if args.observations:
        observed = read_json(args.observations)
        stages["observations"] = {"sha256": sha256_file(args.observations), "source": observed.get("provenance")}
        seq, structures, annotations, domains = select_observations(observed, metadata, budget)
        artifact.write_text(json.dumps(observed["biolm"], separators=(",", ":")) + "\n")
    else:
        seq, structures, annotations, domains, source = retrieve(
            args, config, metadata, sequence, fasta, structure, chain, stages
        )
        if source.resolve() != artifact:
            shutil.copyfile(source, artifact)
    # Exact and near-exact frozen donors remain eligible for the benchmark.
    for row in seq + structures + annotations:
        row["query_like"] = False
    engine.assign_evidence_ids(domains, seq, structures, annotations, [])
    # The display correspondence never enters GO aggregation or ranking.
    alignments = {hit["evidence_id"]: hit.pop("_report_alignment") for hit in structures
                  if "_report_alignment" in hit and not args.observations}
    negative = []
    if not seq:
        negative.append({"evidence_id": "SEARCH-SEQ-EMPTY", "search": "blast_swissprot", "outcome": "no_retained_hits"})
    if structure and not structures:
        negative.append({"evidence_id": "SEARCH-STR-EMPTY", "search": "foldseek", "outcome": "no_retained_hits"})
    bundle = {
        "schema_version": engine.SCHEMA_VERSION, "generated_at": engine.utc_now(), "protein": metadata,
        "runtime": {"search_backends": {"sequence": "precomputed" if args.observations else "local",
                                         "structure": ("precomputed" if args.observations else "local") if structure else None},
                    "budget": budget, "self_hits": config["self_hits"], "segmentation_confidence_cutoff": 0.4,
                    "foldseek_probability_cutoff": 0.3, "evidence_obo_sha256": labels_hash},
        "domain_segments": domains, "sequence_hits": seq, "structure_hits": structures,
        "uniprot_annotations": annotations, "pdb_annotations": [], "negative_search_evidence": negative,
        "intrinsic_evidence": [{"evidence_id": "INTRINSIC-SEQ-01", "kind": "sequence_summary",
                                "sequence_length": len(sequence), "sequence_sha256": metadata["sequence_sha256"],
                                "feature_count": len(metadata["sequence_features"])}],
        "limitations": ["Similarity and donor support are evidence for ranking, not calibrated probabilities."],
    }
    if not args.observations:
        for key in ("blast", "foldseek_swissprot", "foldseek_pdb"):
            bundle["runtime"][key + "_database"] = config["paths"].get(key + "_db")
    bundle["evidence_ids"] = engine.evidence_ids(bundle)
    stages["plm"] = attach_biolm(bundle, artifact, read_labels(labels_path), budget["plm"],
                                  precomputed=bool(args.observations or args.plm))
    destination = args.out / "evidence/evidence_bundle.json"
    write_json(destination, bundle)
    manifest["outputs"] = {"evidence_bundle": "evidence/evidence_bundle.json", "sha256": sha256_file(destination)}
    if alignments:
        sidecar = destination.with_name("structure_alignments.json")
        write_json(sidecar, {"schema": "farmer.structure-alignments.v1",
                             "bundleSha256": manifest["outputs"]["sha256"], "hits": alignments})
        manifest["outputs"]["structureAlignmentsSha256"] = sha256_file(sidecar)
    return destination


def main():
    parser = argparse.ArgumentParser(prog="./farmer evidence", description=__doc__)
    farmer_config.add_query_inputs(parser)
    parser.add_argument("--config", type=Path,
                        help="FARMER prediction or retrieval JSON")
    parser.add_argument("--portable", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--out", type=Path, required=True, help="Directory for the evidence bundle and search results")
    parser.add_argument("--device", help="Used only when computing embeddings")
    args = parser.parse_args()
    try:
        args.config = farmer_config.profile_path(args.config, portable=args.portable)
        data = farmer_config.read(args.config)
        if "budget" in data:
            args.retrieval = farmer_config.resolve_retrieval(data, portable=args.portable)
            args.device = args.device or "cpu"
        else:
            settings = farmer_config.load_settings(args.config, portable=args.portable, device=args.device)
            args.retrieval = settings["retrieval"]
            args.device = settings["device"]
    except (OSError, TypeError, ValueError) as error:
        parser.error(str(error))
    args.out = args.out.resolve()
    manifest = {"schema": "farmer.evidence-manifest.v1", "status": "running", "started_at": engine.utc_now(),
                "stages": {}}
    with output_lock(args.out):
        path = args.out / "evidence_manifest.json"
        write_json(path, manifest)
        try:
            output = build(args, manifest)
            manifest["status"] = "completed"
            print(output)
        except BaseException as error:
            manifest.update({"status": "failed", "reason": str(error)})
            if isinstance(error, engine.ToolError):
                manifest["failure"] = error.record
            raise
        finally:
            manifest["finished_at"] = engine.utc_now()
            write_json(path, manifest)


if __name__ == "__main__":
    main()
