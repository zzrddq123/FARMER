# Credits and citations

The [MIT License](LICENSE) covers FARMER’s original code. Third-party software, models, data and services retain their own terms. Please cite the resources used in your study.

## Benchmark and evaluation

FARMER follows [CAFA](https://doi.org/10.1186/s13059-019-1835-8) and LAFA in evaluating newly acquired GO annotations.

- **[LAFA](https://functionbench.net/)** provides the September 2025 [reference annotations](https://huggingface.co/datasets/anphan0828/lafa) and the frozen T0 information accretion weights used for evaluation. Cite [Phan et al., 2026](https://doi.org/10.1093/bioadv/vbag221).
- **[CAFA-evaluator](https://github.com/BioComputingUP/CAFA-evaluator)** informs the scoring conventions. Cite [Piovesan et al., 2024](https://doi.org/10.1093/bioadv/vbae043). FARMER neither bundles nor invokes the GPL-3.0 package.

## Search and domain tools

Setup downloads these tools from their original distributors.

| Software | Contribution and citation | Upstream terms |
| --- | --- | --- |
| [NCBI BLAST+](https://blast.ncbi.nlm.nih.gov/) | Sequence search and identifier mapping. [Camacho et al., 2009](https://doi.org/10.1186/1471-2105-10-421) | NCBI public-domain notice in the distribution. Database terms apply separately. |
| [Foldseek](https://github.com/steineggerlab/foldseek) | Structure search. [van Kempen et al.](https://doi.org/10.1038/s41587-023-01773-0) | GPL-3.0 |
| [Merizo](https://github.com/psipred/Merizo) | Domain segmentation. [Lau et al., 2023](https://doi.org/10.1038/s41467-023-43934-4) | GPL-3.0 |
| [Chainsaw](https://github.com/JudeWells/chainsaw) | Domain segmentation. [Wells et al., 2024](https://doi.org/10.1093/bioinformatics/btae296) | MIT for the main code. See the separate component terms below. |

Chainsaw uses **STRIDE** ([Frishman and Argos, 1995](https://doi.org/10.1002/prot.340230412)) and **NSC** ([Eisenhaber and Argos, 1993](https://doi.org/10.1002/jcc.540141103), [Eisenhaber et al., 1995](https://doi.org/10.1002/jcc.540160303)). Obtain these components from the distributor. See `doc/stride.doc` and `nsc.h` in the [upstream archive](https://github.com/JudeWells/chainsaw/blob/9ced6e6d04043b0f2c50afa4527013997e305d4d/stride/stride.tgz) for academic and commercial use, citation and redistribution terms.

## Protein language models and inference

**Built with ESM.** The T0 database includes precomputed ESMC embeddings for non-commercial research under the [EvolutionaryScale Cambrian Non-Commercial License Agreement](https://www.evolutionaryscale.ai/policies/cambrian-non-commercial-license-agreement). The installer places a [copy of the agreement](licenses/ESMC-Non-Commercial-Agreement.html) in `resources/databases/licenses/`.

| Model or service | Source and use |
| --- | --- |
| [ESM-2 650M](https://github.com/facebookresearch/esm#pre-trained-models) | Meta AI, [Lin et al., 2023](https://doi.org/10.1126/science.ade2574). FARMER downloads [esm2_t33_650M_UR50D](https://huggingface.co/biohub/esm2_t33_650M_UR50D/tree/08e4846e537177426273712802403f7ba8261b6c) from Biohub on Hugging Face. |
| [ESM Cambrian 600M](https://huggingface.co/biohub/esmc-600m-2024-12/tree/e4d83bc7e10fd55c92e598e545f4a76bf04a6e5c) | For query proteins, FARMER uses [Biohub’s MIT-licensed release](https://biohub.org/blog/esm-cambrian-unsupervised-learning/) of the December 2024 checkpoint. See [Candido et al., 2026](https://doi.org/10.64898/2026.06.03.729735) and the [component notices](https://github.com/Biohub/esm/blob/main/THIRD_PARTY_NOTICE.md). |
| [ProTrek](https://github.com/westlake-repl/ProTrek) | Protein embeddings. [Su et al., 2025](https://doi.org/10.1038/s41587-025-02836-0). See the MIT-licensed [650M model](https://huggingface.co/westlake-repl/ProTrek_650M). |
| [Jev by TypeSafe AI](https://typesafe.ai/blog/introducing-system-one-models-and-jev) | Decision model for ranking candidate GO terms. See the [service terms](https://typesafe.ai/terms). |
| [Pi coding agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) and [Codex CLI](https://github.com/openai/codex) | FARMER coordinates the agents and uses the Pi SDK to define tools and load prompts. The Codex CLI provides model access for self-improvement and optional report generation. |

## Reference data

- **UniProt Consortium and EMBL-EBI GOA.** Swiss-Prot 2025_03 supplies reviewed sequences and functional descriptions. [UniProt-GOA](https://www.ebi.ac.uk/GOA/) supplies GO associations from 2025-09-04. The database identifies the subset included in the September 2025 LAFA annotations. Follow the [UniProt license](https://www.uniprot.org/help/license) and credit [annotation contributors](https://geneontology.org/docs/annotation-contributors/).
- **Gene Ontology Consortium.** The bundled [GO release](https://doi.org/10.5281/zenodo.16423886) of 2025-07-22 and its `full` and `empty` JSON snapshots retain [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). See the [GO citation policy](https://geneontology.org/docs/go-citation-policy/), [Ashburner et al., 2000](https://doi.org/10.1038/75556) and the [2026 knowledgebase update](https://doi.org/10.1093/nar/gkaf1292).
- **AlphaFold DB and wwPDB.** Structure indexes derive from [AlphaFold DB Swiss-Prot v5](https://alphafold.ebi.ac.uk/) (Google DeepMind and EMBL-EBI, CC BY 4.0) and PDB100 250101. See the [wwPDB data policy](https://www.wwpdb.org/about/usage-policies) and credit the depositors of the structures used in your analysis.
- **SimpleFold.** The example structure is a [SimpleFold prediction](https://machinelearning.apple.com/research/simplefold) converted from mmCIF to PDB. See the [model terms](https://github.com/apple-aiml-research/ml-simplefold/blob/simplefold1/LICENSE_MODEL).

## Report viewer

The report embeds **[3Dmol.js](https://3dmol.org/)** 2.5.5 by the University of Pittsburgh and contributors. Cite [Rego and Koes, 2015](https://doi.org/10.1093/bioinformatics/btu829). Retain the [BSD-3-Clause and component licenses](assets/3Dmol.LICENSE.txt) and [build notices](assets/3Dmol-min.js.LICENSE.txt).
