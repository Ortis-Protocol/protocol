import { test } from "node:test";
import assert from "node:assert/strict";
import { parseManifest } from "../src/manifest.js";
import { PRESETS, getPreset, DeployPlanSchema, NO_CAP } from "../src/presets.js";

test("all four presets exist with unique ids and labels", () => {
  assert.deepEqual(
    PRESETS.map((p) => p.id).sort(),
    ["company", "genossenschaft", "town", "verein"],
  );
  const labels = PRESETS.flatMap((p) => [p.label.de, p.label.en]);
  assert.equal(new Set(labels).size, labels.length);
});

test("every preset yields a schema-valid pre-deploy manifest", () => {
  for (const p of PRESETS) {
    const m = parseManifest(p.manifest({ id: "waren", name: "Waren (Müritz)" }));
    assert.equal(m.id, "waren");
    assert.equal(m.name, "Waren (Müritz)");
    assert.equal(m.nsp, "0");
  }
});

test("presets never contain chain or contracts — those are factory output", () => {
  for (const p of PRESETS) {
    const m = p.manifest({ id: "x", name: "X" });
    assert.equal(m.chain, undefined, `${p.id} leaked a chain block`);
    assert.equal(m.contracts, undefined, `${p.id} leaked a contracts block`);
  }
});

test("every preset's deploy plan validates against DeployPlanSchema", () => {
  for (const p of PRESETS) {
    const parsed = DeployPlanSchema.safeParse(p.deploy);
    assert.equal(parsed.success, true, `${p.id}: ${JSON.stringify(parsed)}`);
  }
});

test("a malformed band is rejected (bps over 100%)", () => {
  const bad = structuredClone(getPreset("town").deploy);
  bad.membership.attestationAttester = [10001, 2, 7];
  assert.equal(DeployPlanSchema.safeParse(bad).success, false);
});

test("treasury splits, where present, sum to 100", () => {
  for (const p of PRESETS) {
    const splits = p.deploy.treasury.splits;
    if (!splits) continue;
    const sum = Object.values(splits).reduce((a, b) => a + b, 0);
    assert.equal(sum, 100, `${p.id} splits sum to ${sum}`);
  }
});

test("town carries the production Röbel bands", () => {
  const m = getPreset("town").deploy.membership;
  assert.deepEqual(m.attestationAttester, [3000, 2, 7]);
  assert.deepEqual(m.attestationCitizen, [0, 1, 1]);
  assert.deepEqual(m.revocationAttester, [6700, 3, NO_CAP]);
  assert.deepEqual(m.revocationCitizen, [0, 1, 1]);
  assert.deepEqual(m.rejectionAttester, [2500, 2, 5]);
  assert.deepEqual(m.attesterBands, { approval: [5000, 3, 7], rejection: [5000, 3, 7] });
  assert.equal(m.validityPeriodSeconds, 0);
  assert.equal(getPreset("town").deploy.governance.quorumAbsolute, 2);
});

test("every preset carries attester bands and an absolute quorum floor", () => {
  for (const p of PRESETS) {
    assert.equal(p.deploy.membership.attesterBands.approval.length, 3, p.id);
    assert.equal(p.deploy.membership.attesterBands.rejection.length, 3, p.id);
    assert.ok(p.deploy.governance.quorumAbsolute >= 1, p.id);
  }
});

test("company runs the simple engine with no coordinator; the rest run MACI", () => {
  assert.equal(getPreset("company").deploy.governance.engine, "simple");
  assert.equal(getPreset("company").deploy.governance.coordinator, "none");
  for (const id of ["town", "verein", "genossenschaft"] as const) {
    assert.equal(getPreset(id).deploy.governance.engine, "maci");
  }
});

test("getPreset throws on an unknown id", () => {
  assert.throws(() => getPreset("kingdom" as never), /unknown preset/i);
});
