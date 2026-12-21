import { test } from "node:test";
import assert from "node:assert/strict";
import { classificationRank, latencyRank, RouteRefusedError } from "../src/types";

test("classification ranks ascend from public to sensitive", () => {
  assert.ok(classificationRank("public") < classificationRank("internal"));
  assert.ok(classificationRank("internal") < classificationRank("sensitive"));
});

test("latency ranks ascend from flash to batch", () => {
  assert.ok(latencyRank("flash") < latencyRank("interactive"));
  assert.ok(latencyRank("interactive") < latencyRank("batch"));
});

test("classificationRank throws on an unrecognised value instead of ranking it -1", () => {
  // -1 would compare as "less sensitive than everything", which is what let a
  // hosted engine serve a payload whose class the router does not understand.
  assert.throws(() => classificationRank("Sensitive" as never), RangeError);
  assert.throws(() => classificationRank("confidential" as never), /unknown classification/);
  assert.throws(() => classificationRank("" as never), RangeError);
  assert.throws(() => classificationRank(undefined as never), RangeError);
});

test("latencyRank throws on an unrecognised value", () => {
  assert.throws(() => latencyRank("Flash" as never), RangeError);
  assert.throws(() => latencyRank("realtime" as never), /unknown latency class/);
});

test("RouteRefusedError carries a reason and is an Error", () => {
  const err = new RouteRefusedError("no engine qualified");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "RouteRefusedError");
  assert.equal(err.message, "no engine qualified");
});
