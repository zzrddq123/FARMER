"""Check local retrieval files without starting workers or reading indexes."""
from __future__ import annotations

import os
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def missing_resources(retrieval: dict, *, structure: bool = True, precomputed_plm: bool = False) -> list[str]:
    """Return actionable diagnostics for the selected retrieval stages."""
    paths = {**retrieval.get("paths", {}), "labels": retrieval.get("labels")}
    missing = []

    def readable(path):
        return path.is_file() and os.access(path, os.R_OK)

    def check(key, *files, executable=False):
        value = paths.get(key)
        if not value:
            missing.append(f"{key}: no path configured")
            return
        base = ROOT / value
        for name in files or ("",):
            path = base / name
            if not readable(path):
                missing.append(f"{key}: missing or unreadable file {path}")
            elif executable and not os.access(path, os.X_OK):
                missing.append(f"{key}: not executable {path}")

    def index(key, components):
        prefix = ROOT / paths[key]
        absent = [suffix or "data file" for suffix in components if not readable(Path(f"{prefix}{suffix}"))]
        if absent:
            missing.append(f"{key}: incomplete index {prefix} (missing {', '.join(absent)})")

    check("labels")
    check("annotations")
    check("blastp_bin", executable=True)
    if paths.get("blast_db"):
        # BLAST may split a database into numbered volumes behind a .pal alias.
        blast = ROOT / paths["blast_db"]
        volume = ".00" if readable(Path(f"{blast}.pal")) and not readable(Path(f"{blast}.pin")) else ""
        index("blast_db", [volume + ext for ext in (".pin", ".phr", ".psq")])
    else:
        missing.append("blast_db: no path configured")

    if structure:
        check("foldseek_bin", executable=True)
        databases = [key for key in ("foldseek_swissprot_db", "foldseek_pdb_db") if paths.get(key)]
        if not databases:
            missing.append("Configure at least one of foldseek_swissprot_db or foldseek_pdb_db")
        for key in databases:
            components = []
            for part in ("", "_h", "_ss", "_ca"):
                prefix = ROOT / (str(paths[key]) + part)
                data = ".0" if readable(Path(f"{prefix}.0")) else ""
                components.extend([part + data, part + ".index", part + ".dbtype"])
            index(key, components)

        segmenters = retrieval.get("segmenters", [])
        if "merizo" in segmenters:
            check("merizo_python", executable=True)
            check("merizo_root", "predict.py", *(f"weights/weights_part_{i}.pt" for i in range(3)))
        if "chainsaw" in segmenters:
            check("chainsaw_python", executable=True)
            check("chainsaw_root", "get_predictions.py", "saved_models/model_v3/weights.pt",
                  "saved_models/model_v3/config.json", "saved_models/model_v3/feature_config.json")
            if paths.get("chainsaw_root"):
                check("chainsaw_root", "stride/stride", executable=True)

    if precomputed_plm:
        return missing

    check("plm_index", "references.json", "esm2.npy", "esmc.npy", "protrek.npy")
    if not paths.get("models"):
        return missing + ["models: no path configured"]
    check("models", *(f"envs/{env}/bin/python" for env in ("esm2", "esmc-t0", "protrek-t0")), executable=True)
    esm2 = Path("models/esm2_t33_650M_UR50D_t0")
    check("models", esm2 / "config.json", esm2 / "vocab.txt")
    weights = ROOT / paths["models"] / esm2
    if not any(readable(weights / name) for name in ("model.safetensors", "pytorch_model.bin")):
        missing.append(f"models: missing model.safetensors or pytorch_model.bin in {weights}")
    check("models", "models/esmc-600m-2024-12-t0/data/weights/esmc_600m_2024_12_v0.pth",
          "src/ProTrek-t0/model/ProTrek/protrek_trimodal_model.py",
          "models/ProTrek_650M_t0/ProTrek_650M.pt",
          "models/ProTrek_650M_t0/esm2_t33_650M_UR50D/config.json",
          "models/ProTrek_650M_t0/BiomedNLP-PubMedBERT-base-uncased-abstract-fulltext/config.json",
          "models/ProTrek_650M_t0/foldseek_t30_150M/config.json")
    return missing
