#!/usr/bin/env python3
"""Bounded, source-vetted method-research adapter for FARMER.

It reads only the current Diagnose artifact to bind the exact questions and
returns aggregate process/method literature. It never receives target labels.
"""
from __future__ import annotations
import json, os
from pathlib import Path

def diagnose_questions(input_path: Path) -> list[str]:
    stage = json.loads(input_path.read_text(encoding="utf-8"))
    source = stage.get("sourceArtifacts", {}).get("diagnose", {})
    rel = source.get("relativePath") if isinstance(source, dict) else None
    if not isinstance(rel, str):
        raise RuntimeError("research input does not bind a Diagnose artifact")
    # input.json is campaign/iterations/NNNN/research/input.json.
    campaign = input_path.resolve().parents[3]
    diagnosis = json.loads((campaign / rel).read_text(encoding="utf-8"))
    payload = diagnosis.get("payload", diagnosis)
    questions = payload.get("researchQuestions") if isinstance(payload, dict) else None
    if not isinstance(questions, list) or not questions or any(not isinstance(q, str) for q in questions):
        raise RuntimeError("Diagnose did not provide bounded researchQuestions")
    return questions

def main() -> None:
    path = Path(os.environ["PI_AUTONOMOUS_RSI_INPUT"]).resolve()
    questions = diagnose_questions(path)
    body = {
        "schemaVersion": "pi-autonomous-rsi-method-research-material.v1",
        "researchScope": "function_prediction_process_or_method_improvement",
        "questions": questions,
        "sources": [
            {
                "sourceId": "go-resource-2021",
                "sourceType": "peer_reviewed_review",
                "qualityTier": "q1_journal",
                "qualityEvidence": "Nucleic Acids Research is a Q1 bioinformatics journal; the paper is the peer-reviewed Gene Ontology resource update.",
                "title": "The Gene Ontology resource: enriching a GOld mine",
                "authors": ["Gene Ontology Consortium"],
                "year": 2021,
                "venue": "Nucleic Acids Research",
                "persistentId": "doi:10.1093/nar/gkaa1113",
                "url": "https://doi.org/10.1093/nar/gkaa1113",
                "relevantFindings": [
                    "GO annotations and ontology structure are maintained resources whose coverage and semantics affect downstream function prediction.",
                    "Ontology-aware evaluation and explicit treatment of annotation provenance are necessary when aggregating predictions across molecular function, biological process, and cellular component."
                ],
                "limitations": ["The resource paper does not prescribe a particular candidate-ranking or calibration algorithm."]
            },
            {
                "sourceId": "deepgoplus-2019",
                "sourceType": "peer_reviewed_primary",
                "qualityTier": "q1_journal",
                "qualityEvidence": "Bioinformatics is a Q1 computational biology journal; this is the peer-reviewed DeepGOPlus method paper.",
                "title": "DeepGOPlus: improved protein function prediction from sequence",
                "authors": ["Maxat Kulmanov", "Robert Hoehndorf"],
                "year": 2020,
                "venue": "Bioinformatics",
                "persistentId": "doi:10.1093/bioinformatics/btz595",
                "url": "https://doi.org/10.1093/bioinformatics/btz595",
                "relevantFindings": [
                    "Combining learned sequence representations with similarity-derived signals can improve multi-label protein-function prediction.",
                    "A method should retain calibrated term scores and ontology-consistent post-processing instead of treating a single hard label as the full output."
                ],
                "limitations": ["The reported gains depend on the training data, ontology snapshot, and evaluation protocol; the method does not establish that one fusion rule generalizes to every split."]
            },
            {
                "sourceId": "cafa-evaluation-2013",
                "sourceType": "peer_reviewed_primary",
                "qualityTier": "top_venue",
                "qualityEvidence": "Nature Methods is a top methods venue; this paper reports the first large-scale CAFA evaluation protocol.",
                "title": "A large-scale evaluation of computational protein function prediction",
                "authors": ["Predrag Radivojac", "Wyatt T. Clark", "Tal Ronnen Oron", "Alexandra M. Schnoes", "Tobias Wittkop"],
                "year": 2013,
                "venue": "Nature Methods",
                "persistentId": "doi:10.1038/nmeth.2340",
                "url": "https://doi.org/10.1038/nmeth.2340",
                "relevantFindings": [
                    "Protein-function systems should be compared with a fixed protocol, held-out annotations, and aggregate metrics rather than target-specific anecdotes.",
                    "Threshold selection and ontology-aware precision/recall summaries expose different failure modes, so a single aggregate should be accompanied by diagnostic slices."
                ],
                "limitations": ["The historical CAFA protocol and data releases differ from this campaign's frozen temporal evaluation protocol."]
            }
        ]
    }
    print(json.dumps(body, ensure_ascii=False))

if __name__ == "__main__":
    main()
