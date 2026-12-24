/** Codex CLI execution bridge pinned to GPT-6.1-sol; tools remain Host-owned. */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import type { createAgentSession as AgentSessionFactory } from "@earendil-works/pi-coding-agent";
export { DefaultResourceLoader, defineTool, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

export const CODEX_PROVIDER = "openai-codex" as const;
export const CODEX_MODEL = "gpt-6.1-sol" as const;

/**
 * Every model-backed worker in FARMER must use the operator-authenticated
 * Codex transport and this model binding. Keeping the check here prevents a
 * production worker from silently accepting a provider/model it cannot run.
 */
export function assertCodexModelBinding(provider: unknown, model: unknown, label = "Codex model"): void {
  if (provider !== CODEX_PROVIDER || model !== CODEX_MODEL) {
    throw new Error(`${label} must be bound to ${CODEX_PROVIDER}/${CODEX_MODEL}`);
  }
}
export interface CodexRuntimeOptions {
  /** Root directory for native Codex tools. Defaults to the response scratch directory. */
  cwd?: string;
  /** Permit Codex native shell/workspace tools inside cwd. */
  allowNativeTools?: boolean;
  /** Permit a bounded Codex helper-agent call inside the same sandbox. */
  allowMultiAgent?: boolean;
}

// A stage watchdog may SIGKILL the entire worker group. A separate CLI group
// must then stop even though the worker cannot run its own cleanup handlers.
// Only stage workers need this launcher. The CLI inherits just the three
// standard streams, so it cannot keep the worker's IPC connection alive.
const STAGE_LAUNCHER = `
  process.once("disconnect", () => process.kill(-process.pid, "SIGKILL"));
  const cli = require("node:child_process").spawn(process.argv[1], process.argv.slice(2), { stdio: "inherit" });
  cli.once("error", error => { console.error(error.message); process.exit(1); });
  cli.once("exit", code => process.exit(code ?? 1));
`;

export async function runCodexJson(
  prompt: string,
  schema: object,
  signal?: AbortSignal,
  modelId = CODEX_MODEL,
  runtimeOptions: CodexRuntimeOptions = {},
) {
  if (modelId !== CODEX_MODEL) {
    throw new Error(`Codex runtime only permits ${CODEX_MODEL}; received ${modelId}`);
  }
  const scratch = await mkdtemp(join(tmpdir(), "farmer-codex-"));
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
        CHATGPT_BASE_URL: process.env.CHATGPT_BASE_URL,
        OPENAI_CHATGPT_BASE_URL: process.env.OPENAI_CHATGPT_BASE_URL,
        CODEX_CHATGPT_BASE_URL: process.env.CODEX_CHATGPT_BASE_URL,
        CODEX_OPENAI_BASE_URL: process.env.CODEX_OPENAI_BASE_URL,
        CODEX_REFRESH_TOKEN_URL_OVERRIDE: process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE,
      };
      // Prefer the launcher explicitly selected by the operator.
      const localLauncher = process.env.FARMER_CODEX_LAUNCHER ?? join(homedir(), ".local", "bin", "codex");
      const executable = existsSync(localLauncher) ? localLauncher
        : (process.env.PATH ?? "").split(":").map(dir => join(dir, "codex")).find(path => existsSync(path))
          ?? localLauncher;
      const nativeTools = runtimeOptions.allowNativeTools === true;
      // Helper agents are meaningful only inside the explicitly writable
      // campaign worktree.  Keep the two switches coupled so a caller cannot
      // accidentally enable native multi-agent behavior for a read-only
      // structured response.
      const multiAgent = nativeTools && runtimeOptions.allowMultiAgent === true;
      const childCwd = runtimeOptions.cwd ?? scratch;
      if (signal?.aborted) return reject(new Error("Codex request aborted"));
      const args = ["exec", "--model", modelId,
        "--skip-git-repo-check", "--ephemeral", "--sandbox", nativeTools ? "workspace-write" : "read-only",
        "--cd", childCwd, "--json", "--output-schema", schemaPath,
        "--output-last-message", outputPath,
        "-c", 'model_reasoning_effort="high"',
        "-c", 'web_search="disabled"',
        "-c", `features.shell_tool=${nativeTools ? "true" : "false"}`,
        "-c", `features.multi_agent=${multiAgent ? "true" : "false"}`,
        "-c", "features.plugins=false", "-c", "features.hooks=false",
        "-c", "features.apps=false", "-c", "features.memories=false",
        "-c", "features.skill_search=false", "-c", "features.skip_host_skill_discovery=true",
        "-c", "features.browser_use=false", "-c", "features.computer_use=false",
        "-c", "features.image_generation=false", "-c", "features.code_mode=false",
        "-c", "check_for_update_on_startup=false",
        "-c", "project_doc_max_bytes=0", "-"];
      const detached = process.platform !== "win32";
      const options = { cwd: scratch, detached, env: codexEnv };
      const child = detached && process.env.PI_AUTONOMOUS_RSI_STAGE
        ? spawn(process.execPath, ["-e", STAGE_LAUNCHER, "--", executable, ...args],
          { ...options, stdio: ["pipe", "pipe", "pipe", "ipc"] })
        : spawn(executable, args, options);
      let out = "", err = "";
      let stopped: Error | undefined;
      let terminated = false;
      const terminate = () => {
        if (terminated || !child.pid) return;
        terminated = true;
        try {
          if (detached) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch (killError: any) { if (killError.code !== "ESRCH") reject(killError); }
      };
      const stop = (error: Error) => {
        stopped ??= error;
        terminate();
      };
      const abort = () => stop(new Error("Codex request aborted"));
      // Startup recovery covers a Codex process that never starts; the separate
      // hard timeout bounds an active request so a provider stall cannot hold a
      // prediction worker indefinitely. The longer stall watchdog remains useful
      // for diagnosing CPU/output starvation when the hard bound is overridden.
      const startupTimeoutMs = Number(process.env.FARMER_CODEX_STARTUP_TIMEOUT_MS
        ?? process.env.FARMER_CODEX_TIMEOUT_MS ?? 480_000);
      const hardTimeoutMs = Number(process.env.FARMER_CODEX_HARD_TIMEOUT_MS ?? 600_000);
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
      const stallTimeoutMs = Number(process.env.FARMER_CODEX_STALL_TIMEOUT_MS ?? 900_000);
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
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
        if (startupTimer !== undefined) clearTimeout(startupTimer);
        if (hardTimer !== undefined) clearTimeout(hardTimer);
        clearInterval(stallTimer);
        signal?.removeEventListener("abort", abort);
      };
      child.stdout!.on("data", chunk => { out += String(chunk); });
      child.stderr!.on("data", chunk => { err = (err + String(chunk)).slice(-4000); });
      child.once("exit", () => {
        // A launcher may exit before descendants release stdout/stderr. Reap
        // its group now and bound the drain if an unrelated group holds a pipe.
        if (detached) terminate();
        drainTimer = setTimeout(() => {
          child.stdout!.destroy();
          child.stderr!.destroy();
        }, 1_000).unref();
      });
      child.on("error", error => { cleanup(); reject(error); });
      child.on("close", code => {
        cleanup();
        if (stopped) reject(new Error(`${stopped.message}: ${err}`));
        else if (code === 0) resolve(out);
        else reject(new Error(`Codex exited ${code}: ${err}`));
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdin!.on("error", () => {});
      const capabilityInstruction = !nativeTools
        ? "Use only the supplied data. Do not use shell, files, web, MCP, skills, collaboration, subagents, or any other built-in/native tools. Never emit a collaboration or subagent tool call."
        : multiAgent
          ? "Use the supplied data and the current detached campaign worktree. Native Codex tools and bounded helper agents are allowed only within that worktree; helper agents may not delegate further or access unrelated paths, evaluator-private data, Git refs, or another worktree."
          : "Use the supplied data and native Codex tools only within the current detached campaign worktree. Do not use collaboration or subagent tools.";
      child.stdin!.end(`${capabilityInstruction} Return the requested JSON.\n${prompt}`);
    });
    const events = stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (events.some(e => e.type === "turn.failed" || e.type === "error")) {
      throw new Error("Codex failed before completing the structured response");
    }
    // CLI item.error can be a non-fatal warning; require turn.completed and a valid
    // response below. Actual tool events remain forbidden.
    if (!runtimeOptions.allowNativeTools && events.some(e => e.item && !["agent_message", "reasoning", "error"].includes(e.item.type))) {
      throw new Error(`Codex attempted a non-Host tool action: ${events.filter(e => e.item && !["agent_message", "reasoning", "error"].includes(e.item.type)).map(e => e.item.type).join(", ")}`);
    }
    if (!events.some(e => e.type === "turn.completed")) throw new Error("Codex returned no completed turn");
    const value = JSON.parse(await readFile(outputPath, "utf8"));
    if (!Check(schema as any, value)) throw new Error("Codex returned a response outside the requested schema");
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
    model: { provider: CODEX_PROVIDER, id: CODEX_MODEL }, thinkingLevel: "high", sessionFile: undefined,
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
        const nativeTools = options.allowNativeTools === true;
        const nativeInstruction = nativeTools
          ? options.allowMultiAgent === true
            ? "Native Codex tools are allowed only within the current campaign worktree. Do not access or modify the main repository, another worktree, evaluator-private data, Git refs, tags, or unrelated paths. Helper agents, if used, must obey the same worktree boundary and may not delegate further."
            : "Native Codex tools are allowed only within the current campaign worktree. Do not access or modify the main repository, another worktree, evaluator-private data, Git refs, tags, or unrelated paths. Do not use collaboration or subagent tools."
          : "Never call built-in/native tools or collaboration/subagent tools.";
        const configuredRetryAttempts = Number(process.env.FARMER_CODEX_RETRY_ATTEMPTS ?? 1);
        const retryAttempts = Number.isFinite(configuredRetryAttempts)
          ? Math.max(0, Math.min(2, configuredRetryAttempts)) : 1;
        const configuredRetryBackoffMs = Number(process.env.FARMER_CODEX_RETRY_BACKOFF_MS ?? 1000);
        const retryBackoffMs = Number.isFinite(configuredRetryBackoffMs)
          ? Math.max(0, configuredRetryBackoffMs) : 1000;
        let result: Awaited<ReturnType<typeof runCodexJson>>;
        for (let attempt = 0; ; attempt += 1) {
          try {
            result = await runCodexJson(`${system}\nReturn a tool turn as {kind:"tool",tool,argumentsJson,summary:null} to invoke an allowlisted Host tool, or a final turn as {kind:"final",tool:null,argumentsJson:null,summary} when the task is complete. argumentsJson must be a JSON-encoded object matching that tool's schema. ${nativeInstruction}\nTOOLS:\n${JSON.stringify(tools.map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters })))}\nCONVERSATION:\n${JSON.stringify(messages)}`, schema, controller.signal, CODEX_MODEL, { cwd: typeof options.cwd === "string" ? options.cwd : undefined, allowNativeTools: nativeTools, allowMultiAgent: options.allowMultiAgent === true });
            break;
          } catch (error) {
            if (controller.signal.aborted || attempt >= retryAttempts) throw error;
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
        // Return tool errors to the active session so the agent can correct its arguments and retry.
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
          messages.push({ role: "toolResult", toolName: tool.name, content: [{ type: "text", text: `Host tool execution failed: ${message}. Re-read the current state and retry or choose a safer edit. This is recoverable; do not abandon the task.` }] });
        }
      }
      throw new Error("Codex exceeded bounded host tool turns");
    },
  };
  return { session } as any;
};
