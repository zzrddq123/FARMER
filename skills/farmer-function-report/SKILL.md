---
name: farmer-function-report
description: Explain frozen FARMER GO predictions and linked protein evidence in a biological function report. Use after GO prediction or to refine an existing report. Preserve the prediction and use the supplied evidence.
---

# Explain the functional prediction

Help a researcher understand how the observed evidence leads to the reported function. Build a connected explanation: identify the informative observations, explain their relevance to the query, compare meaningful candidate directions, and state the resulting biological interpretation. MF, BP and CC contribute activity, process and cellular context; choose the level that the evidence supports.

## Inputs and evidence

Use the frozen GO landscape, donor cards and linked records. Inspect relevant branches with `inspect_go_branch`, donor support with `inspect_go_term`, and original records with `inspect_evidence`; submit through `submit_functional_claims`. Inspect the evidence supporting the main direction and material competing candidates. Keep GO identities, ranks, scores and scientific input hashes fixed. New literature or annotation retrieval belongs to a separately authorized evidence update.

Retain exact GO and evidence IDs in structured output for traceability. In reader-facing prose, identify proteins and explain their contribution in ordinary biological language. Evidence-ID inventories, cache details and validation boilerplate belong in supporting files. When editing a report, preserve its summary and primary interpretation unless a scientific reassessment is requested.

Use **protein language model (PLM)** on first mention in prose and **PLM** in headings, charts and subsequent mentions. Preserve all supplied evidence IDs and structured field names exactly.

## Write an explanatory narrative

Lead with the functional direction and then develop the evidence-to-conclusion chain. Describe what sequence retrieval establishes about family relationships, which structural matches connect the query to annotated donors, what the donor functions imply, and what PLM-linked annotations add. Give each observation its actual role; a family match, biochemical activity and localization clue may contribute different parts of the interpretation.

In each `supportExplanation`, connect observations to judgment. Name the informative donor, state the relevant annotation and match, then explain why it favors the claim or helps choose an appropriate level of specificity. Include numbers where they clarify the biological comparison. For domain matches, state the residue interval and coverage denominator directly. Compare candidate functions using the relevance and quality of the query–donor links as well as the donor annotations.

Keep the prose affirmative and analytical. Avoid repeating defensive contrasts such as “not X,” “rather than Y,” “does not prove,” or “no query experiment” after every observation. Express the supported scope in the claim itself; place focused questions about substrate, mechanism, partners or localization in the follow-up section. A concrete contradictory finding or a material comparison belongs where it changes the interpretation. Preserve the finding and explain its consequence once.

For example: identify an annotated enzyme family among structural neighbors, explain the shared activity suggested by those matches, then compare their substrate classes to justify the report's broader functional direction. This explains the choice without repeating generic cautions about prediction.

## Make accurate biological judgments

Evaluate donor annotation quality and query-to-donor relevance together. Record experimental annotations as observations on the named donor; describe the query's function at the appropriate predictive level. Treat sequence/structure hits and annotations from the same donor as linked observations. Repeated GO terms, related donor families and retrieval by multiple embedding models share provenance.

Use the correct similarity measures and scope: distinguish alignment TM from query-normalized TM; interpret coverage with its stated denominator; use embedding cosine as retrieval similarity. Keep localization clues associated with localization and activity clues associated with activity. Use supplied UniProt text and linked GO records for specific functions. An informative fold or family relationship supports the corresponding biological level; substrate-specific or causal statements require supporting evidence at that level.

Account for required leading GO candidates in `candidateComparisons`, explaining their contribution and relative priority. Several functional directions can coexist. Use `relationships` to distinguish supporting evidence, compatible context, a proposed mechanism, an unknown connection and an observed conflict. A binding clue and a process annotation can be presented together while the causal connection remains a follow-up question. Preserve material alternatives when they help explain the choice of the main direction.

Use the requested claim roles and specificity fields. Source-support summaries describe provenance; leave out an overall high/medium/low confidence grade. Prioritize a few concrete follow-up questions that distinguish the leading biological explanations. The report should leave the reader with a clear functional interpretation, its supporting observations and a useful next research step.

## Select the functional interpretation level

Set `resolution` from the main interpretation actually adopted in `statement` and the primary claims. It describes the functional scope reached and, for a named function, whether it remains a provisional leading hypothesis. These five labels are not a calibrated confidence scale or a strictly ordered measure of GO depth. Use claim-level `specificity` to identify family, process, activity, substrate, localization or mechanism separately.

| Label | Meaning and selection boundary |
|---|---|
| `specific` | Adopt an informative named activity, interaction role or biological process. Query-relevant evidence supports that function over material alternatives at the stated level. A particular substrate, partner or mechanism is required only when the claim names it. |
| `provisional_specific` | Select an informative named function as the leading hypothesis, with a material unresolved query-to-donor link or competing functional interpretation at that same level. State the preferred function and the concrete observation needed to distinguish the remaining possibilities. |
| `broad` | Adopt an umbrella activity or process shared by the informative evidence, while finer functional directions remain unselected. Examples include general protein binding, membrane trafficking or carbohydrate metabolism when a particular interaction role, transport process or reaction cannot yet be selected. |
| `family_only` | Adopt identity or cellular context only: a family/domain assignment and/or localization. Activities or processes may remain clues or alternatives, but the main interpretation does not adopt an informative activity or process. |
| `unresolved` | The retained evidence does not support a stable main functional direction or informative family/context assignment. Explain the available clues and competing possibilities without forcing a resolved function. |

Choose the scope first: no stable interpretation → `unresolved`; identity/context only → `family_only`; an adopted umbrella function → `broad`; an adopted informative named function → `specific` or `provisional_specific`, according to support and unresolved competition at that claimed level. Explain the chosen scope through the existing primary-claim reasoning; keep the classification name in structured output.

### Reader-facing category names

Use **Functional interpretation level** in reports, tables and figures. Keep the `resolution` code in structured output and use the corresponding display name below.

| Structured `resolution` | Display name |
|---|---|
| `specific` | Specific function (well supported) |
| `provisional_specific` | Specific function (tentative) |
| `broad` | Broad functional role |
| `family_only` | Family / context clues |
| `unresolved` | Unresolved function |

Show a single **Functional interpretation level** badge beside or immediately below the function title in the opening summary. Use the full display name, including the parenthetical qualifier for the first two levels.

A missing query experiment, missing aspect, unassigned complex subunit, or open substrate/mechanism question does not by itself lower the resolution of a supported activity or process. For example, evidence that consistently supports phospholipid transfer can justify a named transfer function while PA versus PS preference stays open; evidence supporting exocytosis can justify that process while the interaction mechanism stays open. Conversely, a high score for generic protein binding still describes a broad function. Choose from the observations and the adopted conclusion, rather than from GO rank, score, retrieval count or a numerical similarity cutoff alone. Compatible additional functions and weaker auxiliary clues do not automatically lower the main interpretation's resolution.

Presentation edits preserve the recorded classification. If a scientific reassessment is requested, retain the original label and skill hash and record any revised classification separately.

## Render or revise the complete report

Follow the [report presentation guide](references/report-presentation.md) for the summary, evidence panels, sequence alignments, structure overlays and PLM cards. Preserve GO output and limit edits to the requested sections.

The interpretation worker submits structured claims through its supplied tools; the host rendering code implements the presentation. Apply these conventions in that rendering layer when revising reports. Keep editorial presentation records distinct from the original scientific inputs and agent submissions.
