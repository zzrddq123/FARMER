// Internal stage of predict. The parent supplies the active run on stdin.
import { isAbsolute, join } from "node:path";
import { json } from "node:stream/consumers";
import { root } from "../src/ontology_resource.js";
import { runJevFunctionReport } from "../src/reporting/jev_function_report.js";

async function main(): Promise<void> {
  if (process.argv.length !== 2 || process.stdin.isTTY) {
    throw new Error("Use ./farmer predict --report to generate a function report.");
  }
  const { runDir, rankingOntologyMode, queryConfidence } = await json(process.stdin) as Record<string, unknown>;
  if (typeof runDir !== "string" || !isAbsolute(runDir) ||
      (rankingOntologyMode !== "empty" && rankingOntologyMode !== "full")) {
    throw new Error("Invalid prediction context for the report stage.");
  }
  const outputDir = join(runDir, "report");
  process.env.FARMER_REPORT_AUDIT_DIR = join(outputDir, "transport");
  await runJevFunctionReport({
    evidenceBundlePath: join(runDir, "query/evidence/evidence_bundle.json"),
    jevOutputDir: join(runDir, "prediction"),
    ontologyPath: join(root, "resources/ontology", rankingOntologyMode + ".json"),
    outputDir,
    projectRoot: root,
    queryConfidence,
  });
  console.log(`Function report saved to ${join(outputDir, "function_prediction_report.html")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
