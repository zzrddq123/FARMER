"""Structural detail slots remain useful with missing display resources."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src/reporting/python"))
from report_panels import panel_html, render_panels
from render_function_report import main, save_preview, structure_body


class ReportPanels(unittest.TestCase):
    def test_summary_keeps_verified_overlay_without_browser_or_stale_preview(self):
        hit = dict(evidence_id="a", target="sample", query_aligned="AAA", alignment_tm_score=0.75)
        bundle = {"protein": {"sequence_length": 3}, "structure_hits": [hit]}
        summary = {key: {"evidenceIds": ["a"] if key == "structure" else [], "contribution": "Example"}
                   for key in ("sequence", "structure", "biolm")}
        with TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "locked_jev").mkdir()
            assets = out / "structure_assets"
            assets.mkdir()
            query = out / "query.pdb"
            query.write_text("test")
            for path, doc in {
                "locked_jev/evidence_bundle.json": bundle, "locked_jev/go_level_ranked_predictions.json": {},
                "functional_claims.json": {"claims": [], "displayTitle": "Fixture"},
                "ontology_landscape.json": {"aspects": []}, "evidence_summary.json": summary,
                "function_prediction_report.json": {},
                "report_render_inputs.json": {"targetId": "sample", "queryStructurePath": str(query)},
            }.items():
                (out / path).write_text(json.dumps(doc))
            report = out / "function_prediction_report.html"
            report.write_text('<html><head></head><body><section class="evidence-reasoning-compact" '
                              'id="evidence-to-conclusion"></section></body></html>')
            for name in ("ribbon_preview.png", "query_preview.png", "query_preview_manifest.json"):
                (assets / name).write_text("stale")
            argv = ["render", "--output", tmp, "--project-root", str(ROOT)]
            with patch.object(sys, "argv", argv), patch.dict(sys.modules, {"playwright.sync_api": None}), \
                    patch("render_function_report.prepare_overlay", return_value={"hitLabel": "sample"}), \
                    patch("render_function_report.viewer_source", return_value=""), redirect_stdout(io.StringIO()):
                main()
                main()
            manifest = json.loads((out / "report_display.json").read_text())
            self.assertTrue(manifest["overlayAvailable"])
            self.assertFalse(manifest["overlayPreviewAvailable"])
            self.assertFalse(manifest["queryPreviewAvailable"])
            self.assertEqual(manifest["presentationLimitations"][0]["stage"], "preview_render")
            self.assertFalse(list(assets.glob("*preview*")))
            for path in (report, out / "function_evidence.html"):
                html = path.read_text()
                self.assertEqual(html.count('class="rd-viewer"'), 1)
                self.assertEqual(html.count('type="application/json" data-rd-structure'), 1)
                self.assertIn("data-rd-placeholder", html)
                self.assertIn("WebGL", html)
                self.assertIn("0.750", html)
                self.assertNotIn('class="rd-preview"', html)
            (assets / "ribbon_preview.png").write_bytes(b"fixture")
            preview = structure_body(hit, bundle, assets, {"hitLabel": "sample"}, [])
            self.assertIn('class="rd-preview"', preview)
            self.assertNotIn("data-rd-placeholder", preview)
            missing = structure_body(hit, bundle, assets, None, [])
            self.assertNotIn('class="rd-viewer"', missing)
            self.assertNotIn('class="rd-preview"', missing)
            self.assertIn("0.750", missing)

    def test_blank_screenshot_never_becomes_a_preview(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow is optional for report previews")
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "preview.png"
            for color in ("white", "black"):
                png = io.BytesIO()
                Image.new("RGB", (20, 20), color).save(png, "PNG")
                for crop in (False, True):
                    with self.assertRaisesRegex(ValueError, "Empty structure render"):
                        save_preview(png.getvalue(), path, crop)
                    self.assertFalse(path.exists())

    def test_missing_coordinates_preserve_map_without_reordering_or_search(self):
        hit = dict(evidence_id="a", target="sample", query_length=3, target_length=3,
                   query_start=1, query_end=3, target_start=1, target_end=3,
                   query_aligned="AAA", target_aligned="AAA")
        missing = dict(evidence_id="b", target="other")
        bundle = {"protein": {"sequence_length": 3}, "structure_hits": [hit, missing]}
        doc = "intro" + "".join(f"<!--frozen-hit-{i}-->old<!--/frozen-hit-{i}-->" for i in (0, 1)) + "GO"
        with TemporaryDirectory() as temp, patch("report_panels.prepare_overlay", side_effect=FileNotFoundError("no cache")) as overlay:
            problems = []
            result, rows = render_panels(doc, ROOT, Path(temp), bundle, {"structureHitIds": ["b", "a"]},
                                         "query.pdb", {"audit": {"structureEvidenceId": None}}, None, problems)
            overlay.assert_called_once()
            self.assertEqual([r["evidenceId"] for r in rows], ["b", "a"])
            self.assertEqual([r["regionAvailable"] for r in rows], [False, True])
            self.assertEqual([p["evidenceId"] for p in problems], ["b", "a"])
            self.assertTrue(result.startswith("intro") and result.endswith("GO"))
            self.assertNotIn("old", result)
            self.assertEqual(result.count('class="metrics-only-notice"'), 2)
            self.assertNotIn('class="hit-ribbon-stage"', result)
            self.assertEqual(result.count('class="hit-region-navigator"'), 1)
            with self.assertRaisesRegex(ValueError, "duplicate"):
                render_panels(doc, ROOT, Path(temp), bundle, {"structureHitIds": ["a", "a"]},
                              None, {"audit": {"structureEvidenceId": None}}, None, [])

    def test_embedded_payload_and_hit_labels_are_inert(self):
        text = '</script><b>sample</b>'
        html = panel_html({"evidence_id": text, "target": text}, text, "", {"hitLabel": text}, None)
        self.assertNotIn("<b>", html)
        self.assertIn("&lt;b&gt;", html)
        self.assertEqual(html.count("</script>"), 1)
        self.assertIn('class="hit-preview-unavailable"', html)
        self.assertNotIn('class="hit-ribbon-preview"', html)
