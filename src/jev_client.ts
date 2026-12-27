import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { hashCanonical } from "./hash.js";

export interface JevScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export interface JevChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string | null>;
}

export type JevQuestion = JevScoreQuestion | JevChoiceQuestion;

export interface JevSystemOneRequest {
  state: Record<string, unknown>;
  model: string;
  questions: Record<string, JevQuestion>;
}

export interface JevSystemOneResponse {
  model?: unknown;
  answers?: unknown;
  usage?: unknown;
  request_id?: unknown;
  requestId?: unknown;
  [key: string]: unknown;
}

export type JevP3ExecutionMode = "live" | "replay" | "not_called";

export interface JevClientAudit {
  modeUsed: JevP3ExecutionMode;
  requestHash: string;
  responseHash: string;
  model: string;
  endpoint: string | null;
  requestId: string | null;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  replayPath: string | null;
  returnedModel?: string | null;
  provider?: string | null;
  costUsd?: number | null;
}

export interface JevClientResult {
  response: JevSystemOneResponse | null;
  audit: JevClientAudit;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNonNegative(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function usageValue(usage: unknown, key: string): number | null {
  const object = record(usage);
  return object ? finiteNonNegative(object[key]) : null;
}

function requestId(response: JevSystemOneResponse): string | null {
  const value = response.request_id ?? response.requestId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function readReplayResponse(root: string, requestHash: string): Promise<{ response: JevSystemOneResponse; path: string }> {
  const candidates = [
    join(root, `${requestHash}.json`),
    join(root, requestHash, "response.json"),
  ];
  for (const path of candidates) {
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
      const wrapper = record(raw);
      const response = record(wrapper?.response);
      if (!response || wrapper?.requestHash !== requestHash || wrapper.responseHash !== hashCanonical(response)) {
        throw new Error("Replay binding mismatch: expected requestHash, responseHash and response");
      }
      return { response: response as JevSystemOneResponse, path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw new Error(`Unable to read JEV replay response ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`JEV replay response not found for request ${requestHash} under ${root}`);
}

async function writeReplayResponse(root: string, requestHash: string, response: JevSystemOneResponse): Promise<string> {
  const directory = resolve(root);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${requestHash}.json`);
  await writeFile(path, `${JSON.stringify({ requestHash, responseHash: hashCanonical(response), response }, null, 2)}\n`, "utf8");
  return path;
}

function responseAudit(input: {
  modeUsed: JevP3ExecutionMode;
  request: JevSystemOneRequest;
  requestHash: string;
  response: JevSystemOneResponse | null;
  endpoint: string | null;
  latencyMs: number;
  replayPath?: string | null;
}): JevClientAudit {
  const usage = input.response?.usage;
  const gateway = record(record(input.response?.provider_metadata)?.gateway);
  const routedProvider = record(gateway?.routing)?.finalProvider;
  const inputTokens = usageValue(usage, "input_tokens");
  const outputTokens = usageValue(usage, "output_tokens");
  const reportedTotal = usageValue(usage, "total_tokens");
  return {
    modeUsed: input.modeUsed,
    requestHash: input.requestHash,
    responseHash: hashCanonical(input.response),
    model: input.request.model,
    returnedModel: typeof input.response?.model === "string" ? input.response.model : null,
    provider: typeof routedProvider === "string" ? routedProvider : input.endpoint ? new URL(input.endpoint).hostname : null,
    costUsd: finiteNonNegative(gateway?.cost) ?? usageValue(usage, "cost") ?? usageValue(usage, "cost_usd"),
    endpoint: input.endpoint,
    requestId: input.response ? requestId(input.response) : null,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    inputTokens,
    outputTokens,
    totalTokens: reportedTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null),
    replayPath: input.replayPath ?? null,
  };
}

export function requireJevApiKey(env: NodeJS.ProcessEnv): string {
  const name = env.JEV_API_KEY_ENV?.trim() || "JEV_API_KEY";
  const key = env[name]?.trim();
  if (!key) throw new Error(`Set ${name} in your environment or fill in jev.apiKey in configs/farmer.local.json.`);
  return key;
}

/**
 * Call TypeSafe's documented System One HTTP API, or load an exact response
 * bound to the canonical request hash.  This module deliberately does not
 * retry: a retry can create an additional billable scientific decision and
 * would make the run's call count ambiguous.
 */
export async function callJevSystemOne(input: {
  request: JevSystemOneRequest;
  requestHash: string;
  mode: JevP3ExecutionMode;
  env: NodeJS.ProcessEnv;
}): Promise<JevClientResult> {
  if (hashCanonical(input.request) !== input.requestHash) throw new Error("Invalid request hash");
  const started = Date.now();
  if (input.mode === "not_called") {
    return {
      response: null,
      audit: responseAudit({
        modeUsed: "not_called",
        request: input.request,
        requestHash: input.requestHash,
        response: null,
        endpoint: null,
        latencyMs: 0,
      }),
    };
  }
  if (input.mode === "replay") {
    const replayRoot = input.env.JEV_REPLAY_DIR?.trim();
    if (!replayRoot) throw new Error("JEV_REPLAY_DIR is required when JEV_P3_MODE=replay");
    const replay = await readReplayResponse(resolve(replayRoot), input.requestHash);
    if (replay.response.model !== input.request.model) throw new Error("Replay model mismatch");
    return {
      response: replay.response,
      audit: responseAudit({
        modeUsed: "replay",
        request: input.request,
        requestHash: input.requestHash,
        response: replay.response,
        endpoint: null,
        latencyMs: Date.now() - started,
        replayPath: `request:${input.requestHash}`,
      }),
    };
  }
  if (input.mode !== "live") throw new Error(`Unsupported JEV execution mode: ${input.mode}`);

  const apiKey = requireJevApiKey(input.env);
  const endpoint = input.env.JEV_API_URL?.trim();
  if (!endpoint) throw new Error("Set jev.apiUrl in configs/farmer.local.json or set JEV_API_URL.");
  const timeoutMs = Math.max(1_000, Number(input.env.JEV_TIMEOUT_MS ?? 120_000) || 120_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let text: string;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        state: input.request.state,
        model: input.request.model,
        questions: input.request.questions,
      }),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    const detail = error instanceof Error && error.name === "AbortError"
      ? `timed out after ${timeoutMs} ms`
      : error instanceof Error ? error.message : String(error);
    throw new Error(`JEV API request failed: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`JEV API returned non-JSON HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`JEV API returned HTTP ${response.status}`);
  }
  const parsed = record(payload);
  if (!parsed) throw new Error("JEV API response must be a JSON object");
  if (!parsed.model || !parsed.answers) throw new Error("Incomplete Jev response");
  const jevResponse = parsed as JevSystemOneResponse;
  const audit = responseAudit({
    modeUsed: "live",
    request: input.request,
    requestHash: input.requestHash,
    response: jevResponse,
    endpoint,
    latencyMs: Date.now() - started,
  });
  const replayWriteRoot = input.env.JEV_REPLAY_WRITE_DIR?.trim();
  if (replayWriteRoot) {
    await writeReplayResponse(replayWriteRoot, input.requestHash, jevResponse);
    audit.replayPath = `written:${input.requestHash}`;
  }
  return { response: jevResponse, audit };
}
