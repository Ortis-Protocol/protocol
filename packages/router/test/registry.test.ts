import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRegistry } from "../src/registry";
import type { Engine } from "../src/types";

const haiku: Engine = {
  id: "haiku",
  endpoint: "https://api.anthropic.com",
  api: "anthropic",
  model: "claude-haiku-4-5",
  selfHosted: false,
  classificationCeiling: "internal",
  latencyClass: "flash",
  measuredTtftMs: 550,
  pricePerMTokIn: 1.0,
  pricePerMTokOut: 5.0,
  contextLimit: 200000,
};

const glmLocal: Engine = {
  id: "glm-local",
  endpoint: "https://ai.node.internal",
  api: "anthropic",
  model: "glm-5.2",
  selfHosted: true,
  classificationCeiling: "sensitive",
  latencyClass: "interactive",
  measuredTtftMs: 1800,
  pricePerMTokIn: 0,
  pricePerMTokOut: 0,
  contextLimit: 1000000,
};

test("get returns a declared engine and undefined otherwise", () => {
  const reg = buildRegistry([haiku, glmLocal]);
  assert.equal(reg.get("haiku")?.model, "claude-haiku-4-5");
  assert.equal(reg.get("nope"), undefined);
});

test("candidates exclude engines below the required classification", () => {
  const reg = buildRegistry([haiku, glmLocal]);
  const ids = reg.candidates("sensitive", "batch").map((e) => e.id);
  assert.deepEqual(ids, ["glm-local"]);
});

test("candidates exclude engines slower than the latency budget", () => {
  const reg = buildRegistry([haiku, glmLocal]);
  const ids = reg.candidates("internal", "flash").map((e) => e.id);
  assert.deepEqual(ids, ["haiku"]);
});

test("a faster engine satisfies a slower budget", () => {
  const reg = buildRegistry([haiku]);
  assert.equal(reg.candidates("internal", "batch").length, 1);
});

test("candidates is empty when nothing qualifies", () => {
  const reg = buildRegistry([haiku]);
  assert.deepEqual(reg.candidates("sensitive", "flash"), []);
});

test("an engine whose ceiling exceeds the request still qualifies", () => {
  const reg = buildRegistry([glmLocal]);
  const candidates = reg.candidates("internal", "batch");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].id, "glm-local");
});

test("an unrecognised classification throws instead of matching every engine", () => {
  // Before the fix this returned ["haiku"]: indexOf gave -1, and every engine's
  // ceiling ranked >= -1, so the cheapest HOSTED engine won a request whose
  // class the router could not read.
  const reg = buildRegistry([haiku, glmLocal]);
  assert.throws(() => reg.candidates("Sensitive" as never, "batch"), RangeError);
  assert.throws(() => reg.candidates("secret" as never, "batch"), /unknown classification/);
});

test("an unrecognised latency budget throws", () => {
  const reg = buildRegistry([haiku, glmLocal]);
  assert.throws(() => reg.candidates("internal", "Batch" as never), /unknown latency class/);
});

test("an unrecognised classification throws even when the registry is empty", () => {
  // The request's rank is computed outside the filter, so an empty engine list
  // cannot turn a bad class into a quiet "nothing qualified".
  const reg = buildRegistry([]);
  assert.throws(() => reg.candidates("Sensitive" as never, "batch"), RangeError);
});

test("buildRegistry rejects a hosted engine claiming a sensitive ceiling", () => {
  // EngineSchema.superRefine catches this, but `Engine` is z.infer of that schema
  // and infer drops refinements — so a hand-authored object reaches the registry
  // type-valid. The registry re-asserts the rule at its own boundary.
  const smuggled = { ...haiku, id: "smuggled", classificationCeiling: "sensitive" } as Engine;
  assert.throws(
    () => buildRegistry([haiku, smuggled]),
    /engine "smuggled": only a self-hosted engine may carry a sensitive ceiling/,
  );
});

test("buildRegistry accepts a self-hosted engine with a sensitive ceiling", () => {
  assert.equal(buildRegistry([glmLocal]).all().length, 1);
});

test("the registry does not track later mutation of the caller's array", () => {
  // get() snapshots into a Map; all()/candidates() must snapshot too, or the
  // three disagree and resolving a decision's engineId lands on undefined.
  const mutable: Engine[] = [haiku];
  const reg = buildRegistry(mutable);
  mutable.push(glmLocal);
  assert.deepEqual(
    reg.all().map((e) => e.id),
    ["haiku"],
  );
  assert.equal(reg.get("glm-local"), undefined);
  assert.deepEqual(reg.candidates("sensitive", "batch"), []);
});
