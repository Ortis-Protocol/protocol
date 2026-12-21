import { test } from "node:test";
import assert from "node:assert/strict";
import type { Engine } from "@ortis-protocol/router";
import { createTelemetry } from "@ortis-protocol/router";
import { makeRoutedThink } from "../src/routed-think";
import * as pkg from "../src/index";

const hosted: Engine = {
  id: "hosted",
  endpoint: "https://api.example.com",
  api: "anthropic",
  model: "m",
  selfHosted: false,
  classificationCeiling: "internal",
  latencyClass: "flash",
  measuredTtftMs: 500,
  pricePerMTokIn: 1,
  pricePerMTokOut: 5,
  contextLimit: 100000,
};

test("makeRoutedThink is reachable from the package entry point", () => {
  // Without this export the router is package-private and nothing outside
  // agent-watcher can route at all — the adapter exists but is unreachable.
  assert.equal(pkg.makeRoutedThink, makeRoutedThink);
});

/** Cheaper than `hosted` but only good enough for a batch budget. */
const cheapBatch: Engine = {
  id: "cheap-batch",
  endpoint: "https://api.example.com",
  api: "anthropic",
  model: "m-batch",
  selfHosted: false,
  classificationCeiling: "internal",
  latencyClass: "batch",
  measuredTtftMs: 9000,
  pricePerMTokIn: 0,
  pricePerMTokOut: 0,
  contextLimit: 100000,
};

test("routes the question and returns the engine's answer", async () => {
  const calls: string[] = [];
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "internal",
    latencyBudget: "batch",
    call: async (engineId, question) => {
      calls.push(`${engineId}:${question}`);
      return "answered";
    },
  });
  assert.equal(await think("summarize the call", {}), "answered");
  assert.deepEqual(calls, ["hosted:summarize the call"]);
});

test("declines by returning null when no engine qualifies", async () => {
  const telemetry = createTelemetry();
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "sensitive",
    latencyBudget: "batch",
    telemetry,
    now: () => 42,
    call: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(await think("summarize the call", {}), null);
  assert.equal(telemetry.entries().length, 1);
  assert.equal(telemetry.entries()[0].refused, true);
  assert.equal(telemetry.entries()[0].at, 42);
});

test("logs the matched shape so the fast path is visible in telemetry", async () => {
  const telemetry = createTelemetry();
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "internal",
    latencyBudget: "batch",
    telemetry,
    now: () => 7,
    call: async () => "ok",
  });
  await think("summarize the call", {});
  assert.equal(telemetry.entries()[0].shape, "summarize");
  assert.equal(telemetry.entries()[0].path, "fast");
});

test("an open-ended question is logged as the slow path", async () => {
  const telemetry = createTelemetry();
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "internal",
    latencyBudget: "batch",
    telemetry,
    now: () => 8,
    call: async () => "ok",
  });
  await think("what should our strategy be?", {});
  assert.equal(telemetry.entries()[0].shape, null);
  assert.equal(telemetry.entries()[0].path, "slow");
});

test("a matched shape may tighten the surface's latency budget, never loosen it", async () => {
  const telemetry = createTelemetry();
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "internal",
    latencyBudget: "flash",
    telemetry,
    now: () => 9,
    call: async () => "ok",
  });
  await think("summarize the call", {});
  assert.equal(telemetry.entries()[0].latencyBudget, "flash");
});

test("a matched shape stricter than the surface tightens the budget and changes the engine", async () => {
  // Every rule in KNOWN_SHAPES declares "batch" today, so no real input can be
  // stricter than the surface and the tighten branch is unreachable in
  // production. Inject a synthetic stricter rule to prove the logic itself.
  //
  // The two engines are chosen so the tightening is observable in the ROUTING,
  // not merely in the log: under the surface's "batch" budget the free batch
  // engine is cheapest and wins; tightened to "flash" it no longer qualifies and
  // the pricier flash engine is the only candidate left.
  const telemetry = createTelemetry();
  const calls: string[] = [];
  const think = makeRoutedThink({
    engines: [hosted, cheapBatch],
    classification: "internal",
    latencyBudget: "batch",
    telemetry,
    now: () => 11,
    matchShape: () => ({ shape: "live-answer", pattern: /never-used/, latencyBudget: "flash" }),
    call: async (engineId) => {
      calls.push(engineId);
      return "ok";
    },
  });

  await think("anything at all", {});
  assert.equal(telemetry.entries()[0].latencyBudget, "flash");
  assert.equal(telemetry.entries()[0].shape, "live-answer");
  assert.deepEqual(calls, ["hosted"]);
});

test("without a stricter shape the same setup routes to the cheap batch engine", async () => {
  // The control for the test above: this is what the tighten branch changes.
  const calls: string[] = [];
  const think = makeRoutedThink({
    engines: [hosted, cheapBatch],
    classification: "internal",
    latencyBudget: "batch",
    now: () => 12,
    matchShape: () => ({ shape: "batchy", pattern: /never-used/, latencyBudget: "batch" }),
    call: async (engineId) => {
      calls.push(engineId);
      return "ok";
    },
  });

  await think("anything at all", {});
  assert.deepEqual(calls, ["cheap-batch"]);
});

test("a matched shape looser than the surface leaves the budget untouched", async () => {
  // The other half of the rule, at the injected level: a "batch" shape arriving
  // on a flash surface must not relax that surface to batch.
  const telemetry = createTelemetry();
  const calls: string[] = [];
  const think = makeRoutedThink({
    engines: [hosted, cheapBatch],
    classification: "internal",
    latencyBudget: "flash",
    telemetry,
    now: () => 13,
    matchShape: () => ({ shape: "summarize", pattern: /never-used/, latencyBudget: "batch" }),
    call: async (engineId) => {
      calls.push(engineId);
      return "ok";
    },
  });

  await think("anything at all", {});
  assert.equal(telemetry.entries()[0].latencyBudget, "flash");
  assert.deepEqual(calls, ["hosted"]);
});

test("an error other than RouteRefusedError propagates instead of degrading to null", async () => {
  const think = makeRoutedThink({
    engines: [hosted],
    classification: "internal",
    latencyBudget: "batch",
    call: async () => {
      throw new Error("boom");
    },
  });
  await assert.rejects(think("summarize the call", {}), /boom/);
});
