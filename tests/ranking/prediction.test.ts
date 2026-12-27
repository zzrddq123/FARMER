import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {buildGOLevelAggregation, toJevGOLevelCard} from "../../src/go_level_aggregation.js";
import {buildGOLevelJevBinding, executeGOLevelJev} from "../../src/jev_go_level_rank.js";
import {callJevSystemOne, type JevSystemOneRequest} from "../../src/jev_client.js";
import {hashCanonical} from "../../src/hash.js";
import {predict, type PredictionOptions} from "../../src/prediction.js";
import {loadRankingOntology} from "../../src/ontology_resource.js";
import {donorAccession} from "../../src/accession.js";

// A fixed choice response exercises the request format without scoring evidence.
function choiceFixture(request: JevSystemOneRequest) {
  const [[key, question]] = Object.entries(request.questions);
  assert.equal(question.type, "choice");
  const tokens = Object.keys(question.criteria);
  assert.ok(tokens.length);
  const probabilities = Object.fromEntries(tokens.map(token => [token, 1 / tokens.length]));
  return {model: request.model, answers: {[key]: {type: "choice", choice: tokens[0], confidence: 0.5, probabilities}}};
}

const goId = "GO:0005524";
const aspect = "molecular_function";
const row = {goId, aspect, evidenceId:"evidence-id-1", evidenceCode:"IDA", transferEligible:true, sourceDirectTransferEligible:true};
const ctx = {donorToken:"private-token-1",canonicalAccession:"sp|P10000.2|ABC",goEvidence:[row]};
const link = {goId,aspect,donorToken:ctx.donorToken,modelIds:["esm2","esmc","protrek"],linkId:"private-link-1",maxCosine:0.9};
const bundle = {
  protein:{protein_id:"synthetic-query",sequence_length:33},
  sequence_hits:[{accession:"P10000",percent_identity:80},{accession:"P10000",percent_identity:90}],
  structure_hits:[{accession:"P10000",alignment_tm_score:0.84}],
  uniprot_annotations:[{accession:"P10000",go_terms:[{id:goId,name:"ATP binding",aspect,evidence_id:"separate-id"}]}],
  candidate_sources:{go_candidates:[{go_id:goId,aspect,term_name:"ATP binding",evidence_id:"candidate-id"}]},
  biolm_donor_contexts:[ctx], biolm_candidate_links:[link,link],
};
const aggregateCanonical = (data: Record<string,unknown>) =>
  buildGOLevelAggregation({evidenceBundle:data, donorPolicy:"canonical"});

test("default counts accession and PLM token separately and counts each PLM once", () => {
  const agg = buildGOLevelAggregation({evidenceBundle:bundle});
  const explicit = buildGOLevelAggregation({evidenceBundle:bundle,donorPolicy:"per_source"});
  assert.equal(agg.aggregationHash, explicit.aggregationHash);
  assert.equal(agg.cards[0].independentDonorCount,2);
  const binding = buildGOLevelJevBinding({aggregation:agg,aspect});
  const support = binding.context.candidates[0].support as {donors:number;biolm:{models:number}};
  assert.equal(support.donors,2);
  assert.equal(support.biolm.models,3);
  assert.doesNotMatch(JSON.stringify(binding.request), /P10000|private-token-1|GO:0005524|evidence-id-1/);
});

test("canonical donors merge modalities, preserve strong hits and hide identity", () => {
  const agg = aggregateCanonical(bundle);
  const card = agg.cards[0];
  assert.equal(card.independentDonorCount,1);
  assert.equal(card.biolmModelCount,3);
  assert.equal(card.biolmLinkCount,1);
  assert.equal(card.directTransferCount,1);
  assert.equal(card.maxSequenceIdentity,90);
  assert.equal(card.maxStructureTm,0.84);
  assert.equal(card.maxBioLMCosine,0.9);
  const binding = buildGOLevelJevBinding({aggregation:agg,aspect});
  const view = binding.context.candidates[0];
  const support = view.support as {donors:number;biolm:{models:number}};
  assert.equal(support.donors,1);
  assert.equal(support.biolm.models,3);
  assert.equal(view.moreDonors,0);
  assert.doesNotMatch(JSON.stringify(binding.request), /P10000|private-token-1|GO:0005524|evidence-id-1/);
  const separate = buildGOLevelAggregation({evidenceBundle:bundle,donorPolicy:"per_source"});
  assert.equal(separate.cards[0].independentDonorCount,2);
  assert.notEqual(agg.aggregationHash,separate.aggregationHash);
});

