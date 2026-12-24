import { capabilityCommand, capabilityUsage, isCapabilityCommand } from "./experiment/capability_command.js";
import { experimentCommand, experimentUsage, isExperimentCommand } from "./experiment/command.js";
import { autonomousRsiCommand } from "./outer/autonomous/command.js";
import { autonomousRsiPromotionCommand } from "./outer/autonomous/campaign_promotion.js";
import { productionAutonomousRsiInitCommand } from "./outer/autonomous/production_init.js";
import { productionAutonomousRsiStartCommand } from "./outer/autonomous/production_start.js";
import { productionAutonomousRsiWorkerCommand } from "./outer/autonomous/production_worker.js";

const AUTONOMOUS_CORE = new Set([
  "autonomous-rsi-init",
  "autonomous-rsi-run",
  "autonomous-rsi-status",
  "autonomous-rsi-verify",
]);

function usage(): string {
  return `FARMER self-improvement controller

Autonomous development loop:
  ./farmer-agent rsi autonomous-rsi-init --spec SPEC --campaign-dir DIR
  ./farmer-agent rsi autonomous-rsi-run --campaign-dir DIR --project-root REPO
  ./farmer-agent rsi autonomous-rsi-status --campaign-dir DIR
  ./farmer-agent rsi autonomous-rsi-verify --campaign-dir DIR
  ./farmer-agent rsi autonomous-rsi-production-start --profile PROFILE
  ./farmer-agent rsi autonomous-rsi-production-init [options]
  ./farmer-agent rsi autonomous-rsi-promote|autonomous-rsi-archive [options]

${experimentUsage()}

${capabilityUsage()}

`;
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(usage());
    return 0;
  }
  if (isExperimentCommand(command)) return await experimentCommand(command, args);
  if (isCapabilityCommand(command)) return await capabilityCommand(command, args);
  if (AUTONOMOUS_CORE.has(command)) return await autonomousRsiCommand(command, args);
  if (command === "autonomous-rsi-production-start") return await productionAutonomousRsiStartCommand(args);
  if (command === "autonomous-rsi-production-init") return await productionAutonomousRsiInitCommand(args);
  if (command === "autonomous-rsi-production-worker") return await productionAutonomousRsiWorkerCommand(args);
  if (command === "autonomous-rsi-promote" || command === "autonomous-rsi-archive") {
    return await autonomousRsiPromotionCommand(command, args);
  }
  throw new Error(`unknown RSI command: ${command}`);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
