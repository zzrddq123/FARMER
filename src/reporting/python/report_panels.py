"""Self-contained structure panels, derived only from saved hit correspondences."""
import base64
from contextlib import ExitStack
from html import escape
import io
import json
import re
import shutil

from report_geometry import prepare_overlay, sha
from report_regions import region_view


def with_alignment(hit, locked, inputs):
    if "query_aligned" in hit:
        return hit
    companion = locked / "structure_alignments.json"
    if not companion.is_file():
        raise ValueError("No saved Foldseek residue alignment for this hit")
    if sha(companion) != inputs.get("alignmentSha256"):
        raise ValueError("Display alignment checksum mismatch")
    doc = json.loads(companion.read_text())
    if doc.get("schema") != "farmer.structure-alignments.v1" or doc.get("bundleSha256") != sha(locked / "evidence_bundle.json"):
        raise ValueError("Display alignment belongs to a different bundle")
    fields = doc["hits"].get(hit["evidence_id"])
    if not fields or set(fields) != {"query_start", "query_end", "target_start", "target_end", "query_aligned", "target_aligned"}:
        raise ValueError("Missing or invalid Foldseek display alignment")
    return {**hit, **fields}


def preview_browser(stack):
    from playwright.sync_api import sync_playwright
    pw = stack.enter_context(sync_playwright())
    browser = pw.chromium.launch(headless=True, args=[
        "--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    ])
    stack.callback(browser.close)
    return browser


def snapshot(browser, project, data):
    """Use exactly the offline viewer's draw function and require both colors."""
    from PIL import Image
    import numpy as np
    page = browser.new_page(viewport={"width": 800, "height": 500}, offline=True)
    try:
        page.set_content('<body style="margin:0"><div id="stage" style="position:relative;width:800px;height:500px"></div></body>')
        page.add_script_tag(path=project / "assets/3Dmol.min.js")
        page.add_script_tag(path=project / "assets/function-report/hit_viewer.js")
        page.evaluate("d => { window.preview = createHitRibbon(document.getElementById('stage'), d); }", data)
        png = page.locator("#stage").screenshot()
    finally:
        page.close()
    red, green, blue = np.asarray(Image.open(io.BytesIO(png)).convert("RGB"), dtype=np.int16).transpose(2, 0, 1)
    if not ((blue > red + 55) & (blue > green + 20)).any() or not ((red > blue + 55) & (red > green + 30)).any():
        raise ValueError("Both ribbons must be visible in the static preview")
    return png


def panel_html(hit, label, region, data, png):
    eid, target = escape(hit["evidence_id"]), escape(hit["target"])
    header = f'{region}<h3>{escape(label)}</h3><p class="hit-ribbon-meta">{eid} · {target}</p>'
    if not data:
        return (f'<div class="hit-ribbon" data-evidence-id="{eid}">{header}'
                '<p class="metrics-only-notice">No verified coordinate overlay is available for this alignment.</p></div>')
    preview = (f'<img class="hit-ribbon-preview" alt="Query in blue and donor in red" '
               f'src="data:image/png;base64,{base64.b64encode(png).decode()}">') if png else (
                   '<p class="hit-preview-unavailable">Static preview unavailable. Interactive viewing requires WebGL.</p>')
    payload = json.dumps(data, separators=(",", ":")).replace("<", "\\u003c")
    return f'''<div class="hit-ribbon" data-coordinates data-evidence-id="{eid}">{header}
      <div class="hit-ribbon-stage">{preview}<div class="hit-ribbon-live"></div></div>
      <div class="hit-ribbon-legend"><span>Query · blue</span><span>Donor · red</span><span>Unmatched context · translucent</span></div>
      <div class="hit-ribbon-controls" hidden><button type="button" data-hit-reset>Reset view</button>
        <select data-hit-mode aria-label="Structure display"><option value="overlay">Overlay</option>
        <option value="query">Query only</option><option value="hit">Donor only</option></select>
        <label><input type="checkbox" data-hit-context checked> Unmatched context</label>
        <span>Drag to rotate · scroll to zoom</span></div>
      <script type="application/json" data-hit-structure>{payload}</script></div>'''


def render_panels(report, project, out, bundle, inputs, query, selection, overview, problems):
    ids = inputs.get("structureHitIds", [])
    hits = {hit["evidence_id"]: hit for hit in bundle.get("structure_hits", [])}
    names = {a["accession"]: a.get("protein_name") for a in bundle.get("uniprot_annotations", [])}
    if len(ids) != len(set(ids)) or any(eid not in hits for eid in ids):
        raise ValueError("Unknown or duplicate display hit")
    assets = out / "structure_assets"
    lead = selection["audit"]["structureEvidenceId"]
    sources = {}
    if overview:
        sources[hits[lead]["target"]] = assets
    records, panels = [], {}
    browser = None
    with ExitStack() as stack:
        for index, eid in enumerate(ids):
            hit = hits[eid]
            target = hit["target"]
            dest = assets if eid == lead else assets / "details" / str(index + 1)
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "detail_preview.png").unlink(missing_ok=True)
            label = names.get(hit.get("annotation_accession") or hit.get("accession")) or hit.get("accession") or target
            data, png, region = None, None, ""
            def problem(stage, exc):
                problems.append({"stage": stage, "evidenceId": eid, "reason": str(exc)[:400]})
            try:
                aligned = with_alignment(hit, out / "locked_jev", inputs)
                region = region_view(aligned, bundle)
                if query and eid == lead:
                    data = overview
                elif query:
                    # Reuse an exact donor file, never another hit's alignment or transform.
                    if target in sources and re.fullmatch(r"AF-[A-Z0-9-]+-F\d+-model_v\d+", target):
                        for suffix in (".pdb", ".source.json"):
                            src = sources[target] / (target + suffix)
                            if src.is_file():
                                shutil.copyfile(src, dest / src.name)
                    data = prepare_overlay(aligned, bundle, query, dest)
                    sources[target] = dest
                if data:
                    region_view(aligned, bundle, data)
            except Exception as exc:
                data = None
                problem("detail_alignment", exc)
            if data:
                try:
                    if browser is None:
                        browser = preview_browser(stack)
                    png = snapshot(browser, project, data)
                except Exception as exc:
                    problem("detail_preview", exc)
            record = {"evidenceId": eid, "target": target, "label": label, "database": hit.get("reference_database"),
                      "regionAvailable": bool(region), "coordinatesEmbedded": bool(data), "superposed": bool(data),
                      "previewAvailable": bool(png)}
            if data:
                path = dest / "ribbon_manifest.json"
                record.update(geometryManifest=str(path.relative_to(out)), geometrySha256=sha(path),
                              structurePath=str((dest / "hit_full_atoms.pdb").relative_to(out)))
            if png:
                path = dest / "detail_preview.png"
                path.write_bytes(png)
                record.update(previewSha256=sha(path))
            records.append(record)
            panels[str(index)] = panel_html(hit, label, region, data, png)
    # Only replace server-generated slots, leaving the title, summary and GO table intact.
    slots = re.compile(r"(<!--frozen-hit-(\d+)-->).*?(<!--/frozen-hit-\2-->)", re.S)
    report = slots.sub(lambda m: m[1] + panels.pop(m[2]) + m[3], report)
    if panels:
        raise ValueError("Missing structure panel in report")
    return report, records
