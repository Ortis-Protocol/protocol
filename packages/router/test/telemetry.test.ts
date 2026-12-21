import { test } from "node:test";
import assert from "node:assert/strict";
import { createTelemetry } from "../src/telemetry";
import type { RoutingRecord } from "../src/telemetry";
import type { RouteDecision, RouteRequest } from "../src/types";

const request: RouteRequest = { shape: "summarize", classification: "internal", latencyBudget: "batch" };
const decision: RouteDecision = { engineId: "cheap", path: "fast", reason: "because", costScore: 6 };

test("records a decision with its request context", () => {
  const t = createTelemetry();
  const rec = t.record(request, decision, 1000);
  assert.equal(rec.engineId, "cheap");
  assert.equal(rec.shape, "summarize");
  assert.equal(rec.path, "fast");
  assert.equal(rec.refused, false);
  assert.equal(rec.at, 1000);
  assert.equal(t.entries().length, 1);
});

test("records a refusal with no engine", () => {
  const t = createTelemetry();
  const rec = t.recordRefusal(request, "no engine qualified", 2000);
  assert.equal(rec.refused, true);
  assert.equal(rec.engineId, null);
  assert.equal(rec.reason, "no engine qualified");
});

test("forwards every record to the sink", () => {
  const seen: string[] = [];
  const t = createTelemetry((r) => seen.push(r.reason));
  t.record(request, decision, 1);
  t.recordRefusal(request, "nope", 2);
  assert.deepEqual(seen, ["because", "nope"]);
});

test("the buffer is capped and drops the oldest entries first", () => {
  const t = createTelemetry(undefined, 3);
  for (let at = 1; at <= 5; at += 1) t.record(request, decision, at);
  const entries = t.entries();
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((r) => r.at),
    [3, 4, 5],
  );
});

test("the cap still forwards dropped records to the sink", () => {
  // The buffer is a rolling window, not the archive. Nothing may be lost from
  // the sink just because it aged out of memory.
  const seen: number[] = [];
  const t = createTelemetry((r) => seen.push(r.at), 2);
  for (let at = 1; at <= 4; at += 1) t.record(request, decision, at);
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.equal(t.entries().length, 2);
});

test("the default cap is 1000", () => {
  const t = createTelemetry();
  for (let at = 1; at <= 1001; at += 1) t.record(request, decision, at);
  assert.equal(t.entries().length, 1000);
  assert.equal(t.entries()[0].at, 2);
});

test("a non-positive or fractional cap is rejected", () => {
  assert.throws(() => createTelemetry(undefined, 0), RangeError);
  assert.throws(() => createTelemetry(undefined, -1), RangeError);
  assert.throws(() => createTelemetry(undefined, 2.5), RangeError);
});

test("entries returns a copy the caller cannot use to rewrite the log", () => {
  const t = createTelemetry();
  t.record(request, decision, 1);
  const first = t.entries();
  (first as RoutingRecord[]).push({ ...first[0], at: 999 });
  assert.equal(t.entries().length, 1);
  assert.notEqual(t.entries(), first);
});

test("a pushed record is frozen, so buffer and sink cannot diverge", () => {
  // The sink receives the SAME reference the buffer holds. A sink that batches
  // and serialises later must not be able to emit a mutated record.
  let fromSink: RoutingRecord | undefined;
  const t = createTelemetry((r) => {
    fromSink = r;
  });
  const returned = t.record(request, decision, 1);
  assert.ok(Object.isFrozen(returned));
  assert.equal(fromSink, returned);
  assert.throws(() => {
    (returned as { engineId: string | null }).engineId = "attacker";
  }, TypeError);
  assert.equal(t.entries()[0].engineId, "cheap");
});
