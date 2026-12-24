# Installation

## Requirements

- Linux on an x86-64 processor. The installer downloads the AVX2 build of Foldseek.
- Git, Python 3.11+, Node.js 22.19+ and npm.
- GCC, Make, libc headers, OpenMP and CA certificates. On Debian or Ubuntu, install `build-essential libgomp1 ca-certificates`.
- About 50 GB of free disk space.
- Network access to GitHub, npm, PyPI, the Python and PyTorch download servers, NCBI and Hugging Face.

Review the [third-party terms](../THIRD_PARTY_NOTICES.md) for STRIDE’s academic-use conditions and the non-commercial research terms for the T0 ESMC embeddings.

## Setup

Run setup from the FARMER repository root. The model environments store absolute paths, so keep the installation in its original directory.

```sh
./farmer setup
```

Setup downloads and verifies the search tools, model weights and [T0 reference database](https://huggingface.co/datasets/zzrddq123/FARMER-Reference-Database/tree/main/T0) under `resources/`. It also installs the Python runtime and Hugging Face client as needed.

T0 includes precomputed embeddings for 573,661 Swiss-Prot sequences. The standard installation runs ESM-2, ESMC and ProTrek sequentially on the CPU to embed each query.

## First query

Setup creates `configs/farmer.local.json` on first use. Set the Jev model ID, service URL and API key in the `jev` section. Prediction and self-improvement share these settings. Git ignores this file.

Adjust retrieval limits under `retrieval.budget` and choose `empty` or `full` for `rankingOntologyMode`.

Try the example sequence and structure included with T0.

```sh
./farmer predict --fasta resources/databases/example/sequence.fasta \
  --structure resources/databases/example/structure.pdb --go-only --output runs/example
```

FARMER writes ranked GO terms to `runs/example/prediction/go_level_ranked_predictions.tsv`. To generate a [function report](reporting.md), configure a language model, replace `--go-only` with `--report` and choose a new output directory.

## Reuse or repair an installation

| Task | Command |
| --- | --- |
| Resume a download | `./farmer setup` reuses verified files. |
| Use a local T0 copy | `./farmer setup --source /path/to/FARMER_Standard_T0` |
| Use local model weights | `./farmer setup --weights-source /path/to/plm` |
| Check installed resources | `./farmer check` |
| Verify all T0 files | `python3 python/standard_data.py --verify-only` |
| Install from local files and populated dependency caches | `./farmer setup --offline` |

For a local T0 copy, point `--source` to the directory containing `t0.json`. Setup also checks `FARMER_STANDARD_SOURCE` and `../FARMER_Standard_T0/` before downloading from Hugging Face.
