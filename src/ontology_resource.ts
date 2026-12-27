import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { hashCanonical, sha256Text } from "./hash.js";
import baseline from "../resources/locks/baseline.json" with { type: "json" };

export type OntologyMode = "empty" | "full";
export const root = fileURLToPath(new URL("../", import.meta.url));
const { canonicalHash, ...bindings } = baseline;
if (hashCanonical(bindings) !== canonicalHash) throw new Error("Invalid resource lock");

function ontologyDigest(name: string) {
  const entry = bindings.evidenceBindings.find(item => item.path === `resources/ontology/${name}`);
  if (!entry) throw new Error(`Missing ontology release for ${name}`);
  return entry.sha256;
}

export const sourceHash = ontologyDigest("go-basic.obo");
const snapshots = {
  empty: { sha: ontologyDigest("empty.json"), terms: 0, aliases: 0 },
  full: { sha: ontologyDigest("full.json"), terms: 39906, aliases: 3324 },
};

// Bind coverage to the source release. A partial graph cannot be used as a full dictionary.
export async function loadRankingOntology(mode?: OntologyMode, path?: string) {
  if (mode !== undefined && mode !== "empty" && mode !== "full") throw new Error("Choose empty or full ranking ontology");
  if (!path && !mode) throw new Error("Ranking ontology required");
  const file = path ? resolve(path) : resolve(root, "resources/ontology", mode + ".json");
  const bytes = await readFile(file, "utf8");
  const sha = sha256Text(bytes);
  const selected = mode ?? (sha === snapshots.empty.sha ? "empty" : "full");
  const pin = snapshots[selected];
  if (sha !== pin.sha) throw new Error("Ranking ontology hash mismatch for " + selected);
  const data = JSON.parse(bytes);
  if (data.dataVersion !== "releases/2025-07-22" || data.sourceSha256 !== sourceHash ||
      data.terms.length !== pin.terms || Object.keys(data.altIdToId).length !== pin.aliases) {
    throw new Error("Wrong GO source or coverage");
  }
  return { data, sha, mode: selected, file };
}
