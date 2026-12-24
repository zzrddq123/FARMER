"""Build isolated process environments for FARMER's prediction stages."""
import os

from farmer_config import ROOT, check_endpoint, load_settings


def jev_connection(config, credentials, source):
    """Resolve one provider and its matching key for prediction and evaluation."""
    configured = config.get("jevApiUrl", "")
    endpoint = source.get("JEV_API_URL", "").strip() or configured
    if not endpoint:
        raise ValueError("Set jev.apiUrl in configs/farmer.local.json or set JEV_API_URL.")
    check_endpoint(endpoint, "jev.apiUrl")
    name = source.get("JEV_API_KEY_ENV", "").strip() or "JEV_API_KEY"
    key = source.get(name, "").strip()
    # A URL override must not forward the key saved for a different service.
    if not key and endpoint == configured:
        key = credentials.get("jev", "")
    return endpoint, name, key


def evaluation_jev(environ=None):
    """Read the host profile, independent of the candidate's working directory."""
    credentials = {}
    config = load_settings(credentials=credentials)
    endpoint, _, key = jev_connection(config, credentials, os.environ if environ is None else environ)
    return config["modelId"], endpoint, key


def stage_env(stage, config, credentials, environ=None):
    source = os.environ if environ is None else environ
    key_name = source.get("JEV_API_KEY_ENV", "").strip() or "JEV_API_KEY"
    env = {k: v for k, v in source.items()
           if k not in {key_name, "JEV_API_KEY", "AI_GATEWAY_API_KEY", "JEV_API_KEY_ENV", "JEV_API_URL"}
           and not k.startswith("FARMER_REPORT_")}
    if stage == "evidence":
        return env
    if stage == "rank":
        if source.get("JEV_P3_MODE", "").strip().lower() not in ("", "live"):
            raise ValueError("Unset JEV_P3_MODE to score a new query with Jev.")
        endpoint, name, key = jev_connection(config, credentials, source)
        env.update(JEV_API_KEY_ENV=name, JEV_API_URL=endpoint)
        env[name] = key
        return env
    if stage != "report":
        raise ValueError("Unknown prediction stage")
    env.update({k: v for k, v in source.items() if k.startswith("FARMER_REPORT_")})
    env["FARMER_REPORT_TRANSPORT"] = config["reportTransport"]
    for name, field in (("MODEL", "reportModelId"), ("REASONING_EFFORT", "reportReasoningEffort"),
                        ("API_URL", "reportApiUrl")):
        var = "FARMER_REPORT_" + name
        if not env.get(var, "").strip() and config.get(field):
            env[var] = config[field]
    if config["reportTransport"] == "responses" and env.get("FARMER_REPORT_REASONING_EFFORT", "high") not in (
            "omit", "low", "medium", "high"):
        raise ValueError("Use low, medium, high or omit for report.reasoningEffort")
    paths = config["retrieval"]["paths"]
    for field, key, binary in (("blastp_bin", "BLASTDBCMD_BIN", "blastdbcmd"), ("foldseek_bin", "FOLDSEEK_BIN", None)):
        if paths.get(field):
            path = ROOT / paths[field]
            env.setdefault(key, str(path.with_name(binary) if binary else path))
    if config["reportTransport"] == "codex":
        env.pop("FARMER_REPORT_API_KEY", None)
        env.pop("FARMER_REPORT_API_URL", None)
    else:
        env["FARMER_REPORT_API_KEY"] = source.get("FARMER_REPORT_API_KEY", "").strip() or credentials.get("report", "")
        if env.get("FARMER_REPORT_API_URL"):
            check_endpoint(env["FARMER_REPORT_API_URL"], "report.apiUrl")
    return env
