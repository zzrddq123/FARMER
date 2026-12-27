/** Structured report generation with host-enforced tool access. */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import type { createAgentSession as AgentSessionFactory } from "@earendil-works/pi-coding-agent";
export { DefaultResourceLoader, defineTool, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

export const CODEX_PROVIDER = "report-agent" as const;
export const CODEX_MODEL = process.env.FARMER_REPORT_MODEL?.trim() || "gpt-6.1-sol";

export function reportReasoningEffort(): "high" | "medium" | "low" | undefined {
  const transport = process.env.FARMER_REPORT_TRANSPORT ?? "responses";
  if (transport === "chat-completions") return undefined;
  if (transport === "codex") return "high";
  const effort = process.env.FARMER_REPORT_REASONING_EFFORT ?? "high";
  if (effort === "omit") return undefined;
  if (effort === "low" || effort === "medium" || effort === "high") return effort;
  throw new Error("Use FARMER_REPORT_REASONING_EFFORT=omit, low, medium or high.");
}

export function validateReportTransport(): string {
  const transport = process.env.FARMER_REPORT_TRANSPORT ?? "responses";
  if (!["responses", "chat-completions", "codex"].includes(transport)) throw new Error("Unknown reporting transport");
  if (transport !== "codex") {
    if (!process.env.FARMER_REPORT_API_KEY?.trim() || !process.env.FARMER_REPORT_API_URL?.trim())
      throw new Error("Set report.apiKey and report.apiUrl in configs/farmer.local.json or use FARMER_REPORT_API_KEY and FARMER_REPORT_API_URL.");
    if (!process.env.FARMER_REPORT_AUDIT_DIR) throw new Error("Missing report audit directory.");
    reportReasoningEffort();
  }
  return transport;
}

export function assertCodexModelBinding(provider: unknown, model: unknown, label = "Codex model"): void {
  if (provider !== CODEX_PROVIDER || model !== CODEX_MODEL) {
    throw new Error(`${label} must be bound to ${CODEX_PROVIDER}/${CODEX_MODEL}`);
  }
}
export async function runCodexJson(
  prompt: string,
  schema: object,
  signal?: AbortSignal,
  modelId = CODEX_MODEL,
) {
  if (modelId !== CODEX_MODEL) {
    throw new Error(`Codex runtime only permits ${CODEX_MODEL}; received ${modelId}`);
  }
  const scratch = await mkdtemp(join(tmpdir(), "farmer-report-"));
  try {
    const schemaPath = join(scratch, "response.schema.json");
    await writeFile(schemaPath, JSON.stringify(schema));
    const outputPath = join(scratch, "response.json");
    const stdout = await new Promise<string>((resolve, reject) => {
      const codexEnv = {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        LANG: process.env.LANG ?? "C.UTF-8",
        CODEX_HOME: process.env.CODEX_HOME,
        HTTP_PROXY: process.env.HTTP_PROXY,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        ALL_PROXY: process.env.ALL_PROXY,
        NO_PROXY: process.env.NO_PROXY,
      };
      const transport = validateReportTransport();
      const useApi = transport !== "codex";
      const executable = useApi ? "python3" : "codex";
      const launcher = useApi
        ? [fileURLToPath(new URL("../../scripts/report_responses_transport.py", import.meta.url))]
        : [];
      if (useApi) {
        Object.assign(codexEnv, {
          FARMER_REPORT_TRANSPORT: transport,
          FARMER_REPORT_REASONING_EFFORT: reportReasoningEffort() ?? "omit",
          FARMER_REPORT_API_KEY: process.env.FARMER_REPORT_API_KEY,
          FARMER_REPORT_API_URL: process.env.FARMER_REPORT_API_URL,
          FARMER_REPORT_AUDIT_DIR: process.env.FARMER_REPORT_AUDIT_DIR,
        });
      }
      const child = spawn(executable, [...launcher, "exec", "--model", modelId,
        "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
        "--cd", scratch, "--json", "--output-schema", schemaPath,
        "--output-last-message", outputPath,
        "-c", 'model_reasoning_effort="high"',
        "-c", 'web_search="disabled"',
        "-c", "features.shell_tool=false",
        "-c", "features.multi_agent=false",
        "-c", "features.plugins=false", "-c", "features.hooks=false",
        "-c", "features.apps=false", "-c", "features.memories=false",
        "-c", "features.skill_search=false", "-c", "features.skip_host_skill_discovery=true",
        "-c", "features.browser_use=false", "-c", "features.computer_use=false",
        "-c", "features.image_generation=false", "-c", "features.code_mode=false",
        "-c", "check_for_update_on_startup=false",
        "-c", "project_doc_max_bytes=0", "-"],
        // Isolate this process group so a timeout stops child processes too.
        { cwd: scratch, stdio: ["pipe", "pipe", "pipe"], detached: true, env: codexEnv });
      let out = "", err = "";
      let stopped: Error | undefined;
      const stop = (error: Error) => {
        stopped = error;
        try {
          child.kill("SIGKILL");
        } catch (killError: any) { if (killError.code !== "ESRCH") reject(killError); }
        // The local authenticated launcher can leave a nested Codex process
        // holding stdout open after the launcher is killed. This fork runs in
        // its own process group so a bounded report stage cannot leak a
        // provider retry process indefinitely.
        if (child.pid && process.platform !== "win32") {
          try { process.kill(-child.pid, "SIGKILL"); } catch (killError: any) { if (killError.code !== "ESRCH") reject(killError); }
        }
      };
      const abort = () => stop(new Error("Codex request aborted"));
      // Startup recovery covers a Codex process that never starts; the separate
      // hard timeout bounds an active request so a provider stall cannot hold a
      // prediction worker indefinitely. The longer stall watchdog remains useful
      // for diagnosing CPU/output starvation when the hard bound is overridden.
      const startupTimeoutMs = Number(process.env.FARMER_REPORT_STARTUP_TIMEOUT_MS
        ?? process.env.FARMER_REPORT_TIMEOUT_MS ?? 480_000);
      const hardTimeoutMs = Number(process.env.FARMER_REPORT_HARD_TIMEOUT_MS ?? 600_000);
      let startupTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        stop(new Error("Codex startup timed out"));
      }, Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0 ? startupTimeoutMs : 480_000);
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      child.once("spawn", () => {
        if (startupTimer !== undefined) clearTimeout(startupTimer);
        startupTimer = undefined;
        if (Number.isFinite(hardTimeoutMs) && hardTimeoutMs > 0) {
          hardTimer = setTimeout(() => stop(new Error("Codex hard timeout exceeded")), hardTimeoutMs);
          hardTimer.unref();
        }
      });
      async function processTreeCpuTicks(rootPid: number): Promise<number> {
        const seen = new Set<number>();
        const visit = async (pid: number): Promise<number> => {
          if (seen.has(pid)) return 0;
          seen.add(pid);
          let ticks = 0;
          try {
            const stat = await readFile(`/proc/${pid}/stat`, "utf8");
            const close = stat.lastIndexOf(")");
            const fields = stat.slice(close + 2).trim().split(/\s+/);
            ticks += Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
            const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
            for (const childPid of children.trim().split(/\s+/).filter(Boolean)) ticks += await visit(Number(childPid));
          } catch { /* process exited between /proc reads */ }
          return ticks;
        };
        return visit(rootPid);
      }
      let lastProgressAt = Date.now();
      let lastCpuTicks = -1;
      let lastOutputLength = 0;
      const stallTimeoutMs = Number(process.env.FARMER_REPORT_STALL_TIMEOUT_MS ?? 900_000);
      const stallTimer = setInterval(() => {
        void (async () => {
          if (!child.pid || process.platform === "win32") return;
          try {
            const cpuTicks = await processTreeCpuTicks(child.pid);
            const outputLength = out.length + err.length;
            if (cpuTicks !== lastCpuTicks || outputLength !== lastOutputLength) {
              lastCpuTicks = cpuTicks;
              lastOutputLength = outputLength;
              lastProgressAt = Date.now();
            } else if (Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 && Date.now() - lastProgressAt >= stallTimeoutMs) {
              stop(new Error("Codex stalled without CPU or output progress"));
            }
          } catch { /* process exited or /proc unavailable */ }
        })();
      }, 30_000);
      stallTimer.unref();
      const cleanup = () => {
        if (startupTimer !== undefined) clearTimeout(startupTimer);
        if (hardTimer !== undefined) clearTimeout(hardTimer);
        clearInterval(stallTimer);
        signal?.removeEventListener("abort", abort);
      };
      child.stdout.on("data", chunk => { out += String(chunk); });
      child.stderr.on("data", chunk => { err = (err + String(chunk)).slice(-4000); });
      child.on("error", error => { cleanup(); reject(error); });
      child.on("close", code => {
        cleanup();
        if (stopped) reject(new Error(`${stopped.message}: ${err}`));
        else if (code === 0) resolve(out);
        else reject(new Error(`Report transport exited ${code}: ${err}`));
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdin.on("error", () => {});
      const capabilityInstruction = "Use only the supplied data. Do not use shell, files, web, MCP, skills, collaboration, subagents, or any other built-in/native tools. Never emit a collaboration or subagent tool call.";
      child.stdin.end(`${capabilityInstruction} Return the requested JSON.\n${prompt}`);
    });
    const events = stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
    // Transient stream reconnect notices are emitted as top-level "error"
    // events even though the turn later completes; only treat them as fatal
    // when the turn itself failed.
    const isTransientReconnect = (e: any) => e.type === "error"
      && typeof e.message === "string" && e.message.startsWith("Reconnecting");
    if (events.some(e => e.type === "turn.failed" || (e.type === "error" && !isTransientReconnect(e)))) {
      throw new Error("Codex failed before completing the structured response");
    }
    // CLI item.error can be a non-fatal warning; require turn.completed and a valid
    // response below. Actual tool events remain forbidden.
    if (events.some(e => e.item && !["agent_message", "reasoning", "error"].includes(e.item.type))) {
      throw new Error(`Codex attempted a non-Host tool action: ${events.filter(e => e.item && !["agent_message", "reasoning", "error"].includes(e.item.type)).map(e => e.item.type).join(", ")}`);
    }
    if (!events.some(e => e.type === "turn.completed")) throw new Error("Codex returned no completed turn");
    const value = JSON.parse(await readFile(outputPath, "utf8"));
    if (!Check(schema as any, value)) throw new Error("Report model returned a response outside the requested schema");
    const usage = events.filter(e => e.type === "turn.completed").at(-1)?.usage ?? {};
    return { value: value as Record<string, any>, usage: { input: Number(usage.input_tokens ?? 0), output: Number(usage.output_tokens ?? 0), totalTokens: Number(usage.input_tokens ?? 0) + Number(usage.output_tokens ?? 0) } };

  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Preserve host-owned tool dispatch, allowlists, validation and termination. */
export const createAgentSession: typeof AgentSessionFactory = async (options: any = {}) => {
  const requestedProvider = typeof options.model?.provider === "string"
    ? options.model.provider
    : CODEX_PROVIDER;
  const requestedModel = typeof options.model?.id === "string"
    ? options.model.id
    : CODEX_MODEL;
  assertCodexModelBinding(requestedProvider, requestedModel);
  const tools = (options.customTools ?? []).filter((t: any) => !options.tools || options.tools.includes(t.name));
  const messages: any[] = [];
  const controller = new AbortController();
  const totals = { input: 0, output: 0, total: 0, toolCalls: 0 };
  const system = options.resourceLoader?.getSystemPrompt() ?? "";
  const session: any = {
    model: { provider: CODEX_PROVIDER, id: CODEX_MODEL }, thinkingLevel: reportReasoningEffort(), sessionFile: undefined,
    state: { messages }, agent: { state: { messages } },
    subscribe: () => () => {}, abort: async () => controller.abort(), dispose: () => controller.abort(),
    getSessionStats: () => ({ userMessages: messages.filter(x => x.role === "user").length,
      assistantMessages: messages.filter(x => x.role === "assistant").length, toolCalls: totals.toolCalls,
      tokens: { input: totals.input, output: totals.output, total: totals.total, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    prompt: async (prompt: string) => {
      messages.push({ role: "user", content: prompt });
      for (let turn = 0; turn < 64; turn++) {
        // Codex's strict structured-output validator requires every declared
        // property to appear in `required`. Represent the two controller
        // shapes with nullable inactive fields: tool turns set `summary:null`
        // and final turns set `tool:null`/`argumentsJson:null`. Host-side
        // checks below still enforce the conditional contract.
        const schema = {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["tool", "final"] },
            tool: { anyOf: [{ type: "string", enum: tools.map((t: any) => t.name) }, { type: "null" }] },
            argumentsJson: { anyOf: [{ type: "string" }, { type: "null" }] },
            summary: { anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }] },
          },
          required: ["kind", "tool", "argumentsJson", "summary"],
          additionalProperties: false,
        };
        const nativeInstruction = "Never call built-in/native tools or collaboration/subagent tools.";
        const configuredRetryAttempts = Number(process.env.FARMER_REPORT_RETRY_ATTEMPTS ?? 0);
        const retryAttempts = Number.isFinite(configuredRetryAttempts)
          ? Math.max(0, Math.min(2, configuredRetryAttempts)) : 0;
        const configuredRetryBackoffMs = Number(process.env.FARMER_REPORT_RETRY_BACKOFF_MS ?? 1000);
        const retryBackoffMs = Number.isFinite(configuredRetryBackoffMs)
          ? Math.max(0, configuredRetryBackoffMs) : 1000;
        let result: Awaited<ReturnType<typeof runCodexJson>>;
        for (let attempt = 0; ; attempt += 1) {
          try {
            result = await runCodexJson(`${system}\nReturn a tool turn as {kind:"tool",tool,argumentsJson,summary:null} to invoke an allowlisted Host tool, or a final turn as {kind:"final",tool:null,argumentsJson:null,summary} when the task is complete. argumentsJson must be a JSON-encoded object matching that tool's schema. ${nativeInstruction}\nTOOLS:\n${JSON.stringify(tools.map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters })))}\nCONVERSATION:\n${JSON.stringify(messages)}`, schema, controller.signal, CODEX_MODEL);
            break;
          } catch (error) {
            if (controller.signal.aborted || attempt >= retryAttempts || !/HTTP (429|502|503|504)/.test(String(error))) throw error;
            if (retryBackoffMs > 0) await new Promise(resolve => setTimeout(resolve, retryBackoffMs));
          }
        }
        totals.input += result.usage.input; totals.output += result.usage.output; totals.total += result.usage.totalTokens;
        if (result.value.kind === "final") {
          if (typeof result.value.summary !== "string" || result.value.summary.length > 4000) throw new Error("Codex final response is missing a bounded summary");
          messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: result.value.summary }], usage: result.usage });
          return;
        }
        if (result.value.kind !== "tool" || typeof result.value.tool !== "string" || typeof result.value.argumentsJson !== "string") {
          throw new Error("Codex tool response must include kind=tool, tool, and argumentsJson");
        }
        const tool = tools.find((t: any) => t.name === result.value.tool);
        if (!tool) throw new Error("Codex selected a non-allowlisted host tool");
        // Send invalid calls back for correction before exposing evidence.
        let args: any;
        let toolError: string | undefined;
        try {
          args = JSON.parse(result.value.argumentsJson);
          if (!Check(tool.parameters, args)) throw new Error(`Codex returned invalid arguments for ${tool.name}`);
        } catch (error) {
          toolError = error instanceof Error ? error.message : String(error);
        }
        const toolCallArguments = args ?? { argumentsJson: result.value.argumentsJson };
        messages.push({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: tool.name, arguments: toolCallArguments }], usage: result.usage });
        if (toolError) {
          messages.push({ role: "toolResult", toolName: tool.name, content: [{ type: "text", text: `Host tool rejected this request: ${toolError}. Re-read the relevant file or directory and retry with arguments matching the tool schema. This is recoverable; continue the same task.` }] });
          continue;
        }
        totals.toolCalls += 1;
        try {
          const response = await tool.execute(`codex-${totals.toolCalls}`, args, controller.signal);
          messages.push({ role: "toolResult", toolName: tool.name, content: response.content });
          if (response.terminate || tool.name.startsWith("submit_")) return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          messages.push({ role: "toolResult", toolName: tool.name, content: [{ type: "text", text: `Host tool execution failed: ${message}. Check the supplied evidence IDs and retry. This is recoverable; do not abandon the task.` }] });
        }
      }
      throw new Error("Codex exceeded bounded host tool turns");
    },
  };
  return { session } as any;
};
