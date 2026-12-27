"""Resolve FARMER prediction settings without running retrieval or a model."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
DEFAULT = ROOT / "configs/farmer.json"
PERSONAL = ROOT / "configs/farmer.local.json"
LOCAL = ROOT / "configs/resources.local.json"
ASPECTS = ("molecular_function", "biological_process", "cellular_component")
PATHS = {"blastp_bin", "blast_db", "foldseek_bin", "foldseek_swissprot_db", "foldseek_pdb_db",
         "merizo_root", "merizo_python", "chainsaw_root", "chainsaw_python", "annotations",
         "models", "plm_index"}
BUDGET = {"sequence", "structure", "plm", "annotations"}


def read(path: Path) -> dict:
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError(f"Duplicate key in {path}")
        return obj
    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)
    if not isinstance(data, dict):
        raise ValueError(f"Expected a JSON object in {path}")
    return data


def keys(obj, name, required, optional=()):
    if not isinstance(obj, dict):
        raise ValueError(f"{name} must be an object")
    missing = set(required) - obj.keys()
    extra = obj.keys() - set(required) - set(optional)
    if extra:
        raise ValueError(f"Unknown {name} field(s): {', '.join(sorted(extra))}")
    if missing:
        raise ValueError(f"Missing {name} field(s): {', '.join(sorted(missing))}")


def validate_retrieval(cfg: dict):
    keys(cfg, "retrieval", {"budget", "threads", "segmenters", "require_segmenters", "self_hits",
                            "minimum_overlap", "labels", "annotation_label", "paths"},
         {"annotation_sha256", "labels_sha256"})
    keys(cfg["budget"], "budget", BUDGET)
    for name, value in {"threads": cfg["threads"], **cfg["budget"]}.items():
        if type(value) is not int or value < 1:
            raise ValueError(f"{name} must be a positive integer")
    if type(cfg["minimum_overlap"]) is not int or cfg["minimum_overlap"] < 0:
        raise ValueError("minimum_overlap must be a non-negative residue count")
    methods = cfg["segmenters"]
    if (not isinstance(methods, list) or any(m not in ("merizo", "chainsaw") for m in methods)
            or len(set(methods)) != len(methods) or type(cfg["require_segmenters"]) is not bool):
        raise ValueError("Use unique merizo/chainsaw segmenters and a boolean require_segmenters")
    if cfg["self_hits"] != "allow_frozen":
        raise ValueError("Only the allow_frozen self-hit policy is supported")
    for name in ("labels_sha256", "annotation_sha256"):
        if name in cfg and (not isinstance(cfg[name], str) or not re.fullmatch("[a-f0-9]{64}", cfg[name])):
            raise ValueError(f"{name} must be a SHA-256 digest")
    keys(cfg["paths"], "paths", (), PATHS)
    for name, value in {**cfg["paths"], "labels": cfg["labels"], "annotation_label": cfg["annotation_label"]}.items():
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"Expected a nonempty string for {name}")


def reference_checksums(cfg: dict) -> dict:
    """Look up packaged releases without assuming custom files belong to T0."""
    expected = {}
    ontology = ROOT / "resources/ontology"
    if Path(os.path.abspath(ROOT / cfg["labels"])) == ontology / "go-basic.obo":
        # Both ranking snapshots record the same OBO source in their metadata.
        expected["labels_sha256"] = read(ontology / "empty.json")["sourceSha256"]
    annotations = cfg["paths"].get("annotations")
    if annotations:
        # Keep the configured path even when a large database lives on a symlinked volume.
        database = Path(os.path.abspath(ROOT / annotations))
        base = ROOT / "resources/databases"
        if database.is_relative_to(base / "annotations"):
            files = read(ROOT / "resources/locks/t0.json")["files"]
            entry = files.get(database.relative_to(base).as_posix())
            if entry is not None:
                expected["annotation_sha256"] = entry["sha256"]
    for key, digest in expected.items():
        if key in cfg and cfg[key] != digest:
            raise ValueError(f"{key} conflicts with the bundled reference release")
    return expected


def resolve_retrieval(cfg: dict, *, portable=False) -> dict:
    validate_retrieval(cfg)
    # Resolve the reference release before applying machine-specific paths.
    cfg = {**cfg, **reference_checksums(cfg)}
    # Private overrides may only select local resources, never prediction settings.
    if not portable and LOCAL.is_file():
        local = read(LOCAL)
        keys(local, "local resources", {"paths"})
        keys(local["paths"], "local paths", (), PATHS)
        cfg = {**cfg, "paths": {**cfg["paths"], **local["paths"]}}
        validate_retrieval(cfg)
    return cfg


def initialise_settings():
    """Install the editable profile once, with owner-only permissions."""
    try:
        template = DEFAULT.read_text(encoding="utf-8")
        fd = os.open(PERSONAL, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(template)
    except FileExistsError:
        return False
    return True


def profile_path(path=None, *, portable=False):
    if path is not None:
        return Path(path)
    return PERSONAL if not portable and PERSONAL.is_file() else DEFAULT


def check_endpoint(url, label):
    try:
        parsed = urlsplit(url)
        parsed.port  # Validate the port before a request is sent.
    except ValueError:
        raise ValueError(f"Invalid {label} URL") from None
    loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (not parsed.hostname or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or any(c.isspace() for c in url)
            or (parsed.scheme != "https" and not (loopback and parsed.scheme == "http"))):
        raise ValueError(f"Use a complete HTTPS endpoint without credentials, query or fragment for {label}")


def parse_services(cfg, path, credentials):
    """Keep credentials out of the resolved settings and all run snapshots."""
    for section in ("jev", "report"):
        if section not in cfg:
            continue
        options = cfg.pop(section)
        fields = ({"modelId": "modelId", "apiUrl": "jevApiUrl"} if section == "jev" else
                  {"modelId": "reportModelId", "apiUrl": "reportApiUrl", "transport": "reportTransport",
                   "reasoningEffort": "reportReasoningEffort", "enabled": "reportMode"})
        keys(options, section, {"modelId"}, {*fields, "apiKey"})
        secret = options.pop("apiKey", "")
        if not isinstance(secret, str):
            raise ValueError(f"{section}.apiKey must be a string")
        if secret.strip():
            location = path.resolve()
            ignored = location.parent == ROOT / "configs" and location.name.endswith(".local.json")
            if location.is_relative_to(ROOT) and not ignored:
                raise ValueError("Put API keys in configs/farmer.local.json or use environment variables.")
            if credentials is not None:
                credentials[section] = secret.strip()
        for name, value in options.items():
            target = fields[name]
            if target in cfg:
                raise ValueError(f"Set {section}.{name} or {target}, not both")
            if name == "enabled":
                if type(value) is not bool:
                    raise ValueError("report.enabled must be true or false")
                value = "live" if value else "off"
            cfg[target] = value


def load_settings(path=None, *, retrieval_path=None, portable=False,
                  device=None, aspects=None, report_mode=None, credentials=None) -> dict:
    path = profile_path(path, portable=portable)
    cfg = read(path)
    parse_services(cfg, path, credentials)
    if "resourceDirectory" in cfg:
        raise ValueError("Archived runs cannot be used as prediction settings.")
    keys(cfg, "prediction", {"rankingOntologyMode", "donorPolicy", "maxCardsPerBoard",
                              "globalTopPerBatch", "modelId"},
         {"retrieval", "retrievalConfig", "aspects", "mode", "device", "reportMode", "reportTransport",
          "jevApiUrl", "reportApiUrl", "reportModelId", "reportReasoningEffort"})
    if ("retrieval" in cfg) == ("retrievalConfig" in cfg):
        raise ValueError("Set exactly one of retrieval or retrievalConfig")
    if retrieval_path is not None:
        retrieval = read(retrieval_path)
    elif "retrieval" in cfg:
        retrieval = cfg["retrieval"]
    else:
        retrieval = read(ROOT / cfg["retrievalConfig"])
    cfg.pop("retrievalConfig", None)
    # An explicit user profile takes precedence over machine-specific resource paths.
    own_paths = path.resolve() == PERSONAL.resolve()
    cfg["retrieval"] = resolve_retrieval(retrieval, portable=portable or own_paths)
    cfg.setdefault("reportTransport", "responses")
    for endpoint in ("jevApiUrl", "reportApiUrl"):
        if endpoint in cfg:
            if not isinstance(cfg[endpoint], str):
                raise ValueError(f"{endpoint} must be a string")
            cfg[endpoint] = cfg[endpoint].strip()
            if cfg[endpoint]:
                check_endpoint(cfg[endpoint], endpoint)
    if "reportModelId" in cfg and (not isinstance(cfg["reportModelId"], str) or not cfg["reportModelId"].strip()):
        raise ValueError("report.modelId must be a nonempty string")
    if cfg.get("reportReasoningEffort", "high") not in ("low", "medium", "high", "omit"):
        raise ValueError("Use low, medium, high or omit for report.reasoningEffort")
    # A prediction profile must explicitly support live scoring.
    if cfg.setdefault("mode", "live") != "live":
        raise ValueError("This profile does not request Jev scoring. Use ./farmer evidence for local retrieval.")
    for name, value, default in (("device", device, "cpu"),
                                 ("aspects", aspects, list(ASPECTS)), ("reportMode", report_mode, "off")):
        cfg[name] = cfg.get(name, default) if value is None else value
    for name, choices in (("rankingOntologyMode", ("empty", "full")),
                          ("donorPolicy", ("canonical", "per_source")),
                          ("reportMode", ("off", "live")),
                          ("reportTransport", ("responses", "chat-completions", "codex"))):
        if cfg[name] not in choices:
            raise ValueError(f"{name} must be one of {', '.join(choices)}")
    for name in ("modelId", "device"):
        if not isinstance(cfg[name], str) or not cfg[name].strip():
            raise ValueError(f"{name} must be a nonempty string")
    selected = cfg["aspects"]
    if (not isinstance(selected, list) or not selected or any(a not in ASPECTS for a in selected)
            or len(set(selected)) != len(selected)):
        raise ValueError(f"aspects must be a nonempty list of unique values from {ASPECTS}")
    size, top = cfg["maxCardsPerBoard"], cfg["globalTopPerBatch"]
    if type(size) is not int or not 2 <= size <= 70 or type(top) is not int or not 1 <= top <= size:
        raise ValueError("maxCardsPerBoard must be 2..70 and globalTopPerBatch must be 1..maxCardsPerBoard")
    return cfg


def add_query_inputs(parser):
    parser.add_argument("--fasta", type=Path, required=True, help="FASTA file containing one protein sequence")
    parser.add_argument("--structure", type=Path, help="Matching PDB or mmCIF file")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--plm", type=Path, metavar="FILE", help="Use precomputed PLM evidence")
    source.add_argument("--biolm", type=Path, dest="plm", help=argparse.SUPPRESS)
    source.add_argument("--observations", type=Path, help=argparse.SUPPRESS)


def add_options(parser):
    parser.add_argument("--config", type=Path, help="Prediction settings (default configs/farmer.local.json when present)")
    parser.add_argument("--retrieval-config", type=Path, help="Replace the complete retrieval section")
    parser.add_argument("--portable", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--device", help="Device for query embeddings (default: cpu)")
    parser.add_argument("--aspects", help="Comma-separated GO aspect names")


def from_cli(args, parser, *, credentials=None):
    try:
        return load_settings(args.config, credentials=credentials, retrieval_path=args.retrieval_config,
                             portable=args.portable, device=args.device,
                             report_mode=getattr(args, "report_mode", None),
                             aspects=[v.strip() for v in args.aspects.split(",")] if args.aspects is not None else None)
    except (OSError, ValueError, TypeError) as error:
        parser.error(str(error))


def main():
    checking = "--check" in sys.argv[1:]
    parser = argparse.ArgumentParser(prog="./farmer check" if checking else None, description="Check the resources required for prediction." if checking else __doc__)
    add_options(parser)
    parser.add_argument("--check", action="store_true", help=argparse.SUPPRESS if checking else "Check local retrieval files without running the tools")
    parser.add_argument("--sequence-only", action="store_true", help="Skip structure dependencies during the resource check")
    parser.add_argument("--plm", type=Path, help="Check with existing PLM evidence instead of model weights and indexes")
    args = parser.parse_args()
    cfg = from_cli(args, parser)
    if not args.check:
        for field in ("labels_sha256", "annotation_sha256"):
            cfg["retrieval"].pop(field, None)
        print(json.dumps(cfg, indent=2))
        return
    from resource_check import missing_resources
    missing = missing_resources(cfg["retrieval"], structure=not args.sequence_only,
                                precomputed_plm=args.plm is not None)
    if args.plm is not None and not args.plm.is_file():
        missing.append(f"PLM evidence: {args.plm}")
    if missing:
        parser.exit(1, "Missing retrieval resources:\n  " + "\n  ".join(missing) + "\nSee docs/standard.md\n")
    print("Required retrieval files found.")


if __name__ == "__main__":
    main()
