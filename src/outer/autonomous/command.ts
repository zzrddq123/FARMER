import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { isValidationMeanFmax, type AutonomousRsiMetric } from "./contracts.js";
import {
  autonomousRsiCampaignStatus,
  initializeAutonomousRsiCampaign,
  runAutonomousRsiCampaign,
  verifyAutonomousRsiCampaign,
} from "./orchestrator.js";

/** Keep the complete JSON response for scripts and redirected output. */
export function formatCampaignOutput(result: Record<string, unknown>, interactive = Boolean(process.stdout.isTTY)): string {
  if (!interactive) return JSON.stringify(result, null, 2);
  const state = typeof result.status === "object" ? result.status as Record<string, unknown> : result;
  const lines = [`FARMER · ${state.campaignId} · ${state.status}`];
  if (state.nextIteration !== undefined) {
    const active = state.status === "initialized" || state.status === "running" || state.status === "failed";
    lines.push(`Iteration ${state.nextIteration}${active ? ` · ${state.nextStage}` : ""}`);
    const best = state.bestMetric as AutonomousRsiMetric | null;
    if (best) {
      const isFmax = isValidationMeanFmax(best.metricId);
      const label = isFmax ? "validation mean Fmax" : best.metricId;
      const commit = best.candidate.sourceCommit?.slice(0, 12);
      lines.push(`Best ${label} ${isFmax ? best.value.toFixed(6) : best.value} · iteration ${best.iteration}${commit ? ` · commit ${commit}` : ""}`);
    }
  }
  if (state.stopReason && state.stopReason !== state.lastError) {
    const reason = String(state.stopReason);
    lines.push(`Stop reason · ${/^[a-z_]+$/.test(reason) ? reason.replaceAll("_", " ") : reason}`);
  }
  if (state.lastError) lines.push(`Last error · ${state.lastError}`);
  if (state.valid === true || result.ok === true) {
    lines.push(`Campaign records verified · ${state.eventCount} ${state.eventCount === 1 ? "event" : "events"}`);
  }
  return lines.join("\n");
}

function options(args: string[]): Map<string, string> {
  const output = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];
    if (!raw.startsWith("--")) throw new Error(`Unexpected argument: ${raw}`);
    const separator = raw.indexOf("=");
    if (separator > 0) {
      const name = raw.slice(0, separator);
      if (output.has(name)) throw new Error(`Duplicate option: ${name}`);
      output.set(name, raw.slice(separator + 1));
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${raw} requires a value`);
    if (output.has(raw)) throw new Error(`Duplicate option: ${raw}`);
    output.set(raw, value);
    index += 1;
  }
  return output;
}

function required(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new Error(`Missing required option: ${name}`);
  return value;
}

function assertAllowed(values: ReadonlyMap<string, string>, allowed: readonly string[]): void {
  const known = new Set(allowed);
  for (const name of values.keys()) if (!known.has(name)) throw new Error(`Unknown option: ${name}`);
}

export async function autonomousRsiCommand(command: string, args: string[]): Promise<number> {
  const values = options(args);
  if (command === "autonomous-rsi-init") {
    assertAllowed(values, ["--spec", "--campaign-dir"]);
    const spec = JSON.parse(await readFile(resolve(required(values, "--spec")), "utf8")) as unknown;
    const state = await initializeAutonomousRsiCampaign({
      campaignDir: resolve(required(values, "--campaign-dir")),
      spec,
    });
    const status = await autonomousRsiCampaignStatus(
      resolve(required(values, "--campaign-dir")),
    );
    console.log(JSON.stringify({
      campaignId: state.campaignId,
      status: state.status,
      nextIteration: state.nextIteration,
      nextStage: state.nextStage,
      lifecycle: status.lifecycle,
      specHash: state.specHash,
    }, null, 2));
    return 0;
  }
  if (command === "autonomous-rsi-run") {
    assertAllowed(values, ["--campaign-dir", "--project-root", "--max-transitions"]);
    const maximum = values.has("--max-transitions") ? Number(values.get("--max-transitions")) : undefined;
    const result = await runAutonomousRsiCampaign({
      campaignDir: resolve(required(values, "--campaign-dir")),
      projectRoot: resolve(values.get("--project-root") ?? "."),
      maxTransitions: maximum,
    });
    const status = await autonomousRsiCampaignStatus(
      resolve(required(values, "--campaign-dir")),
    );
    console.log(JSON.stringify({
      campaignId: result.state.campaignId,
      status: result.state.status,
      transitions: result.transitions,
      nextIteration: result.state.nextIteration,
      nextStage: result.state.nextStage,
      lifecycle: status.lifecycle,
      bestMetric: result.state.bestMetric,
      stopReason: result.state.stopReason,
      handoffHash: result.state.handoffHash,
    }, null, 2));
    return result.state.status === "failed" ? 1 : 0;
  }
  if (command === "autonomous-rsi-status") {
    assertAllowed(values, ["--campaign-dir"]);
    console.log(formatCampaignOutput(await autonomousRsiCampaignStatus(resolve(required(values, "--campaign-dir")))));
    return 0;
  }
  if (command === "autonomous-rsi-verify") {
    assertAllowed(values, ["--campaign-dir"]);
    console.log(formatCampaignOutput(await verifyAutonomousRsiCampaign(resolve(required(values, "--campaign-dir")))));
    return 0;
  }
  throw new Error(`Unknown self-improvement command: ${command}`);
}
