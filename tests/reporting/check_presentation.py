"""Check a completed live report offline, with and without browser JavaScript."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def colors(png, label, mode="overlay"):
    image = Image.open(io.BytesIO(png)).convert("RGB")
    palette = image.getcolors(image.width * image.height)
    blue = sum(n for n, (r, g, b) in palette if b > r + 55 and b > g + 20)
    red = sum(n for n, (r, g, b) in palette if r > b + 55 and r > g + 30)
    require((blue > 10) == (mode != "hit") and (red > 10) == (mode != "query"),
            f"{label} {mode}: unexpected ribbon colors ({blue} blue, {red} red pixels)")


def check_static(page, display, stats):
    images = page.locator(".rd-query-preview, .rd-preview, .hit-ribbon-preview")
    require(images.evaluate_all("xs => xs.every(x => x.complete && x.naturalWidth && x.src.startsWith('data:image/'))"),
            "Missing or broken embedded image with JavaScript disabled")
    for expected, selector in ((display["queryPreviewAvailable"], ".rd-query-preview"),
                               (stats["summaryPreview"], ".rd-preview"), (display["overlayAvailable"], ".rd-viewer")):
        require(page.locator(selector).is_visible() == expected, f"{selector} disagrees with report_display.json")
    if stats["summaryPreview"]:
        colors(page.locator(".rd-preview").screenshot(), "summary preview")
    elif display["overlayAvailable"]:
        notice = page.locator("[data-rd-placeholder]")
        require(notice.is_visible() and notice.locator(".rd-metrics").is_visible() and "WebGL" in notice.inner_text(),
                "Missing summary alignment scores or viewer instructions without JavaScript")
    toggle(page.locator(".evidence-detail-fold"))
    panels = page.locator(".structure-evidence .hit-ribbon")
    require(panels.count() == stats["hits"], "Structure panel count differs from report_display.json")
    for i, row in enumerate(display["structurePanels"]):
        box, eid = panels.nth(i), row["evidenceId"]
        require(box.get_attribute("data-evidence-id") == eid, f"Unexpected structure at position {i + 1}, expected {eid}")
        preview = box.locator(".hit-ribbon-preview")
        require(preview.count() == int(row["previewAvailable"]), f"{eid}: preview count differs from manifest")
        if row["previewAvailable"]:
            require(preview.is_visible(), f"{eid}: static preview hidden when JavaScript is disabled")
            png = base64.b64decode(preview.get_attribute("src").split(",", 1)[1], validate=True)
            require(hashlib.sha256(png).hexdigest() == row["previewSha256"], f"{eid}: changed preview")
            colors(png, f"{eid} static")
            stats["previews"] += 1
        else:
            notice = ".hit-preview-unavailable" if row["coordinatesEmbedded"] else ".metrics-only-notice"
            require(box.locator(notice).is_visible(), f"{eid}: missing fallback notice")
            stats["degraded"].append(eid)


def toggle(details):
    was_open = details.get_attribute("open") is not None
    details.locator(":scope > summary").click()
    require((details.get_attribute("open") is not None) != was_open, "Disclosure did not toggle")


def check_hit(page, i, row, stats):
    eid = row["evidenceId"]
    page.locator(f"#structure-hit-tab-{i}").click()
    box = page.locator(f"#structure-hit-panel-{i} .hit-ribbon")
    require(box.is_visible() and box.get_attribute("data-evidence-id") == eid, f"{eid}: wrong active panel")
    region = box.locator(".hit-region-navigator")
    require(region.is_visible() == row["regionAvailable"], f"{eid}: interval map differs from manifest")
    if row["regionAvailable"]:
        require(region.get_attribute("data-region-evidence-id") == eid and region.locator("svg").is_visible(),
                f"{eid}: missing or misassigned interval map")
        stats["regions"] += 1
    if not row["coordinatesEmbedded"]:
        require(box.locator(".metrics-only-notice").is_visible(), f"{eid}: missing coordinate fallback")
        return
    require(row["regionAvailable"], f"{eid}: overlay without residue map")
    stage = box.locator('.hit-ribbon-stage[data-ready="true"]')
    stage.wait_for(timeout=20000)
    require(stage.locator("canvas").first.is_visible() and not stage.locator(".hit-ribbon-preview").is_visible(),
            f"{eid}: interactive canvas did not replace the preview")
    controls = box.locator(".hit-ribbon-controls")
    for mode in ("query", "hit", "overlay"):
        controls.locator("[data-hit-mode]").select_option(mode)
        colors(stage.screenshot(), eid, mode)
    context = controls.locator("[data-hit-context]")
    context.uncheck()
    context.check()
    controls.locator("[data-hit-reset]").click()
    stats["interactive"] += 1


def check_summary(page, display, stats):
    if not display["overlayAvailable"]:
        require(not page.locator(".rd-viewer, [data-rd-start]").count(), "Unexpected summary viewer without coordinates")
        return
    start = page.locator("[data-rd-start]")
    if stats["summaryPreview"]:
        require(page.locator(".rd-preview").is_visible() and start.inner_text() == "Explore 3D",
                "Summary should start with its static preview")
        start.click()
    # Without a PNG the viewer must start automatically, even without a click.
    stage = page.locator('.rd-viewer[data-ready="true"]')
    stage.wait_for(timeout=20000)
    require(stage.locator("canvas").first.is_visible() and not stage.locator(".rd-preview, [data-rd-placeholder]").is_visible(),
            "Interactive summary did not replace the static fallback")
    for mode in ("query", "hit", "overlay"):
        page.locator("[data-rd-mode]").select_option(mode)
        colors(stage.screenshot(), "summary", mode)
    context = page.locator("[data-rd-context]")
    context.uncheck()
    require(not page.evaluate("window.reportRibbonViewer.context()"), "Summary context was not hidden")
    context.check()
    for scope in ("full", "local"):
        page.locator("[data-rd-scope]").click()
        require(page.evaluate("window.reportRibbonViewer.scope()") == scope, "Summary focus did not change")
    start.click()
    stats["summaryInteractive"] = True


def check_live(page, display, claims, stats):
    check_summary(page, display, stats)
    fold = page.locator(".evidence-detail-fold")
    toggle(fold)
    sections = [".sequence-evidence", ".structure-evidence", ".plm-evidence", ".narrative-interpretation",
                ".go-predictions-card"]
    require(page.evaluate("""selectors => selectors.every((s,i) => document.querySelector(s) &&
        (!i || document.querySelector(selectors[i-1]).compareDocumentPosition(document.querySelector(s)) & 4))""",
                          sections), "Missing or misplaced evidence, interpretation or GO section")
    require(page.locator("[data-functional-resolution]").get_attribute("data-functional-resolution") == claims["resolution"],
            "Interpretation level differs from functional_claims.json")
    for i, tab in enumerate(page.locator(".sequence-evidence [data-evidence-tab]").all()):
        tab.click()
        panel = page.locator(f"#sequence-hit-panel-{i}")
        require(panel.is_visible(), f"Sequence hit {i + 1} did not open")
        figure = panel.locator(".sequence-alignment-figure")
        if figure.count():
            require(figure.evaluate("""e => {
                const h=e.querySelector('.sequence-alignment-caption'), top=h.getBoundingClientRect().top;
                e.scrollTop=e.scrollHeight;
                const ok=e.clientHeight<=340 && (e.scrollHeight<=e.clientHeight ||
                    (e.scrollTop>0 && h.getBoundingClientRect().top<top));
                e.scrollTop=0; return ok;
            }"""), f"Sequence hit {i + 1}: alignment or caption does not scroll within 340 px")
            stats["alignments"] += 1
    for i, row in enumerate(display["structurePanels"]):
        try:
            check_hit(page, i, row, stats)
        except Exception as exc:
            raise AssertionError(f'{row["evidenceId"]}: {exc}') from exc
    cards = ".compact-plm-grid .compact-plm-card"
    stats["donors"] = page.locator(cards).count()
    require(stats["donors"] <= 20 and page.locator(cards + ":visible").count() == min(4, stats["donors"]),
            "PLM donor cap or initial four-card view is incorrect")
    if stats["donors"] > 4:
        toggle(page.locator(".compact-plm-more"))
        require(page.locator(cards + ":visible").count() == stats["donors"], "PLM expansion omitted donors")
    comparisons = page.locator(".interpretation-comparisons")
    if comparisons.count():
        toggle(comparisons)
    ids = comparisons.locator("tbody tr").evaluate_all("rows => rows.map(r => r.dataset.goId)")
    require(ids == [c["goId"] for c in claims.get("candidateComparisons", [])], "GO comparison rows changed")
    stats["comparisons"] = len(ids)
    questions = list(dict.fromkeys(claims.get("openQuestions", claims.get("limitations", []))))[:3]
    if questions:
        toggle(page.locator(".priority-questions"))
        require(page.locator(".priority-questions li:visible").all_text_contents() == questions, "Follow-up questions changed")
    for width in (1440, 390):
        page.set_viewport_size({"width": width, "height": 950})
        if stats["interactive"]:
            i = max(i for i, row in enumerate(display["structurePanels"]) if row["coordinatesEmbedded"])
            page.locator(f"#structure-hit-tab-{i}").click()
            stage = page.locator(f"#structure-hit-panel-{i} .hit-ribbon-stage")
            actual = stage.evaluate("e => e.clientWidth")
            require(stage.is_visible() and actual >= 180,
                    f"Structure hit {i + 1} has an unusable {actual}px viewer at {width}px")
        require(page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), f"Page overflows at {width}px")
        page.locator(".go-predictions-card").scroll_into_view_if_needed()
        require(page.evaluate("scrollY > 0"), f"Unable to scroll to the GO section at {width}px")
    toggle(fold)
    require(not page.locator(".narrative-interpretation").is_visible(), "Evidence fold did not close")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--require-all-ribbons", action="store_true", help="Fail on missing previews or coordinates")
    args = parser.parse_args()
    display = json.loads((args.report / "report_display.json").read_text())
    claims = json.loads((args.report / "functional_claims.json").read_text())
    # Older reports only exposed overlayAvailable, which required a PNG.
    stats = dict(hits=len(display["structurePanels"]), previews=0, interactive=0, regions=0, alignments=0, degraded=[],
                 summaryPreview=display.get("overlayPreviewAvailable", display["overlayAvailable"]), summaryInteractive=False)
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader",
                                           "--enable-unsafe-swiftshader"])
        for js in (False, True):
            page = browser.new_page(java_script_enabled=js, offline=True, viewport={"width": 1440, "height": 950})
            page.set_default_timeout(10000)
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("request", lambda request: errors.append(request.url) if request.url.startswith(("http:", "https:")) else None)
            page.goto((args.report / "function_prediction_report.html").resolve().as_uri(), timeout=30000)
            if js:
                check_live(page, display, claims, stats)
            else:
                check_static(page, display, stats)
            page.close()
            require(not errors, f"Offline page errors or HTTP requests (JavaScript={js}): {errors[:3]}")
        browser.close()
    if args.require_all_ribbons:
        require(stats["hits"] and stats["previews"] == stats["interactive"] == stats["hits"],
                f"Expected a static and interactive ribbon for every hit: {stats}")
        if display["overlayAvailable"]:
            require(stats["summaryPreview"] and stats["summaryInteractive"], "Summary requires both a preview and a viewer")
    print(json.dumps({"ok": True, **stats, "httpRequests": 0, "pageErrors": 0}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)[:1000]}))
        raise SystemExit(1)
