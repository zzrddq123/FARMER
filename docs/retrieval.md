# Evidence retrieval

## Build a bundle

Provide a single protein sequence in FASTA format. Include a matching PDB or mmCIF file for structural retrieval.

```sh
./farmer evidence --fasta query.fasta --structure query.cif --out runs/protein
```

BLASTP searches Swiss-Prot. The protein language models (PLMs) ESM-2, ESM Cambrian (ESMC) and ProTrek retrieve neighbours by embedding similarity. With `--structure`, Foldseek searches AlphaFold DB and PDB100 using the full chain and domains identified by Merizo and Chainsaw.

`runs/protein/evidence/evidence_bundle.json` links candidate Gene Ontology (GO) terms to reference proteins and the searches that retrieved them. [Self-improvement](self-improvement.md) keeps this evidence fixed across iterations.

## Rank GO terms from a bundle

`./farmer rank` and `./farmer predict` share the Jev settings in `configs/farmer.local.json`.

```sh
./farmer rank --evidence-bundle runs/protein/evidence/evidence_bundle.json --output runs/ranking
```

The `probability` column in `runs/ranking/go_level_ranked_predictions.tsv` gives Jev’s relative support for each term within its GO aspect. These scores are uncalibrated.

## Custom reference databases

T0 includes precomputed embeddings. For a different reference collection, supply a FASTA file with unique protein identifiers and choose a new index directory. The index builder uses all three PLMs installed by `./farmer setup`.

```sh
python3 -m pip install -r requirements-retrieval.txt
python3 python/build_plm_index.py --fasta reference.fasta --index runs/my-index
```

In `configs/farmer.local.json`, set `retrieval.paths.plm_index` to `runs/my-index`, `retrieval.paths.annotations` to the matching SQLite database and `retrieval.annotation_label` to its release name. Use the T0 annotation schema and consistent protein accessions across the FASTA file, annotations and structure mappings.
