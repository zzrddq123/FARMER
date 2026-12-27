"""Exercise claim inspection, review and rendering using a loopback-only scripted responder."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from report_fixture import replies, report_server, tool


ROOT = Path(__file__).resolve().parents[2]


class ReportTransportTest(unittest.TestCase):
    def test_report_with_empty_ontology(self):
        self.run_report("responses", run_ontology="empty")

    def test_report_without_reasoning_parameter(self):
        self.run_report("responses", effort="omit")

    def test_chat_report_with_full_ontology(self):
        self.run_report("chat-completions", run_ontology="full")

    def test_chat_completions_rejects_invalid_schema(self):
        self.run_report("chat-completions", invalid=True)

    def test_rejected_batch_does_not_grant_inspection_credit(self):
        self.run_report("chat-completions", rejected_batch=True)

    def run_report(self, transport, *, run_ontology="empty", effort=None, invalid=False, rejected_batch=False):
        scripted = [{"kind": "final"}] if invalid else replies()
        if rejected_batch:
            scripted[:0] = [tool("inspect_evidence", {"evidenceIds": ["ANN-1", "INVALID-ID"]}),
                            scripted[1]]
        chat = transport == "chat-completions"
        model = "example/fixture" if chat else "local-fixture"
        with tempfile.TemporaryDirectory() as temporary, report_server(transport, scripted) as (url, requests):
            work = Path(temporary)
            source = work / "prediction"
            source.mkdir()
            out = work / "report"

            def write(path, value):
                path.write_text(json.dumps(value))

            evidence = work / "query/evidence/evidence_bundle.json"
            evidence.parent.mkdir(parents=True)
            ontology = ROOT / "resources/ontology" / f"{run_ontology}.json"
            write(evidence, {
                "protein": {"protein_id": "fixture", "sequence_length": 42, "structure_available": False},
                "negative_search_evidence": [{"evidence_id": "SEQ-EMPTY"}],
                "intrinsic_evidence": [{"evidence_id": "ANN-1", "description": "Artificial binding record"}],
            })
            metadata = {"aggregationHash": "sha256:" + "0" * 64}
            term = {"aspect": "molecular_function", "goId": "GO:0005488", "cardToken": "card_demo"}
            write(source / "go_level_evidence_aggregation.json", {**metadata, "cards": [
                {**term, "evidenceIds": ["ANN-1"], "donors": []}]})
            write(source / "go_level_ranked_predictions.json", {**metadata, "rows": [
                {**term, "termName": "binding", "localRank": 1, "localProbability": 0.55, "confidence": 0.3}]})
            write(source / "run_manifest.json", {**metadata, "mode": "replay"})
            env = {"PATH": os.environ["PATH"], "HOME": str(work), "NO_PROXY": "*",
                   "FARMER_REPORT_MODEL": model, "FARMER_REPORT_API_KEY": "test-only",
                   "FARMER_REPORT_API_URL": url, "FARMER_REPORT_TRANSPORT": transport}
            if effort:
                env["FARMER_REPORT_REASONING_EFFORT"] = effort
            result = subprocess.run(
                ["node_modules/.bin/tsx", "scripts/jev_function_report.ts"],
                input=json.dumps({"runDir": str(work), "rankingOntologyMode": run_ontology}),
                cwd=ROOT, env=env, capture_output=True, text=True, timeout=90,
            )
            self.assertNotIn("test-only", result.stdout + result.stderr)
            if invalid:
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("outside the requested schema", result.stderr)
                self.assertEqual(len(requests), 1)
                self.assertFalse((out / "function_prediction_report.html").exists())
                return
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(requests), 7 if rejected_batch else 5)
            self.assertTrue(all(item["model"] == model for item in requests))
            for item in requests:
                if chat:
                    self.assertEqual(set(item), {"model", "messages", "response_format"})
                    self.assertEqual(item["response_format"], {"type": "json_object"})
                    self.assertIn("JSON Schema", item["messages"][0]["content"])
                else:
                    self.assertTrue(item["text"]["format"]["strict"])
                    if effort == "omit":
                        self.assertNotIn("reasoning", item)
                    else:
                        self.assertEqual(item["reasoning"], {"effort": "high"})
            prompts = [item["messages"][0]["content"] if chat else item["input"] for item in requests]
            if rejected_batch:
                self.assertIn("Unknown evidence: INVALID-ID", prompts[1])
                self.assertIn("requires inspected evidence", prompts[2])
                self.assertNotIn("Artificial binding record", prompts[2])
            self.assertIn("Artificial binding record", prompts[3 if rejected_batch else 1])
            self.assertIn('data-functional-resolution="broad"', (out / "function_prediction_report.html").read_text())
            report = (out / "function_prediction_report.html").read_text()
            self.assertIn('data-report-template="jev-function-report.v7-detailed-evidence"', report)
            self.assertIn('class="rd-grid rd-four-grid"', report)
            self.assertIn("<th>Jev score</th>", report)
            self.assertIn("0 PLM links", report)
            self.assertNotIn("Mean pLDDT", report)
            self.assertFalse(json.loads((out / "report_render_inputs.json").read_text())["usePlddt"])
            self.assertIn('class="card functional-claims narrative-interpretation"', report)
            self.assertIn("Detailed evidence and functional interpretation", report)
            self.assertNotIn('class="prediction-subtitle"', report)
            self.assertNotIn('class="hit-ribbon-stage"', report)
            self.assertEqual(json.loads((out / "report_display.json").read_text())["structurePanels"], [])
            audit = json.loads((out / "functional_claims_audit.json").read_text())
            self.assertEqual(audit["thinkingLevel"], None if chat or effort == "omit" else "high")
            self.assertEqual(audit["stats"]["inputTokens"], 92 if rejected_batch else 46)
            self.assertEqual(audit["stats"]["outputTokens"], 28 if rejected_batch else 14)
            manifest = json.loads((out / "run_manifest.json").read_text())
            self.assertEqual(manifest["transport"], transport)
            self.assertEqual(Path(manifest["sourceJevOutputDir"]), source)
            self.assertEqual(Path(manifest["sourceEvidenceBundle"]), evidence)
            self.assertEqual(Path(manifest["sourceOntology"]), ontology)
            self.assertEqual(audit["inspectedEvidenceIds"], ["ANN-1"])
            self.assertEqual(Path(audit["skillPath"]), ROOT / "skills/farmer-function-report/SKILL.md")
            self.assertIn("protein language model (PLM)", prompts[0])
            self.assertIn("protein language model (PLM)", prompts[3])
            for name in ("evidence_summary.html", "function_evidence.html", "function_prediction_report.html"):
                html = (out / name).read_text()
                self.assertIn("PLM evidence", html)
                self.assertIn("PLM contributes a synthetic example.", html)
                self.assertNotIn("BioLM", html)
            self.assertIn("The PLM fixture", (out / "function_prediction_report.md").read_text())
            self.assertIn("The BioLM fixture", (out / "functional_claims_model_submission.json").read_text())
            receipts = [json.loads(file.read_text()) for file in out.glob("transport/*/receipt.json")]
            self.assertEqual(len(receipts), len(requests))
            for receipt in receipts:
                self.assertEqual(receipt["transport"], transport)
                self.assertEqual(receipt["requestedModel"], model)
                self.assertEqual(receipt["returnedModel"], "resolved-fixture")
            for artifact in out.rglob("*.json"):
                self.assertNotIn("test-only", artifact.read_text())


if __name__ == "__main__":
    unittest.main()
