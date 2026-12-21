import { test } from "node:test";
import assert from "node:assert/strict";
import { getPreset, safeParseManifest } from "@ortis-protocol/protocol";
import { planDeployment, mergeDeployment, type CommunityInput, type FactoryResult } from "../src/deploy.js";

const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");

const INPUT: CommunityInput = {
  preset: "town",
  slug: "waren",
  name: "Waren (Müritz)",
  domain: "waren.example",
  chainId: 100,
  rpc: "$GNOSIS_RPC",
  attesterFounders: [addr(1), addr(2), addr(3)],
  citizenFounders: [addr(1), addr(4), addr(5)],
  safe: addr(6),
  coordinator: { address: addr(7), pubKey: { x: "123", y: "456" } },
  registry: addr(8),
};

const RESULT: FactoryResult = {
  slug: "waren",
  chainId: 100,
  maciVersion: "2.5.0",
  communityId: "0xabc",
  contracts: {
    citizenNft: addr(10),
    attesterNft: addr(11),
    governor: addr(12),
    timelock: addr(13),
    maci: addr(14),
    safe: addr(6),
    gatekeeper: addr(15),
  },
};

test("plan: the factory config carries the preset's deploy plan verbatim plus the community facts", () => {
  const { factoryConfig } = planDeployment(INPUT);
  assert.deepEqual(factoryConfig.deployPlan, getPreset("town").deploy);
  assert.equal(factoryConfig.slug, "waren");
  assert.equal(factoryConfig.safe, INPUT.safe);
  assert.equal(factoryConfig.manifestURI, "https://waren.example/.well-known/netizen.json");
  assert.equal(factoryConfig.votingPeriodSeconds, 3600);
  assert.equal(factoryConfig.registry, INPUT.registry);
  assert.equal(factoryConfig.skipVk, false);
});

test("plan: the pre-deploy manifest validates and contains no chain or contracts", () => {
  const { manifest } = planDeployment(INPUT);
  assert.equal(manifest.id, "waren");
  assert.equal(manifest.name, "Waren (Müritz)");
  assert.equal(manifest.chain, undefined);
  assert.equal(manifest.contracts, undefined);
  assert.equal(safeParseManifest(manifest).success, true);
});

test("plan: rejects an unknown preset", () => {
  assert.throws(() => planDeployment({ ...INPUT, preset: "kingdom" as never }), /unknown preset/i);
});

test("plan: rejects fewer than 3 founders", () => {
  assert.throws(
    () => planDeployment({ ...INPUT, citizenFounders: [addr(1), addr(2)] }),
    />=3 citizenFounders/,
  );
});

test("plan: rejects a malformed address", () => {
  assert.throws(() => planDeployment({ ...INPUT, safe: "0x123" }), /address/);
});

test("merge: folds chain + contracts into the manifest and stamps the MACI version", () => {
  const { manifest } = planDeployment(INPUT);
  const merged = mergeDeployment(manifest, RESULT, INPUT);
  assert.deepEqual(merged.chain, { chainId: 100, rpc: "$GNOSIS_RPC" });
  assert.deepEqual(merged.contracts, RESULT.contracts);
  assert.equal((merged.governance as Record<string, unknown>).maciVersion, "2.5.0");
  assert.equal(safeParseManifest(merged).success, true);
});

test("merge: rejects a slug mismatch — wrong factory output for this community", () => {
  const { manifest } = planDeployment(INPUT);
  assert.throws(() => mergeDeployment(manifest, { ...RESULT, slug: "roebel" }, INPUT), /slug/);
});

test("merge: rejects a chainId mismatch", () => {
  const { manifest } = planDeployment(INPUT);
  assert.throws(() => mergeDeployment(manifest, { ...RESULT, chainId: 8453 }, INPUT), /chainId/);
});

test("merge: rejects an incomplete contracts block", () => {
  const { manifest } = planDeployment(INPUT);
  const broken = structuredClone(RESULT) as FactoryResult & { contracts: Record<string, string> };
  delete broken.contracts.governor;
  assert.throws(() => mergeDeployment(manifest, broken, INPUT), /governor/);
});

test("merge: rejects a malformed contract address", () => {
  const { manifest } = planDeployment(INPUT);
  const broken = structuredClone(RESULT);
  broken.contracts.maci = "not-an-address";
  assert.throws(() => mergeDeployment(manifest, broken, INPUT), /address/);
});
