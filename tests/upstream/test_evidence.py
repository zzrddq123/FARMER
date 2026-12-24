"""Offline checks for the evidence builder. No model weights or search tools."""
from __future__ import annotations

import hashlib
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).parent / "fixtures"
sys.path.insert(0, str(ROOT / "python"))

import biolm_donors
import build_full_biolm_evidence as plm
import evidence_pipeline as engine
from cif_to_pdb import convert_mmcif_to_pdb
from farmer_evidence import select_observations
from retrieval_stages import segment, validate_domains


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.pdb = self.base / "query.pdb"
        self.stats = convert_mmcif_to_pdb(FIXTURES / "query.cif", self.pdb)
        self.obs = engine.read_json(FIXTURES / "observations.json")
        self.config = engine.read_json(ROOT / "configs/farmer.json")["retrieval"]
        self.metadata = {"sequence_sha256": self.obs["sequence_sha256"],
                         "structure_input_sha256": self.obs["structure_sha256"], "structure_available": True}

    def test_go_provenance_uses_the_selected_reference_collection(self):
        hit = {"accession": "P00001"}
        record = {"go_terms": [{"go_id": "GO:0005524", "aspect": "F", "evidence_code": "IDA"}]}
        for label in (self.config["annotation_label"], "Custom reference collection"):
            with self.subTest(label=label), patch.object(engine, "annotation_records_for_accessions",
                                                         return_value={"P00001": record}):
                context = engine.TemporalInnerContext(self.base / "annotations.db", "db", label, "contract", "search")
                rows, _, _ = engine.fetch_annotations([hit], [], self.base, 1, 0, context)
                term, = rows[0]["go_terms"]
                self.assertEqual(term["evidence_source"], label)
                self.assertEqual(term["evidence_type"], "REFERENCE_GO_ANNOTATION")
                self.assertEqual(term["evidence_code"], "IDA")

    def test_mmcif_split_atom(self):
        one_line = self.base / "single.cif"
        one_line.write_text((FIXTURES / "query.cif").read_text().replace("4.873\n0.100", "4.873 0.100"))
        other = self.base / "single.pdb"
        self.assertEqual(convert_mmcif_to_pdb(one_line, other), self.stats)
        self.assertEqual(self.pdb.read_bytes(), other.read_bytes())
        self.assertEqual(self.stats["atomCount"], 5)
        self.assertEqual(self.stats["caResidueCount"], 5)
        self.assertEqual(engine.pdb_chain_sequences(self.pdb), {"A": "MAGSK"})
        self.assertEqual(float(self.pdb.read_text().splitlines()[1][30:38]), 4.873)

    def test_partial_mmcif_fails(self):
        incomplete = self.base / "partial.cif"
        incomplete.write_text((FIXTURES / "query.cif").read_text().replace("1 68 1", "1 68"))
        with self.assertRaisesRegex(ValueError, "Partial atom_site"):
            convert_mmcif_to_pdb(incomplete, self.base / "never.pdb")
        self.assertFalse((self.base / "never.pdb").exists())

    def test_short_target_and_mismatch(self):
        metadata, _, _ = engine.validate_inputs(FIXTURES / "query.fasta", self.pdb, None)
        self.assertEqual(metadata["sequence_structure_overlap"], 5)
        self.assertEqual(metadata["sequence_structure_query_coverage"], 1)
        wrong = self.base / "other.fasta"
        wrong.write_text(">other\nTTTTT\n")
        with self.assertRaises(engine.PipelineError):
            engine.validate_inputs(wrong, self.pdb, None)

    def test_observation_bindings(self):
        for name in ("structure_sha256", "sequence_sha256"):
            with self.assertRaisesRegex(ValueError, "hash mismatch"):
                select_observations({**self.obs, name: "stale"}, self.metadata, self.config["budget"])
        self.obs["provenance"] = {"budget": {"sequence": 42}}
        with self.assertRaisesRegex(ValueError, "budget differs"):
            select_observations(self.obs, self.metadata, self.config["budget"])

    def test_transfer_budget_and_duplicates(self):
        self.assertEqual(engine.round_robin_unique([["A", "B", "C"], ["A", "D", "E"]], 4),
                         ["A", "B", "D", "C"])
        self.obs["structure_hits"] *= 2
        self.obs["domain_segments"] = [{"method": "merizo", "domain_index": 1, "residue_range": "1-5"}] * 2
        _, structures, _, domains = select_observations(self.obs, self.metadata, self.config["budget"])
        self.assertEqual((len(structures), len(domains)), (1, 1))

    def test_donor_collision(self):
        self.obs["biolm"]["models"][1]["neighbors"][0]["donor_context"]["canonical_accession"] = "P00002"
        with self.assertRaisesRegex(ValueError, "Conflicting accession"):
            biolm_donors.materialize(self.obs["biolm"])

    def test_segmenter_recovery(self):
        calls = []

        def fake_stage(structure, raw, out, chain, threads, cutoff, method):
            calls.append(method)
            directory = raw / method
            directory.mkdir()
            (directory / "query.tsv").write_text("ndom\tchopping\n1\t1-5\n")
            dest = directory / "domain.pdb"
            dest.write_bytes(self.pdb.read_bytes())
            row = {"method": method, "domain_index": 1, "residue_range": "1-5", "retained": True,
                   "_absolute_path": str(dest), "structure_file": str(dest.relative_to(out))}
            return [row, dict(row)], {method: {"status": "completed"}}

        def run(method):
            return segment(method, self.pdb, self.base, "A", self.config, {"test": "db1"})

        with patch.object(engine, "run_segmenter", side_effect=fake_stage), patch.dict(os.environ, {}, clear=True):
            first, _ = run("merizo")
            # An interrupted Chainsaw attempt left a receipt and incomplete output.
            raw = self.base / "raw"
            (raw / "chainsaw").mkdir()
            (raw / "chainsaw/query.tsv").write_text("partial")
            engine.write_json(raw / "chainsaw.json", {"status": "running"})
            again, summary = run("merizo")
            self.assertTrue(summary["cache_hit"])
            self.assertEqual(first, again)
            second, _ = run("chainsaw")
            self.assertEqual([d["method"] for d in first + second], ["merizo", "chainsaw"])
            self.assertEqual(run("chainsaw")[0], second)
            self.assertEqual(calls, ["merizo", "chainsaw"])
            (raw / "chainsaw/domain.pdb").unlink()
            self.assertEqual(run("chainsaw")[0], second)
            self.assertEqual(calls, ["merizo", "chainsaw", "chainsaw"])
            self.config["threads"] += 1
            self.assertFalse(run("merizo")[1]["cache_hit"])
            self.assertEqual(calls[-1], "merizo")

    def test_zero_domains_vs_incomplete(self):
        summary = self.base / "query.tsv"
        summary.write_text("ndom\tchopping\n0\tNULL\n")
        self.assertEqual(validate_domains("chainsaw", self.base, []), [])
        summary.write_text("ndom\tchopping\n1\t1-5\n")
        with self.assertRaises(ValueError):
            validate_domains("chainsaw", self.base, [])

    def test_sqlite_materialization(self):
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.row_factory = sqlite3.Row
        conn.executescript("""
          create table proteins(accession, taxon_id, protein_name, gene_symbol);
          create table context_proteins(accession, payload_json);
          create table rich_proteins(accession, sequence_sha256);
          create table full_go_evidence(accession,go_id,aspect,relation,evidence_code,reference,assigned_by);
          create table full_go_negative as select * from full_go_evidence;
          insert into full_go_evidence values ('P00001','GO:0005524','F','enables','IDA','demo','FARMER');
          insert into full_go_negative values ('P00001','GO:0005737','C','NOT|located_in','IDA','demo','FARMER');
        """)
        neighbors = {m: [{"id": "sp|P00001|DEMO", "cosine": c}]
                     for m, c in zip(plm.MODELS, [0.6, 0.8, 0.7])}
        artifact = plm.materialize(conn, "demo", "MAGSK", neighbors)
        self.assertEqual([row["score"] for row in artifact["candidates"]], [0.8])
        contexts, links = biolm_donors.materialize(artifact)
        self.assertEqual(len(links), 3)
        self.assertEqual(len(contexts), 1)
        self.assertEqual(contexts[0]["negativeConstraints"][0]["goId"], "GO:0005737")
        self.assertEqual({row["goId"] for row in links}, {"GO:0005524"})

    def test_build_offline_without_working_directory_assumptions(self):
        subprocess.run([
            sys.executable, str(ROOT / "python/farmer_evidence.py"), "--portable",
            "--fasta", str(FIXTURES / "query.fasta"), "--structure", str(FIXTURES / "query.cif"),
            "--observations", str(FIXTURES / "observations.json"), "--out", str(self.base),
        ], cwd=self.base, check=True, stdout=subprocess.PIPE)
        manifest = engine.read_json(self.base / "evidence_manifest.json")
        self.assertEqual(manifest["status"], "completed")
        path = self.base / manifest["outputs"]["evidence_bundle"]
        self.assertEqual(manifest["outputs"]["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
        bundle = engine.read_json(path)
        self.assertEqual(len(bundle["biolm_donor_contexts"]), 1)
        self.assertEqual(len(bundle["biolm_candidate_links"]), 9)
        candidates = bundle["candidate_sources"]["go_candidates"]
        self.assertEqual([c["aspect"] for c in candidates], ["F", "P", "C"])
        self.assertEqual(candidates[0]["term_name"], "ATP binding")
        self.assertEqual(len(set(bundle["evidence_ids"])), len(bundle["evidence_ids"]))


if __name__ == "__main__":
    unittest.main()
