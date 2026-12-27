<p align="center">
  <img src="assets/readme/farmer.png" width="340" alt="FARMER">
</p>

<p align="center"><strong>F</strong>unction prediction through <strong>A</strong>gentic <strong>R</strong>ecursive improvement with <strong>M</strong>ulti-source <strong>E</strong>vidence-based <strong>R</strong>easoning</p>

<p align="center">
  <a href="https://github.com/zzrddq123/FARMER/stargazers"><img src="https://img.shields.io/github/stars/zzrddq123/FARMER?style=flat&amp;logo=github&amp;color=e3af26" alt="GitHub Stars"></a>
  <img src="https://img.shields.io/badge/version-1.0.0--rc.1-2072c4" alt="FARMER version 1.0.0-rc.1">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/zzrddq123/FARMER?color=7051ae" alt="MIT License"></a>
  <a href="https://github.com/zzrddq123/FARMER/commits/main/"><img src="https://img.shields.io/github/last-commit/zzrddq123/FARMER?color=267477" alt="Commit history"></a>
  <a href="docs/"><img src="https://img.shields.io/badge/docs-guides-60409d" alt="Documentation"></a>
  <a href="https://huggingface.co/datasets/zzrddq123/FARMER-Reference-Database"><img src="https://img.shields.io/badge/data-Hugging%20Face-b34f19" alt="FARMER resources on Hugging Face"></a>
</p>

**FARMER** is a protein function prediction method that combines multimodal reasoning with agentic self-improvement.

- The **inner prediction workflow** retrieves related proteins by sequence, structure and protein language model (PLM) similarity. The decision model Jev uses these matches and their annotations to rank candidate Gene Ontology (GO) terms within each aspect. An optional function report links the predictions to their supporting evidence.
- The **outer self-improvement loop** uses prediction feedback to refine how FARMER selects and combines evidence and ranks GO terms.

![FARMER’s inner prediction workflow and outer multi-agent optimisation loop](assets/readme/Figure1.png)

## Installation

**System requirements**

- Linux on an x86-64 processor with AVX2 support
- About 50 GB of free disk space

```sh
git clone https://github.com/zzrddq123/FARMER.git
cd FARMER
./farmer setup
```

Use `configs/farmer.local.json` to configure the Jev decision model for GO term ranking and an optional language model for function reports.

## Protein function prediction

Provide a single protein sequence in FASTA format. To include structural evidence, pass a matching PDB or mmCIF file with `--structure`.

**GO predictions only**

```sh
./farmer predict --fasta query.fasta --structure query.cif --go-only --output runs/go
```

**GO predictions and a function report**

```sh
./farmer predict --fasta query.fasta --structure query.cif --report --output runs/query
```

| File relative to `--output` | Contents |
| --- | --- |
| `prediction/go_level_ranked_predictions.tsv` | GO terms, ranks and Jev scores by aspect |
| `report/function_prediction_report.html` | Functional interpretation and supporting evidence |

## Self-improvement

[Run self-improvement](docs/self-improvement.md) to refine the prediction workflow using your own training and validation sets.

## Repository structure

```text
FARMER/
├── farmer          Command-line entry point
├── farmer-agent    Self-improvement worker launcher
├── configs/        Prediction and self-improvement settings
├── python/         Retrieval and evidence preparation
├── src/            Evidence integration and workflow control
│   ├── reporting/  Function report generation
│   └── outer/      Self-improvement controller
├── scripts/        Installation and workflow commands
├── evaluator/      Self-improvement evaluation
├── schemas/        Data and evaluator schemas
├── resources/      Ontology and resource manifests
├── assets/         Figures and report assets
├── skills/         Report-generation instructions
├── tests/          Automated tests
├── licenses/       Third-party license documents
└── docs/           Installation and usage guides
```

## License

FARMER’s source code is released under the MIT License.

**Built with ESM.** The precomputed ESMC embeddings in the T0 reference database are provided for non-commercial research. See [third-party notices and citations](THIRD_PARTY_NOTICES.md).
