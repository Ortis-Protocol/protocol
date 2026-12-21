import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRegistry } from "../src/registry";
import { costScore, resolve } from "../src/router";
import { RouteRefusedError, type Engine } from "../src/types";

function engine(over: Partial<Engine> & Pick<Engine, "id">): Engine {
  return {
    endpoint: "https://api.example.com",
    api: "anthropic",
    model: "m",
    selfHosted: false,
    classificationCeiling: "internal",
    latencyClass: "interactive",
    measuredTtftMs: 900,
    pricePerMTokIn: 1,
    pricePerMTokOut: 1,
    contextLimit: 100000,
    ...over,
  };
}

test("costScore blends input and output list price", () => {
  assert.ok(Math.abs(costScore(engine({ id: "a", pricePerMTokIn: 1.4, pricePerMTokOut: 4.4 })) - 5.8) < 0.0001);
});

test("picks the cheapest qualifying engine", () => {
  const reg = buildRegistry([
    engine({ id: "dear", pricePerMTokIn: 5, pricePerMTokOut: 25 }),
    engine({ id: "cheap", pricePerMTokIn: 1, pricePerMTokOut: 5 }),
  ]);
  const decision = resolve(reg, { shape: "summarize", classification: "internal", latencyBudget: "batch" });
  assert.equal(decision.engineId, "cheap");
  assert.equal(decision.path, "fast");
});

test("a matched shape is the fast path, an unmatched one is slow", () => {
  const reg = buildRegistry([engine({ id: "only" })]);
  const slow = resolve(reg, { shape: null, classification: "internal", latencyBudget: "batch" });
  assert.equal(slow.path, "slow");
});

test("refuses rather than downgrading when nothing qualifies", () => {
  const reg = buildRegistry([engine({ id: "hosted", classificationCeiling: "internal" })]);
  assert.throws(
    () => resolve(reg, { shape: null, classification: "sensitive", latencyBudget: "batch" }),
    (err: unknown) => err instanceof RouteRefusedError && /sensitive/.test((err as Error).message),
  );
});

test("never returns a hosted engine for sensitive data", () => {
  const reg = buildRegistry([
    engine({ id: "hosted-cheap", pricePerMTokIn: 0, pricePerMTokOut: 0 }),
    engine({ id: "local", selfHosted: true, classificationCeiling: "sensitive", pricePerMTokIn: 9, pricePerMTokOut: 9 }),
  ]);
  const decision = resolve(reg, { shape: "summarize", classification: "sensitive", latencyBudget: "batch" });
  assert.equal(decision.engineId, "local");
});
