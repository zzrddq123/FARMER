import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildGoOntologySnapshot, loadGoBasicObo } from "../src/go_ontology.js";
import { loadRankingOntology, root, sourceHash } from "../src/ontology_resource.js";

const [source = resolve(root, "resources/ontology/go-basic.obo"), output = "runs/ontology"] = process.argv.slice(2);
const go = await loadGoBasicObo(source);
if (go.sha256 !== sourceHash) throw new Error("Unexpected frozen OBO digest");
await mkdir(output, {recursive: true});
for (const mode of ["empty", "full"] as const) {
  const snapshot = buildGoOntologySnapshot(go, mode === "empty" ? [] : [...go.terms.keys()], 0);
  const file = resolve(output, mode + ".json");
  await writeFile(file, JSON.stringify(snapshot, null, mode === "empty" ? 2 : 0) + "\n", {flag: "wx"});
  await loadRankingOntology(mode, file);
  console.log(`${mode}: ${snapshot.terms.length} GO terms`);
}
