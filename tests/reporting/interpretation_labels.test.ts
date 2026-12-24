import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { interpretationBadge, interpretationLabel } from "../../src/reporting/interpretation_labels.js";
import labels from "../../src/reporting/interpretation_labels.json" with { type: "json" };

test("the report and the Skill use the same five interpretation levels", () => {
  const skill = readFileSync(new URL("../../skills/farmer-function-report/SKILL.md", import.meta.url), "utf8");
  const presentation = readFileSync(new URL("../../skills/farmer-function-report/references/report-presentation.md", import.meta.url), "utf8");
  assert.match(skill, /^name: farmer-function-report$/m);
  assert.match(skill, /protein language model \(PLM\)/);
  assert.match(presentation, /PLM Evidence/);
  assert.doesNotMatch(skill + presentation, /biolm/i);
  assert.deepEqual(Object.keys(labels), ["specific", "provisional_specific", "broad", "family_only", "unresolved"]);
  for (const [code, name] of Object.entries(labels)) {
    assert.ok(skill.includes("| `" + code + "` | " + name + " |"));
    const badge = interpretationBadge(code);
    assert.ok(badge.includes('data-functional-resolution="' + code + '"'));
    assert.ok(badge.endsWith("Functional interpretation level:</strong> " + name + "</span>"));
  }
});

test("display cannot infer or substitute a missing or unrecognized classification", () => {
  for (const code of ["", null, undefined, "constructor", "tentative"]) {
    assert.throws(() => interpretationLabel(code), /Unknown functional interpretation level/);
  }
});
