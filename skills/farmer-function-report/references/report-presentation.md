# FARMER function report presentation

Use this guide when creating or editing complete reports. Locate the renderer and its input files through the report manifest. Keep the evidence, GO predictions and recorded interpretation level fixed during presentation edits.

## Opening and section order

- Lead with the function title and a compact **Functional interpretation level** badge beside or below it. Use the display name for the recorded `resolution` from [the five-level rubric](../SKILL.md#reader-facing-category-names). Keep the code in structured output. Omit an overall confidence grade.
- Follow with a concise **Function and evidence** summary and the ranked GO predictions.
- Use one initially collapsed **Detailed evidence and functional interpretation** section. Order its contents as **Sequence Evidence → Structure Evidence → PLM Evidence → Functional interpretation**.
- Explain how the observations support the interpretation. Put candidate comparisons in an expandable section and show at most three distinct follow-up questions. Keep the full list in the structured output. Keep exact evidence citations in the structured files.

## Sequence alignments

Place long residue alignments in a vertically scrollable region up to approximately 340 px high. The heading and match/gap legend scroll with the residue rows. Preserve the entire alignment and allow horizontal scrolling where needed.

## Structural evidence

- Show a query–hit residue map above each superposition. Derive matched intervals from the frozen gapped alignment. Map domain positions back to the full query and preserve gaps between discontinuous intervals.
- Use blue for the query (`#006AD4`), red for the donor (`#E54236`) and translucent gray for unmatched context. Use ribbon cartoons without atom lines, bonds or sticks.
- Use donor coordinates that reproduce the frozen residue sequence and geometry. Include backbone atoms of modified residues when the mapping requires them. Check that both ribbons are visible in the rendered view.
- Start with up to eight structural hits. Append every other alignment cited in the summary to the same browser. Compare evidence IDs because a full chain and a domain can share a donor. Keep the original provenance and use the same card format for every hit.
- Show alignment TM-score, structural-match probability and query or segment coverage in each hit card. Identify the coverage denominator, use scientific notation for small E-values and avoid repeating the statistics below the viewer.
- Use the same frozen geometry for the embedded static preview and the interactive view. Offer overlay, query only, donor only, context and reset controls. When a backbone cannot be verified, keep the metrics and any validated residue map, explain the missing view and record the limitation in the display manifest. Never substitute another structure or run a new search to draw it.

## PLM evidence

Use **PLM Evidence** for the section heading and **PLM donor similarity** for the donor panel.

Sort merged donors by descending cosine similarity. Show donors with GO links when any are available. If none have GO links, show the nearest donors. Display at most 20 cards. By default, each model retrieves up to 20 neighbors, so the merged evidence can contain more than 20 donors. Apply the display limit only to the report.

Show four cards initially and let readers expand the rest. Use two columns on wide screens and one on narrow screens. Keep the name, accession and cosine score together. Group the models and the MF, BP and CC counts below them. Aim for approximately 110 px per short-name card. Preserve donor identities, scores and annotations.

## Check the rendered report

- Verify that the GO terms, scores, ranks and classification match the structured output. Keep the original model submission and any editorial revisions separate.
- Check section order, scrolling, card expansion, donor labels and visible blue and red ribbons. Test the static preview without JavaScript and open the report offline. Check that each viewer has usable width on mobile screens. Compare the displayed hits with `report_display.json`.
- Run `python3 tests/reporting/check_presentation.py REPORT_DIR` for a completed report. Add `--require-all-ribbons` when coordinates are available for every displayed hit.
- Use self-contained HTML for offline viewing. Exclude caches, intermediate databases and external symlinks from report collections.