test("context-only, negative, unresolved, conflicting and namespaced identities", () => {
  const negative = {...row,evidenceId:"negative-id"};
  const c = aggregateCanonical({...bundle,biolm_candidate_links:[],biolm_donor_contexts:[
    {...ctx,bioLMModels:["esm2"],negativeConstraints:[negative,negative]},
    {...ctx,canonicalAccession:"P10001",donorToken:"protein-b",bioLMModels:["esm2"]},
  ]}).cards[0];
  assert.equal(c.biolmModelCount,1);
  assert.equal(c.independentDonorCount,2);
  assert.equal(c.negativeConstraintCount,1);
  assert.equal(aggregateCanonical({...bundle,biolm_donor_contexts:[],biolm_candidate_links:[]}).cards[0].biolmModelCount,0);
  const noId = aggregateCanonical({biolm_donor_contexts:[{goEvidence:[row]},{goEvidence:[row]}]}).cards[0];
  assert.equal(noId.unresolvedDonorCount,2);
  assert.throws(()=>aggregateCanonical({biolm_donor_contexts:[ctx,{...ctx,canonicalAccession:"P00002"}]}), /Conflicting/);
  assert.equal(donorAccession("tr|P10000-2.4|TEST"),"P10000-2");
  assert.notEqual(donorAccession("ref|P10000|TEST"),donorAccession("P10000"));
  assert.equal((toJevGOLevelCard(c).support as {donors:number}).donors,2);
});

