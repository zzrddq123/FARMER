"""Local embedding worker. Each model runs in an isolated environment."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=["esm2", "esmc", "protrek"], required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--device", default="cpu")
    args = parser.parse_args()
    root, output = args.root.resolve(), args.output.resolve()
    sequences = json.loads(args.input.read_text())
    if not sequences or any(not s or set(s) - set("ACDEFGHIKLMNPQRSTVWYXBZUO") for s in sequences):
        raise ValueError("Expected nonempty amino-acid sequences")
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    import numpy as np
    import torch

    if args.model == "esm2":
        from transformers import AutoTokenizer, EsmModel

        weights = root / "models/esm2_t33_650M_UR50D_t0"
        tokenizer = AutoTokenizer.from_pretrained(weights, local_files_only=True)
        # The checkpoint supplies residue states. The separate CLS pooler is unused.
        model = EsmModel.from_pretrained(weights, local_files_only=True, add_pooling_layer=False).eval().to(args.device)

        def embed(sequence):
            tokens = tokenizer(sequence, return_tensors="pt").to(args.device)
            return model(**tokens).last_hidden_state[:, 1:-1].float().mean(1)

    elif args.model == "esmc":
        from esm.models.esmc import ESMC
        from esm.sdk.api import ESMProtein, LogitsConfig
        from esm.tokenization import get_esmc_model_tokenizers

        model = ESMC(d_model=1152, n_heads=18, n_layers=36, tokenizer=get_esmc_model_tokenizers(),
                     use_flash_attn=False).eval()
        checkpoint = root / "models/esmc-600m-2024-12-t0/data/weights/esmc_600m_2024_12_v0.pth"
        model.load_state_dict(torch.load(checkpoint, map_location="cpu", weights_only=True), strict=True)
        model.to(device=args.device, dtype=torch.bfloat16)

        def embed(sequence):
            encoded = model.encode(ESMProtein(sequence=sequence))
            logits = model.logits(encoded, LogitsConfig(sequence=False, return_embeddings=True))
            return logits.embeddings[:, 1:-1].float().mean(1)

    else:
        source = root / "src/ProTrek-t0"
        os.chdir(source)
        sys.path.insert(0, str(source))
        from model.ProTrek.protrek_trimodal_model import ProTrekTrimodalModel

        weights = root / "models/ProTrek_650M_t0"
        model = ProTrekTrimodalModel(
            protein_config=str(weights / "esm2_t33_650M_UR50D"),
            text_config=str(weights / "BiomedNLP-PubMedBERT-base-uncased-abstract-fulltext"),
            structure_config=str(weights / "foldseek_t30_150M"),
            load_protein_pretrained=False, load_text_pretrained=False,
        )
        # Map the checkpoint so the CPU worker need not hold a second copy in RAM.
        state = torch.load(weights / "ProTrek_650M.pt", map_location="cpu", weights_only=True, mmap=True)
        model.load_weights(model.model, state["model"])
        del state
        model.eval().to(args.device)

        def embed(sequence):
            return model.get_protein_repr([sequence], batch_size=1).float()

    rows = []
    with torch.inference_mode():
        for sequence in sequences:
            chunks = [sequence[i:i + 1022] for i in range(0, len(sequence), 1022)]
            vector = sum(embed(s) * len(s) for s in chunks) / len(sequence)
            vector = torch.nn.functional.normalize(vector, dim=-1)
            width = {"esm2": 1280, "esmc": 1152, "protrek": 1024}[args.model]
            if vector.shape != (1, width) or not torch.isfinite(vector).all() or abs(vector.norm().item() - 1) > 1e-5:
                raise ValueError(f"Invalid {args.model} embedding. Expected a finite unit vector of width {width}")
            rows.append(vector.cpu().numpy()[0])
    np.save(output, np.stack(rows).astype("float32"), allow_pickle=False)


if __name__ == "__main__":
    main()
