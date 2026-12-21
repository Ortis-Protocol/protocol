import { test } from "node:test";
import assert from "node:assert/strict";
import { NetizenManifestSchema } from "../src/manifest";

// The minimum manifest NetizenManifestSchema accepts: nsp, manifestVersion, id,
// name and services (services.host is required). Verified against the schema on
// 2026-08-11 — do not trim further, every field here is load-bearing.
const base = {
  nsp: "0",
  manifestVersion: "1.0.0",
  id: "test-node",
  name: "Test",
  services: { host: { provider: "hetzner", region: "eu-central" } },
};

function withAi(engines: unknown[]) {
  return {
    ...base,
    ai: { gateway: "litellm", models: { chat: "claude-opus-5" }, engines },
  };
}

const hostedFlash = {
  id: "haiku",
  endpoint: "https://api.anthropic.com",
  api: "anthropic",
  model: "claude-haiku-4-5",
  // secretRef is a STRING matching /^(\$[A-Z0-9_]+|vault:[\w./-]+)$/ — an object
  // here is rejected. Never an inline key value.
  apiKey: "$ANTHROPIC_API_KEY",
  selfHosted: false,
  classificationCeiling: "internal",
  latencyClass: "flash",
  measuredTtftMs: 550,
  pricePerMTokIn: 1.0,
  pricePerMTokOut: 5.0,
  contextLimit: 200000,
};

test("accepts a well-formed hosted engine", () => {
  const parsed = NetizenManifestSchema.safeParse(withAi([hostedFlash]));
  assert.equal(parsed.success, true);
});

test("rejects a hosted engine claiming a sensitive ceiling", () => {
  const parsed = NetizenManifestSchema.safeParse(
    withAi([{ ...hostedFlash, classificationCeiling: "sensitive" }]),
  );
  assert.equal(parsed.success, false);
  const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join(" ");
  assert.match(message, /self-hosted/);
});

test("accepts a self-hosted engine with a sensitive ceiling", () => {
  const parsed = NetizenManifestSchema.safeParse(
    withAi([
      {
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
      },
    ]),
  );
  assert.equal(parsed.success, true);
});

test("rejects duplicate engine ids", () => {
  const parsed = NetizenManifestSchema.safeParse(withAi([hostedFlash, { ...hostedFlash }]));
  assert.equal(parsed.success, false);
});
