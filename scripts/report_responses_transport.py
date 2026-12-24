#!/usr/bin/env python3
"""HTTP transports for the report agent. No local account discovery."""

import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Do not forward credentials or records to a redirect target."""

    def redirect_request(self, *args, **kwargs):
        return None


def option(name):
    return sys.argv[sys.argv.index(name) + 1]


def request_body(transport, model, prompt, schema):
    if transport == "chat-completions":
        # Use portable JSON mode. The host validates every reply against the
        # same schema as the Responses transport before dispatching a tool.
        instructions = ("Return one JSON object matching this JSON Schema. "
                        "Never call native tools.\n" + json.dumps(schema, ensure_ascii=False))
        return {"model": model, "messages": [{"role": "user", "content": prompt + "\n" + instructions}],
                "response_format": {"type": "json_object"}}
    if transport != "responses":
        raise SystemExit("Expected responses or chat-completions.")
    body = {"model": model, "input": prompt, "max_output_tokens": 18000,
            "text": {"format": {"type": "json_schema", "name": "report_bridge_response",
                                "schema": schema, "strict": True}}}
    effort = os.environ.get("FARMER_REPORT_REASONING_EFFORT", "high")
    if effort not in {"omit", "low", "medium", "high"}:
        raise SystemExit("Invalid FARMER_REPORT_REASONING_EFFORT.")
    if effort != "omit":
        body["reasoning"] = {"effort": effort}
    return body


def parse_result(transport, result):
    """Map completed replies to the report host's JSON output and token fields."""
    if not isinstance(result, dict) or result.get("error"):
        raise ValueError("Invalid response")
    usage = result.get("usage") or {}
    if transport == "chat-completions":
        choice, = result["choices"]
        message = choice["message"]
        if (choice.get("finish_reason") != "stop" or message.get("refusal")
                or message.get("tool_calls") or message.get("function_call")):
            raise ValueError("Expected a completed text reply")
        text = message["content"]
        usage = {"input_tokens": usage.get("prompt_tokens", 0),
                 "output_tokens": usage.get("completion_tokens", 0)}
    else:
        if result.get("status") != "completed":
            raise ValueError("Incomplete response")
        text = "".join(c["text"] for item in result["output"] if item.get("type") == "message"
                       for c in item["content"] if c.get("type") == "output_text")
    return json.loads(text), usage


def report_credentials(env=os.environ):
    key = env.get("FARMER_REPORT_API_KEY", "").strip()
    endpoint = env.get("FARMER_REPORT_API_URL", "").strip()
    if not key or not endpoint:
        raise SystemExit("Set report.apiKey and report.apiUrl in configs/farmer.local.json or use FARMER_REPORT_API_KEY and FARMER_REPORT_API_URL.")
    parsed = urllib.parse.urlsplit(endpoint)
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SystemExit("Specify a report endpoint without credentials, query or fragment.")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise SystemExit("A remote report endpoint must use HTTPS.")
    return key, endpoint


def main():
    key, endpoint = report_credentials()
    transport = os.environ.get("FARMER_REPORT_TRANSPORT", "responses")
    model = option("--model")
    schema = json.loads(pathlib.Path(option("--output-schema")).read_text())
    body = request_body(transport, model, sys.stdin.read(), schema)
    audit = pathlib.Path(os.environ["FARMER_REPORT_AUDIT_DIR"]) / str(time.time_ns())
    audit.mkdir(mode=0o700, parents=True, exist_ok=False)
    (audit / "request.json").write_text(json.dumps(body, ensure_ascii=False))
    request = urllib.request.Request(endpoint, data=json.dumps(body).encode(),
                                    headers={"Authorization": "Bearer " + key,
                                             "Content-Type": "application/json"})
    started = time.monotonic()
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=550) as response:
            result = json.load(response)
    except urllib.error.HTTPError as exc:
        (audit / "failure.json").write_text(json.dumps({"http_status": exc.code}))
        raise SystemExit(f"{transport} request failed with HTTP {exc.code}") from None
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        (audit / "failure.json").write_text(json.dumps({"error_type": type(exc).__name__, "status": "unknown"}))
        raise SystemExit(f"{transport} request status unknown. Check the provider before retrying.") from None
    (audit / "response.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    try:
        value, usage = parse_result(transport, result)
    except (AttributeError, KeyError, TypeError, ValueError):
        (audit / "failure.json").write_text(json.dumps({"status": "invalid_or_incomplete_reply"}))
        raise SystemExit(f"{transport} returned an incomplete or invalid JSON reply. Check the private audit directory.") from None
    pathlib.Path(option("--output-last-message")).write_text(json.dumps(value, ensure_ascii=False))
    (audit / "receipt.json").write_text(json.dumps({
        "transport": transport, "endpoint": endpoint, "requestedModel": model,
        "returnedModel": result.get("model"), "responseId": result.get("id"),
        "provider": result.get("provider"),
        "elapsedSeconds": time.monotonic() - started, "usage": result.get("usage", {}),
    }, indent=2))
    print(json.dumps({"type": "turn.completed", "usage": usage, "transport": transport + "-api-adapter"}))


if __name__ == "__main__":
    main()