test("ontology modes preserve evidence names and require a complete source binding", async t => {
  const empty = await loadRankingOntology("empty");
  const full = await loadRankingOntology("full");
  const card = buildGOLevelAggregation({evidenceBundle:bundle,ontologySnapshot:empty.data}).cards[0];
  assert.equal(card.ontologyDepth,null);
  assert.equal(card.termName,"ATP binding");
  const alias = Object.keys(full.data.altIdToId)[0];
  const source = {candidate_sources:{go_candidates:[{go_id:alias,aspect:"F"}]}};
  const canonical = buildGOLevelAggregation({evidenceBundle:source,ontologySnapshot:full.data}).cards[0];
  assert.equal(canonical.goId,full.data.altIdToId[alias]);
  assert.ok(canonical.termName && canonical.ontologyDepth !== null);
  assert.equal(buildGOLevelAggregation({evidenceBundle:source,ontologySnapshot:empty.data}).cards[0].goId,alias);
  const dir = await mkdtemp(join(tmpdir(),"ontology-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bad = join(dir,"partial.json");
  await writeFile(bad,JSON.stringify({...full.data,terms:full.data.terms.slice(0,124)}));
  await assert.rejects(loadRankingOntology("full",bad),/hash mismatch/);
  await assert.rejects(loadRankingOntology("full",empty.file),/hash mismatch/);
  await assert.rejects(loadRankingOntology("empty",join(dir,"missing")),/ENOENT/);
});

test("null GO evidence sends no requests, large sets retain every local rank", async t => {
  const stub = t.mock.method(globalThis, "fetch", async (_url:string, init:RequestInit) =>
    Response.json(choiceFixture(JSON.parse(String(init.body)))));
  const options: PredictionOptions = {evidenceBundle:{},ontology:{},aspects:[aspect],donorPolicy:"canonical",
    mode:"live",modelId:"offline",env:{JEV_API_URL:"https://example.invalid/systemone",JEV_API_KEY:"test-only"},
    maxCardsPerBoard:70,globalTopPerBatch:8};
  assert.deepEqual((await predict({...options,env:{}})).requestHashes,{});
  assert.equal(stub.mock.callCount(),0);
  const candidates = Array.from({length:76},(_,i)=>({go_id:"GO:"+String(i+1).padStart(7,"0"),term_name:"example",aspect}));
  const evidenceBundle = {candidate_sources:{go_candidates:candidates}};
  const ranked = await predict({...options,evidenceBundle});
  assert.equal(ranked.rankedRows.length,76);
  assert.equal(ranked.rankedRows.filter(r=>r.globalRank!==null).length,14);
  assert.equal(Object.keys(ranked.requestHashes).length,3);
  assert.equal(stub.mock.callCount(),3);
  await assert.rejects(predict({...options,evidenceBundle,maxCardsPerBoard:2,globalTopPerBatch:2}),/Global board/);
});

test("strict replay rejects a new request, changed payload, wrong model and malformed choices", async t => {
  const dir = await mkdtemp(join(tmpdir(),"replay-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const binding = buildGOLevelJevBinding({aggregation:buildGOLevelAggregation({evidenceBundle:bundle}),aspect});
  const testReplay = () => executeGOLevelJev({binding,mode:"replay",env:{JEV_REPLAY_DIR:dir}});
  const saved = choiceFixture(binding.request);
  const save = (response:unknown, requestHash=binding.requestHash, responseHash=hashCanonical(response)) =>
    writeFile(join(dir,binding.requestHash+".json"),JSON.stringify({response,requestHash,responseHash}));
  await assert.rejects(testReplay(),/not found/);
  await save(saved,"another-hash");
  await assert.rejects(testReplay(),/binding mismatch/);
  await save(saved,binding.requestHash,"tampered");
  await assert.rejects(testReplay(),/binding mismatch/);
  await save({...saved,model:"wrong"});
  await assert.rejects(testReplay(),/model mismatch/);
  await save({...saved,answers:{}});
  await assert.rejects(testReplay(),/invalid choice/);
  await save(saved);
  assert.equal((await testReplay()).audit.modeUsed,"replay");
});

test("live requests require an explicit endpoint and its selected credential", async t => {
  const stub = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected Jev request"));
  const binding = buildGOLevelJevBinding({aggregation:buildGOLevelAggregation({evidenceBundle:bundle}),aspect});
  await assert.rejects(executeGOLevelJev({binding,env:{}}),/Set JEV_API_KEY/);
  await assert.rejects(executeGOLevelJev({binding,env:{JEV_API_KEY_ENV:"OTHER_KEY",OTHER_KEY:" "}}),/Set OTHER_KEY/);
  const ambient = {JEV_API_URL:"https://ai-gateway.vercel.sh/typesafe/v1/systemone", AI_GATEWAY_API_KEY:"unrelated"};
  await assert.rejects(executeGOLevelJev({binding,env:ambient}),/Set JEV_API_KEY/);
  await assert.rejects(executeGOLevelJev({binding,env:{JEV_API_KEY:"test-only"}}),/JEV_API_URL/);
  await assert.rejects(executeGOLevelJev({binding,env:{JEV_P3_MODE:"mock",JEV_API_KEY:"test-only"}}),/Unsupported/);
  const skipped = await callJevSystemOne({request:binding.request,requestHash:binding.requestHash,mode:"not_called",env:{}});
  assert.equal(skipped.response,null);
  assert.equal(skipped.audit.modeUsed,"not_called");
  assert.equal(stub.mock.callCount(),0);
});

test("gateway audit keeps model, provider, usage and cost, with no alternate retry", async t => {
  const binding = buildGOLevelJevBinding({aggregation:buildGOLevelAggregation({evidenceBundle:bundle}), aspect});
  const env = {JEV_API_URL:"https://example.invalid/systemone", JEV_API_KEY:"synthetic-value-for-local-stub"};
  const stub = t.mock.method(globalThis, "fetch", async (url:string, init:RequestInit) => {
    assert.equal(url,env.JEV_API_URL);
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer " + env.JEV_API_KEY);
    assert.equal(init.redirect,"error");
    assert.deepEqual(JSON.parse(String(init.body)),binding.request);
    return Response.json({...choiceFixture(binding.request),model:"returned-id",
      provider_metadata:{gateway:{cost:"0.000023",routing:{finalProvider:"local-test"}}},
      usage:{input_tokens:11,output_tokens:4}});
  });
  const {audit} = await executeGOLevelJev({binding,env});
  assert.equal(audit.modeUsed,"live");
  assert.equal(audit.model,"typesafe-ai/jev");
  assert.equal(audit.returnedModel,"returned-id");
  assert.equal(audit.provider,"local-test");
  assert.equal(audit.costUsd,0.000023);
  assert.equal(audit.totalTokens,15);
  assert.equal(audit.endpoint,env.JEV_API_URL);
  assert.ok(!JSON.stringify(audit).includes(env.JEV_API_KEY));
  stub.mock.mockImplementation(async () => new Response("{}",{status:503}));
  await assert.rejects(executeGOLevelJev({binding,env,mode:"live"}),/503/);
  assert.equal(stub.mock.callCount(),2);
});
