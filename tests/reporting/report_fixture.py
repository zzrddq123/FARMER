"""Loopback-only reporting service with deterministic tool calls and review responses."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading


def tool(name, args):
    return {"kind": "tool", "tool": name, "argumentsJson": json.dumps(args), "summary": None}


def card(ids):
    return {"finding": "Synthetic record for the report test.",
            "contribution": "This is a rendering test only.", "evidenceIds": ids}


def replies(go="GO:0005488", *, annotation="ANN-1", sequence="SEQ-EMPTY", structure=None, other_terms=()):
    return [
        tool("inspect_evidence", {"evidenceIds": [annotation]}),
        tool("submit_functional_claims", {
            "displayTitle": "Synthetic binding example",
            "displayDescription": "This fixture tests report generation with a frozen model output.",
            "statement": "Only a broad binding label is present in this synthetic fixture.",
            "resolution": "broad",
            "claims": [{"id": "claim_demo", "role": "primary",
                        "statement": "The fixture carries a binding label.",
                        "goIds": [go], "evidenceIds": [annotation],
                        "supportExplanation": "The BioLM fixture links the frozen label to an artificial binding record.",
                        "specificity": "molecular_activity", "openQuestions": []}],
            "candidateComparisons": [{"goId": go, "disposition": "lead_branch",
                                      "reason": "The fixture supports this binding label."}] + [
                {"goId": item, "disposition": "auxiliary", "reason": "Additional context in the synthetic example."}
                for item in other_terms
            ],
            "relationships": [], "openQuestions": [],
        }),
        {"passed": True, "issues": [], "rationale": "Scripted test review."},
        {"sequence": card([sequence]), "structure": card([structure] if structure else []),
         "biolm": {**card([annotation]), "contribution": "BioLM contributes a synthetic example."}},
        {"passed": True, "issues": []},
    ]


@contextmanager
def report_server(transport, scripted, key="test-only"):
    chat = transport == "chat-completions"
    path = "/v1/chat/completions" if chat else "/v1/responses"
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            if self.path != path or self.headers.get("Authorization") != f"Bearer {key}" or not scripted:
                self.send_error(400)
                return
            reply = json.dumps(scripted.pop(0))
            if chat:
                value = {"model": "resolved-fixture", "usage": {"prompt_tokens": 23, "completion_tokens": 7},
                         "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": reply}}]}
            else:
                value = {"status": "completed", "model": "resolved-fixture",
                         "usage": {"input_tokens": 23, "output_tokens": 7},
                         "output": [{"type": "message", "content": [{"type": "output_text", "text": reply}]}]}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(value).encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}{path}", requests
        finally:
            server.shutdown()
            thread.join()
