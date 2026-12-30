import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NetizenManifestSchema } from "@ortis-protocol/protocol";
import { renderCaddyfile, renderComposeYml } from "../src/render.js";

const base = JSON.parse(readFileSync(fileURLToPath(new URL("../../protocol/examples/roebel.netizen.json", import.meta.url)), "utf8"));
const index = base.services.indexer.publicRead;
const withSignup = (signup: unknown) => ({ ...base, services: { ...base.services, signup } });

test("sign-up is routed to relay-sync before the index catch-all", () => {
  const m = NetizenManifestSchema.parse(withSignup({ url: `${index}/signup`, perDay: 20 }));
  const caddy = renderCaddyfile(m);
  assert.match(caddy, /handle \/signup\* \{\n\s+reverse_proxy relay-sync:8090/);
  assert.ok(caddy.indexOf("relay-sync:8090") < caddy.indexOf("reverse_proxy indexer:8080"));
  const compose = renderComposeYml(m);
  assert.match(compose, /SIGNUP_PORT: "8090"/);
  assert.match(compose, /SIGNUP_PER_DAY: "20"/);
});

test("a node that does not declare sign-up exposes nothing", () => {
  const m = NetizenManifestSchema.parse(base);
  assert.doesNotMatch(renderCaddyfile(m), /signup|relay-sync/);
  assert.doesNotMatch(renderComposeYml(m), /SIGNUP_/);
});

test("the declared address must be the one the node serves", () => {
  assert.equal(NetizenManifestSchema.safeParse(withSignup({ url: "https://elsewhere.example/signup" })).success, false);
});
