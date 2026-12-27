# Self-improvement

FARMER refines evidence selection and GO term ranking based on training errors. Agents plan, implement and verify each revision, consulting the literature as needed. The default objective is to maximise **mean Fmax** across the three GO aspects on a fixed validation set.

## Prepare your data

Both training and validation sets need GO annotations covering molecular function, biological process and cellular component. The sets must not share protein IDs, sequences or files.

Prepare a data directory outside the repository (here, `../data/`).

| Path | Contents |
| --- | --- |
| [`split.json`](../configs/self_improvement/split.example.json) | Paths to the training and validation sets |
| `training/`, `validation/` | A `proteins.json` file in each directory links protein IDs to FASTA files, optional structures and GO labels in `gold/` |
| `evaluation/` | Matching FARMER benchmark files for the built-in evaluator |

For custom scoring, use `--split` and `--evaluator-command` with an evaluator that follows the [output schema](../schemas/self_improvement_evaluator_result.schema.json).

## Run self-improvement

[Install FARMER](standard.md) and configure Jev in `configs/farmer.local.json`. The agents run `gpt-6.1-sol` through the Codex CLI. Sign in with an account that has access to this model.

FARMER saves each revision as a local commit using your Git identity (`user.name` and `user.email`).

Run from a clean checkout and choose a new output directory outside the repository.

```sh
./farmer improve prepare --data ../data --out ../study-01
./farmer improve start --profile ../study-01/profile.json
```

`prepare` checks the split and retrieves evidence. By default, `start` evaluates the initial workflow and up to two revisions. Use `--max-iterations` with `prepare` to set the total number of evaluations.

The agents receive per-protein training feedback and aggregate validation scores. Use a sandbox or OS permissions to protect validation labels and credentials.

## Progress and results

```sh
./farmer improve status --campaign-dir ../study-01/run/campaign
```

The summary shows the best validation score and its Git commit. To resume a run marked `running`, repeat `start` after the previous process exits.

---

[FARMER datasets on Hugging Face](https://huggingface.co/datasets/zzrddq123/FARMER-Reference-Database)
