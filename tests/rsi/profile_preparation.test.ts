import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { hashCanonical, sha256Text, sha256File } from "../../src/hash.js";
import { loadRsiDataSplitManifest } from "../../src/data_split.js";
import { loadProductionStartProfile } from "../../src/outer/autonomous/production_start.js";

test("prepare a fresh, split-bound profile without starting a worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "farmer-profile-"));
  try {
    const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
    const example = await json("configs/self_improvement/split.example.json");
    assert.ok(!("partitionPolicy" in example));
    const split = join(root, "draft.json");
    await writeFile(split, JSON.stringify(example));
    const bundles = join(root, "bundles");
    await mkdir(bundles);
    await writeFile(join(root, "private.manifest.json"), "{}");
    for (const [name, sequence] of [["training", "AAAA"], ["validation", "CCCC"]]) {
      const dir = join(root, name);
      await mkdir(join(dir, "gold"), { recursive: true });
      await writeFile(join(dir, "query.fasta"), ">query\n" + sequence + "\n");
      await writeFile(join(dir, "gold", "case.json"), '{"case":{}}');
      await writeFile(join(dir, "proteins.json"), JSON.stringify([
        { proteinId: name, sequence: "query.fasta", gold: "case.json" },
      ]));
      await writeFile(join(bundles, name + ".json"), JSON.stringify({
        schema_version: "pi-function-evidence.v3",
        protein: { protein_id: "anonymous_query", sequence_sha256: sha256Text(sequence) },
      }));
    }
    const out = join(root, "prepared");
    const args = ["python/rsi_prepare.py", "--split", split, "--bundles", bundles,
      "--private", root, "--campaign-id", "prepared", "--out", out];
    const validation = join(root, "validation", "query.fasta");
    await writeFile(validation, ">different-header\naa\nAA\n");
    assert.throws(() => execFileSync("python3", args, { stdio: "pipe" }), /sequence overlap between training and validation/);
    await writeFile(validation, ">query\nCCCC\n");
    const endpoint = "https://decisions.example.org/systemone";
    const output = execFileSync("python3", args, { encoding: "utf8",
      env: { PATH: process.env.PATH, JEV_API_URL: endpoint, JEV_API_KEY: "temporary-test-key" } });
    assert.equal(output.trim(), join(out, "profile.json"));
    const profile = await loadProductionStartProfile(join(out, "profile.json"));
    const loaded = await loadRsiDataSplitManifest(profile.dataSplitManifest);
    assert.equal(loaded.manifest.splitId, "development");
    assert.deepEqual(loaded.manifest.partitionPolicy, {
      requireDisjointProteinIds: true, requireDisjointSequenceHashes: true,
    });
    assert.equal(loaded.manifest.validation.evaluationPhase, "during_development");
    assert.equal(profile.metricId, "validation_mean_fmax");
    assert.equal(profile.publishedHistory, null);
    const evaluator = await json(profile.evaluatorCommandFile);
    assert.equal(hashCanonical(evaluator), profile.evaluatorContractHash);
    assert.equal(evaluator.args[0], resolve("scripts/jev_go_level_evaluator.py"));
    assert.ok(!evaluator.args.includes("--mode"));
    assert.ok(evaluator.inheritEnv.includes("JEV_API_KEY"));
    assert.ok(!JSON.stringify([profile, evaluator]).includes("temporary-test-key"));
    assert.equal(evaluator.args[evaluator.args.indexOf("--manifest-sha256") + 1],
      await sha256File(join(out, "evidence.json")));
    const baseline = await json("resources/locks/baseline.json");
    const { canonicalHash, ...body } = baseline;
    assert.equal(hashCanonical(body), canonicalHash);
    const { policyPath, policySha256 } = baseline.runtimeBinding;
    assert.equal(await sha256File(policyPath), policySha256);
    const policy = await json(policyPath);
    assert.equal(policy.donorPolicy, "per_source");
    for (const [flag, value] of [
      ["--api-url", endpoint],
      ["--max-cards-per-board", policy.maxCardsPerBoard],
      ["--global-top-per-batch", policy.globalTopPerBatch],
    ]) {
      assert.ok(evaluator.args.includes(flag));
      assert.equal(evaluator.args[evaluator.args.indexOf(flag) + 1], String(value));
    }
    assert.ok(evaluator.args.includes("--model"));
    assert.ok(evaluator.args[evaluator.args.indexOf("--model") + 1].trim());
    for (const row of baseline.evidenceBindings) assert.equal(await sha256File(row.path), row.sha256);
    await writeFile(join(bundles, "training.json"), "{}");
    assert.throws(() => execFileSync("python3", [
      "scripts/jev_go_level_input_manifest.py", "verify", "--manifest", join(out, "evidence.json"),
    ], { stdio: "pipe" }), /bundle bytes do not match/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepare a development package, resume retrieval and reject stale inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "farmer-development-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "development"), out = join(root, "study-01");
  const suite = join(data, "evaluation/temporal_gold/all"), pub = join(suite, "public");
  const json = async (file: string) => JSON.parse(await readFile(file, "utf8"));
  const save = (path: string, obj: unknown) => writeFile(path, JSON.stringify(obj));
  const seal = (body: object) => ({ ...body, canonicalHash: hashCanonical(body) });
  const labels = ["training", "validation"];
  const cases = labels.map(proteinId => ({ proteinId, scoredAspects: ["molecular_function", "biological_process", "cellular_component"] }));
  await mkdir(pub, { recursive: true });
  await mkdir(join(suite, "evaluator_private"));
  await copyFile("configs/self_improvement/split.example.json", join(data, "split.json"));
  const meta = seal({ suiteId: "farmer-temporal-v1", targetCount: 2 });
  await save(join(data, "evaluation/private.manifest.json"), meta);
  await save(join(pub, "manifest.json"), meta);
  await save(join(suite, "evaluator_private/gold.json"), seal({
    suiteId: meta.suiteId, targetCount: 2, cases, publicManifestHash: meta.canonicalHash,
  }));
  await copyFile("resources/ontology/go-basic.obo", join(pub, "go-basic.obo"));
  await writeFile(join(pub, "targets.fasta"), ">training\nMAGSK\n>validation\nCCCCC\n");
  for (const [i, label] of labels.entries()) {
    const dir = join(data, label);
    await mkdir(join(dir, "gold"), { recursive: true });
    await save(join(dir, "gold/query.json"), { case: cases[i] });
    await save(join(dir, "proteins.json"), [{ proteinId: label, sequence: "query.fasta",
      gold: "query.json", ...(i === 0 ? { structure: "query.cif" } : {}) }]);
    const observed = await json("tests/upstream/fixtures/observations.json");
    if (i === 0) {
      await copyFile("tests/upstream/fixtures/query.cif", join(dir, "query.cif"));
      await copyFile("tests/upstream/fixtures/query.fasta", join(dir, "query.fasta"));
    } else {
      await writeFile(join(dir, "query.fasta"), ">validation\nCCCCC\n");
      observed.sequence_sha256 = observed.biolm.sequence_sha256 = sha256Text("CCCCC");
      observed.structure_sha256 = null;
      observed.structure_hits = [];
    }
    await save(join(dir, "observations.json"), observed);
  }
  // Exercise the evidence CLI using local observations in place of external search tools.
  const harness = `
import sys, subprocess
from pathlib import Path
sys.path.insert(0, 'python')
import rsi_prepare as prep
prep.farmer_config.PERSONAL = prep.farmer_config.LOCAL = Path('unused-for-this-test')
run, phase = subprocess.run, sys.argv.pop(1)
def retrieve(cmd, **kwargs):
    assert Path(cmd[1]).name == 'farmer_evidence.py'
    assert not {'JEV_API_URL','JEV_API_KEY_ENV','TEST_JEV_KEY','FARMER_REPORT_API_KEY'} & kwargs['env'].keys()
    directory = Path(cmd[cmd.index('--fasta') + 1]).parent
    assert phase != 'reuse' and (phase != 'resume' or directory.name == 'validation')
    if phase == 'interrupt' and directory.name == 'validation':
        return subprocess.CompletedProcess(cmd, 1)
    return run([*cmd, '--observations', directory / 'observations.json'], **kwargs)
subprocess.run = retrieve
try:
    prep.main()
except (OSError, ValueError) as error:
    sys.exit(str(error))
`;
  const prepare = (phase: string, ...extra: string[]) => execFileSync("python3", [
    "-c", harness, phase, "--data", data, "--out", out, ...extra,
  ], { encoding: "utf8", stdio: "pipe", env: { PATH: process.env.PATH, JEV_API_KEY_ENV: "TEST_JEV_KEY",
    JEV_API_URL: "https://example.org/jev", TEST_JEV_KEY: "test-only", FARMER_REPORT_API_KEY: "test-only" } });
  assert.throws(() => prepare("reuse"), /Missing or invalid evaluation file.*IA.tsv/);
  await writeFile(join(pub, "IA.tsv"), "GO:0000001\t1\n");
  assert.throws(() => prepare("interrupt"), /Retrieval failed for validation/);
  assert.equal(prepare("resume").trim(), join(out, "profile.json"));
  assert.equal((await json(join(out, "profile.json"))).campaignId, "study-01");
  await rm(out, { recursive: true });
  const receipt = join(data, "bundles/training/evidence_manifest.json");
  await save(receipt, { ...await json(receipt), effective_retrieval_sha256: sha256Text("different") });
  assert.throws(() => prepare("reuse"), /Stale evidence/);
  assert.throws(() => prepare("reuse", "--bundles", join(root, "missing")), /missing training evidence bundle/);
  prepare("reuse", "--bundles", join(data, "bundles"), "--campaign-id", "explicit");
  assert.equal((await json(join(out, "profile.json"))).campaignId, "explicit");
});
