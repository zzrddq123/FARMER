# Function reports

FARMER summarises the evidence for up to ten top-ranked Gene Ontology (GO) terms per aspect. The terms, ranks and scores stay fixed during report generation.

## Choose a language model

Set `report.modelId` and `report.transport` in `configs/farmer.local.json`. For either API, enter the full HTTPS endpoint in `report.apiUrl` and the key in `report.apiKey`.

| Transport | Model access |
| --- | --- |
| `responses` (default) | Responses API with strict JSON Schema support. |
| `chat-completions` | Chat Completions API with JSON object support. |
| `codex` | Sign in to the Codex CLI with access to the selected model. |

For `responses`, set `report.reasoningEffort` to `omit` if the model does not accept reasoning parameters.

## Predict and report in one step

```sh
./farmer predict --fasta query.fasta --structure query.cif --report --output runs/query
```

Set `report.enabled` to `true` to generate reports by default. The `--go-only` and `--report` flags override this setting for one prediction.

`runs/query/report/function_prediction_report.html` contains the interpretation, its [five-level classification](../skills/farmer-function-report/SKILL.md#reader-facing-category-names) and supporting evidence. If there are no GO candidates, FARMER writes a `no_candidates` report without calling the language model.

FARMER colours the query structure by pLDDT using local ModelCIF scores or the B-factor column of recognised prediction files. If your PDB lacks a source label and stores pLDDT in that column, add `--plddt-from-b-factor`.

Share the self-contained HTML file. The report directory also contains Markdown and JSON files and may include model requests and responses.
