"""Exercise the HTTP client on loopback without inheriting provider credentials."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from threading import Thread


def local_env(home):
    return {"HOME": str(home), "PATH": os.environ["PATH"], "NO_PROXY": "*"}


@contextmanager
def jev_server(home):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path != "/systemone" or self.headers.get("Authorization") != "Bearer test-only":
                self.send_error(403)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            answers = {}
            for name, question in body["questions"].items():
                if question["type"] != "choice" or not question["criteria"]:
                    self.send_error(400)
                    return
                tokens = list(question["criteria"])
                answers[name] = {"type": "choice", "choice": tokens[0], "confidence": 0.5,
                                 "probabilities": dict.fromkeys(tokens, 1 / len(tokens))}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"model": body["model"], "answers": answers}).encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield {**local_env(home), "JEV_API_KEY": "test-only",
                   "JEV_API_URL": f"http://127.0.0.1:{server.server_port}/systemone"}, requests
        finally:
            server.shutdown()
            thread.join()
