import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseManifest, safeParseManifest } from "../src/manifest.js";

const roebel = JSON.parse(
  readFileSync(fileURLToPath(new URL("../examples/roebel.netizen.json", import.meta.url)), "utf8"),
);

const testnode = JSON.parse(
  readFileSync(fileURLToPath(new URL("../examples/testnode.netizen.json", import.meta.url)), "utf8"),
);

test("the Röbel dogfood manifest validates against the schema", () => {
  const m = parseManifest(roebel);
  assert.equal(m.id, "roebel");
  // Röbel declares the full civic stack; the non-null assertions are the point —
  // these sections are optional in the schema (see the minimal-node tests) but a
  // town manifest must have them.
  assert.equal(m.chain!.chainId, 100);
  assert.equal(m.identity!.relyingParties.length, 4);
  assert.equal(m.identity!.federation.trustedIssuers.length, 0);
});

test("rejects an inline secret where a reference is required", () => {
  const bad = { ...roebel, chain: { ...roebel.chain, rpc: "not-a-url-and-not-a-ref" } };
  assert.equal(safeParseManifest(bad).success, false);
});

test("rejects a missing required section", () => {
  // `services` is required: a node with no services is not a node.
  const bad = { ...roebel };
  delete (bad as Record<string, unknown>).services;
  assert.equal(safeParseManifest(bad).success, false);
});

test("a MINIMAL node validates — the civic stack is optional", () => {
  // The contributor case. A relay that federates is a legitimate node, and must
  // not have to invent a Safe, a MACI deployment and six contract addresses to
  // be expressible. If this test ever fails, forking got harder.
  const minimal = {
    nsp: "0",
    manifestVersion: "1.0.0",
    id: "contributor-node",
    name: "A Contributor's Node",
    services: {
      host: { provider: "hetzner", region: "eu-central" },
      chat: { nostr: { relay: "wss://relay.example.org" } },
    },
  };
  const parsed = safeParseManifest(minimal);
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues ?? []));
});

test("a minimal node may still federate", () => {
  const minimal = {
    nsp: "0",
    manifestVersion: "1.0.0",
    id: "contributor-node",
    name: "A Contributor's Node",
    services: { host: { provider: "hetzner", region: "eu-central" } },
    peers: [
      {
        id: "roebel",
        name: "Röbel / Müritz",
        relay: "wss://relay.roebel.app",
        kinds: [0, 1],
        why: "Genesis node — mirror its public civic record",
      },
    ],
  };
  assert.equal(safeParseManifest(minimal).success, true);
});

test("rejects an unknown nsp version", () => {
  const bad = { ...roebel, nsp: "99" };
  assert.equal(safeParseManifest(bad).success, false);
});

test("a node can be any sovereign entity type (town, individual, business, club, agent, ...)", () => {
  assert.equal(parseManifest(roebel).type, "community");
  for (const t of ["individual", "business", "club", "institution", "agent", "town"]) {
    assert.equal(safeParseManifest({ ...roebel, type: t }).success, true, `type ${t} should be valid`);
  }
  // type is optional (a bare node is still valid)
  const noType = { ...roebel };
  delete (noType as Record<string, unknown>).type;
  assert.equal(safeParseManifest(noType).success, true);
});

test("v2 coverage fields parse — AA infra, data backend, sovereign AI, openDesk suite", () => {
  const m = parseManifest(roebel);
  assert.equal(m.identity!.authBridge.bundlerRpc, "$GNOSIS_BUNDLER_RPC");
  assert.equal(m.services.backend?.provider, "supabase");
  assert.equal(m.ai?.selfHosted, false);
  // the full openDesk suite is expressible (optional) — a node declares its subset
  const withSuite = {
    ...roebel,
    services: {
      ...roebel.services,
      workspace: { ...roebel.services.workspace, mail: "https://mail.roebel.app", wiki: "https://wiki.roebel.app", video: "https://meet.roebel.app", project: "https://project.roebel.app" },
    },
  };
  assert.equal(safeParseManifest(withSuite).success, true);
});

test("rejects treasury splits that do not sum to 100", () => {
  const bad = { ...roebel, treasury: { ...roebel.treasury, splits: { reserve: 50, ops: 30, dividend: 10 } } };
  assert.equal(safeParseManifest(bad).success, false);
});

test("the Röbel manifest adopts the OSP-12 decision record with default kinds", () => {
  const m = parseManifest(roebel);
  assert.ok(m.record, "roebel example must declare the record block");
  assert.equal(m.record!.decisions.kinds.transition, 2100);
  assert.equal(m.record!.decisions.kinds.cycle, 32106);
  // adopting the grammar means indexing it — the six kinds are in the indexer set
  for (const k of [2100, 32100, 32103, 32104, 32105, 32106]) {
    assert.ok(m.services.indexer!.kinds.includes(k), `indexer must include kind ${k}`);
  }
});

test("record agents use watcher-style slugs and default staleAfterDays", () => {
  const withAgents = {
    ...roebel,
    record: {
      decisions: {
        agents: { editor: { agent: "mecky-editor" }, impact: { agent: "mecky-impact" } },
      },
    },
  };
  const m = parseManifest(withAgents);
  assert.equal(m.record!.decisions.agents!.editor!.staleAfterDays, 180);
  assert.deepEqual(m.record!.decisions.agents!.impact!.audiences,
    ["anwohner", "gewerbe", "vereine", "verwaltung"]);
});

test("a bad audience or an uppercase agent slug is rejected", () => {
  const badAudience = {
    ...roebel,
    record: { decisions: { agents: { impact: { agent: "mecky-impact", audiences: ["touristen"] } } } },
  };
  assert.equal(safeParseManifest(badAudience).success, false);
  const badSlug = {
    ...roebel,
    record: { decisions: { agents: { editor: { agent: "Mecky" } } } },
  };
  assert.equal(safeParseManifest(badSlug).success, false);
});

test("a node without a record block still validates — the grammar is optional", () => {
  const bare = { ...roebel } as Record<string, unknown>;
  delete bare.record;
  assert.equal(safeParseManifest(bare).success, true);
});

// ---- services.buzz (line B: the agentic workspace, stock block/buzz) ----

const buzzBlock = {
  url: "https://buzz.roebel.app",
  imageTag: "sha-3e48f1b",
  ownerPubkey: "a".repeat(64),
  agentPubkeys: ["b".repeat(64)],
  secrets: {
    postgresPassword: "$BUZZ_POSTGRES_PASSWORD",
    redisPassword: "$BUZZ_REDIS_PASSWORD",
    s3AccessKey: "$BUZZ_S3_ACCESS_KEY",
    s3SecretKey: "$BUZZ_S3_SECRET_KEY",
    relayPrivateKey: "$BUZZ_RELAY_PRIVATE_KEY",
    gitHookHmac: "$BUZZ_GIT_HOOK_HMAC_SECRET",
  },
};

test("a buzz-declaring manifest validates", () => {
  const withBuzz = { ...roebel, services: { ...roebel.services, buzz: buzzBlock } };
  const m = parseManifest(withBuzz);
  assert.equal(m.services.buzz!.imageTag, "sha-3e48f1b");
});

test("buzz refuses an unpinned image tag — main would make every deploy a different Buzz", () => {
  const bad = { ...roebel, services: { ...roebel.services, buzz: { ...buzzBlock, imageTag: "main" } } };
  assert.equal(safeParseManifest(bad).success, false);
  const alsoBad = { ...roebel, services: { ...roebel.services, buzz: { ...buzzBlock, imageTag: "v0.5.2" } } };
  assert.equal(safeParseManifest(alsoBad).success, false);
});

test("buzz refuses an inline secret and an npub owner", () => {
  const inline = {
    ...roebel,
    services: { ...roebel.services, buzz: { ...buzzBlock, secrets: { ...buzzBlock.secrets, redisPassword: "hunter2" } } },
  };
  assert.equal(safeParseManifest(inline).success, false);
  const npubOwner = { ...roebel, services: { ...roebel.services, buzz: { ...buzzBlock, ownerPubkey: "npub1" + "a".repeat(59) } } };
  assert.equal(safeParseManifest(npubOwner).success, false);
});

test("buzz without its secrets block is rejected — it would crash-loop on first boot", () => {
  const { secrets: _drop, ...noSecrets } = buzzBlock;
  const bad = { ...roebel, services: { ...roebel.services, buzz: noSecrets } };
  assert.equal(safeParseManifest(bad).success, false);
});

// ---- services.buzz.acpAgents (resident agents — Autar M1) ----

const meckyResident = {
  name: "mecky",
  privateKey: "$BUZZ_MECKY_PRIVATE_KEY",
  anthropicApiKey: "$ANTHROPIC_API_KEY",
  image: "netizen/buzz-acp:v0.5.2",
};

function withAcpAgents(agents: unknown) {
  return { ...roebel, services: { ...roebel.services, buzz: { ...buzzBlock, acpAgents: agents } } };
}

test("a resident agent declaration validates", () => {
  const m = parseManifest(withAcpAgents([meckyResident]));
  assert.equal(m.services.buzz!.acpAgents![0].name, "mecky");
});

test("a resident agent with an inline key is rejected — an identity must never enter git", () => {
  const inlineKey = withAcpAgents([{ ...meckyResident, privateKey: "deadbeef".repeat(8) }]);
  assert.equal(safeParseManifest(inlineKey).success, false);
});

test("a resident agent image must be pinned — latest would make every boot a different harness", () => {
  const latest = withAcpAgents([{ ...meckyResident, image: "netizen/buzz-acp:latest" }]);
  assert.equal(safeParseManifest(latest).success, false);
  const upstream = withAcpAgents([{ ...meckyResident, image: "ghcr.io/block/buzz:sha-3e48f1b" }]);
  assert.equal(safeParseManifest(upstream).success, false);
});

test("a resident agent name must be a lowercase slug — it names the container and the volume", () => {
  const bad = withAcpAgents([{ ...meckyResident, name: "Mecky Roebel" }]);
  assert.equal(safeParseManifest(bad).success, false);
});

test("authBridge.chains and signer parse and round-trip", () => {
  const withSignerAndChains = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        chains: [100, 8453],
        signer: {
          url: "https://signer.example.org",
          masterKey: "$SIGNER_MASTER_KEY",
          enabled: true,
        },
      },
    },
  };
  const m = parseManifest(withSignerAndChains);
  assert.deepEqual(m.identity!.authBridge.chains, [100, 8453]);
  assert.equal(m.identity!.authBridge.signer!.url, "https://signer.example.org");
  assert.equal(m.identity!.authBridge.signer!.masterKey, "$SIGNER_MASTER_KEY");
  assert.equal(m.identity!.authBridge.signer!.enabled, true);
});

test("authBridge.signer rejects inline secrets (not refs)", () => {
  const badSigner = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        signer: {
          url: "https://signer.example.org",
          masterKey: "0xdeadbeef",
          enabled: true,
        },
      },
    },
  };
  assert.equal(safeParseManifest(badSigner).success, false);
});

test("OSP-8: accepts corpus entries and pinnedRoles that reference declared roles", () => {
  const minimalManifest = {
    nsp: "0",
    manifestVersion: "1.0.0",
    id: "test-node",
    name: "Test Node",
    services: {
      host: { provider: "hetzner", region: "eu-central" },
    },
  };

  const withCorpusAndPinned = {
    ...minimalManifest,
    ai: {
      gateway: "litellm",
      selfHosted: true,
      gpuHost: "gpu.example.org",
      // Declared, never derived from gpuHost — two nodes sharing one GPU rail
      // must not end up with the same gateway hostname.
      gatewayHost: "ai.example.org",
      models: { chat: "anthropic/claude-sonnet-5", "sovereign-chat": "pinned", embed: "pinned" },
      sovereignty: {
        tier: "eu-gpu",
        model: "utter-project/EuroLLM-9B-Instruct",
        dataEgressPolicy: "citizen-linked-pinned-local",
        pinnedRoles: ["sovereign-chat", "embed"],
      },
      corpus: [
        { id: "ratsprotokolle", description: "Protokolle der Stadtvertretung", visibility: "public" },
      ],
    },
  };

  const m = parseManifest(withCorpusAndPinned);
  assert.equal(m.ai?.corpus?.length, 1);
  assert.equal(m.ai?.corpus?.[0].id, "ratsprotokolle");
  assert.deepEqual(m.ai?.sovereignty?.pinnedRoles, ["sovereign-chat", "embed"]);
  assert.equal(m.ai?.gatewayHost, "ai.example.org");
});

test("OSP-8: rejects a pinnedRole that is not a declared model role", () => {
  const minimalManifest = {
    nsp: "0",
    manifestVersion: "1.0.0",
    id: "test-node",
    name: "Test Node",
    services: {
      host: { provider: "hetzner", region: "eu-central" },
    },
  };

  const withBadPinned = {
    ...minimalManifest,
    ai: {
      gateway: "litellm",
      selfHosted: true,
      gpuHost: "gpu.example.org",
      models: { chat: "anthropic/claude-sonnet-5", "sovereign-chat": "pinned", embed: "pinned" },
      sovereignty: {
        tier: "eu-gpu",
        model: "utter-project/EuroLLM-9B-Instruct",
        dataEgressPolicy: "citizen-linked-pinned-local",
        pinnedRoles: ["sovereign-chat", "ghost-role"],
      },
    },
  };

  assert.equal(safeParseManifest(withBadPinned).success, false);
});

test("OSP-8: rejects an unknown corpus visibility", () => {
  const minimalManifest = {
    nsp: "0",
    manifestVersion: "1.0.0",
    id: "test-node",
    name: "Test Node",
    services: {
      host: { provider: "hetzner", region: "eu-central" },
    },
  };

  const withBadVisibility = {
    ...minimalManifest,
    ai: {
      gateway: "litellm",
      selfHosted: true,
      gpuHost: "gpu.example.org",
      models: { chat: "anthropic/claude-sonnet-5" },
      sovereignty: {
        tier: "eu-gpu",
        model: "utter-project/EuroLLM-9B-Instruct",
        dataEgressPolicy: "citizen-linked-pinned-local",
      },
      corpus: [
        { id: "ratsprotokolle", description: "Protokolle der Stadtvertretung", visibility: "secret" as any },
      ],
    },
  };

  assert.equal(safeParseManifest(withBadVisibility).success, false);
});

test("services.dns enforces the secret-reference rule on apiKey", () => {
  const withDns = {
    ...roebel,
    services: { ...roebel.services, dns: { provider: "ionos", zone: "roebel.app", apiKey: "$IONOS_API_KEY" } },
  };
  assert.equal(safeParseManifest(withDns).success, true);
  const inline = {
    ...roebel,
    services: { ...roebel.services, dns: { provider: "ionos", zone: "roebel.app", apiKey: "prefix.rawsecret" } },
  };
  assert.equal(safeParseManifest(inline).success, false);
});

test("host.ip accepts an IPv4 and rejects garbage; governance.maciVersion round-trips", () => {
  const good = {
    ...roebel,
    services: { ...roebel.services, host: { ...roebel.services.host, ip: "178.105.19.80" } },
    governance: { ...roebel.governance, maciVersion: "2.5.0" },
  };
  const m = parseManifest(good);
  assert.equal(m.services.host.ip, "178.105.19.80");
  assert.equal(m.governance!.maciVersion, "2.5.0");
  const bad = {
    ...roebel,
    services: { ...roebel.services, host: { ...roebel.services.host, ip: "not-an-ip" } },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

// OSP-8: `ai.tuning` — a reserved, committed-but-gated roadmap block. Declaring
// it early keeps the schema honest about intent (spec §6.3: fine-tuning is
// gated on AI Act deployer-vs-provider counsel + a leakage review), while
// `enabled` can only ever be `false` until that gate clears.
test("OSP-8: ai.tuning round-trips when declared disabled — the reserved, gated block", () => {
  const withTuning = {
    ...roebel,
    ai: { ...roebel.ai, tuning: { enabled: false } },
  };
  const m = parseManifest(withTuning);
  assert.equal(m.ai?.tuning?.enabled, false);
});

test("OSP-8: rejects ai.tuning.enabled: true — the gate has not cleared", () => {
  const withTuningEnabled = {
    ...roebel,
    ai: { ...roebel.ai, tuning: { enabled: true } },
  };
  assert.equal(safeParseManifest(withTuningEnabled).success, false);
});

// ---------------------------------------------------------------------------
// authBridge.bundler — one Alto rail per declared chain (OSP-1, Accounts
// spec §3.3/§3.4). Same shape rules as `signer` above: round-trips, strict.
// ---------------------------------------------------------------------------

test("authBridge.bundler round-trips (enabled + image override)", () => {
  const withBundler = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        chains: [100, 8453],
        bundler: { enabled: true, image: "ghcr.io/pimlicolabs/alto:v1.2.7" },
      },
    },
  };
  const m = parseManifest(withBundler);
  assert.equal(m.identity!.authBridge.bundler!.enabled, true);
  assert.equal(m.identity!.authBridge.bundler!.image, "ghcr.io/pimlicolabs/alto:v1.2.7");
});

test("authBridge.bundler is optional and defaults to nothing declared", () => {
  const m = parseManifest(roebel);
  assert.equal(m.identity!.authBridge.bundler, undefined);
});

test("authBridge.bundler rejects unknown keys (strict)", () => {
  const bad = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        bundler: { enabled: true, executorKey: "$SOME_KEY" },
      },
    },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

test("authBridge.rpc round-trips per-chain RPC keyed by chainId string (url or secret ref)", () => {
  const withRpc = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        chains: [100, 8453],
        rpc: { "8453": "$BASE_RPC", "42161": "https://arb1.arbitrum.io/rpc" },
      },
    },
  };
  const m = parseManifest(withRpc);
  assert.equal(m.identity!.authBridge.rpc!["8453"], "$BASE_RPC");
  assert.equal(m.identity!.authBridge.rpc!["42161"], "https://arb1.arbitrum.io/rpc");
});

test("authBridge.rpc rejects an inline value that is neither a URL nor a secret reference", () => {
  const bad = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        rpc: { "8453": "not-a-url-and-not-a-ref" },
      },
    },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

test("authBridge.rpc rejects a non-numeric key — a typo'd chainId must not be silently ignored (M7)", () => {
  const bad = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        chains: [100, 8453],
        rpc: { "base": "$BASE_RPC" },
      },
    },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

test("authBridge.chains rejects a duplicate chainId — it would render a duplicate compose service key (M6)", () => {
  const bad = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, chains: [100, 8453, 100] },
    },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

test("authBridge.chains accepts distinct chain IDs (no false positive from the dedupe check)", () => {
  const good = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, chains: [100, 8453, 42161] },
    },
  };
  assert.equal(safeParseManifest(good).success, true);
});

// ---------------------------------------------------------------------------
// authBridge.paymaster — a per-chain map (chainId string -> address), not a
// single global address: a paymaster is deployed separately per chain, and
// the future EIP-712 domain bump needs a chainId -> paymaster lookup, not a
// constant. Reserved: not consumed by render or the signer yet.
// ---------------------------------------------------------------------------

test("authBridge.paymaster round-trips a per-chain address map keyed by chainId string", () => {
  const withPaymaster = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        chains: [100, 8453],
        paymaster: { "100": "0x1111111111111111111111111111111111111111", "8453": "0x2222222222222222222222222222222222222222" },
      },
    },
  };
  const m = parseManifest(withPaymaster);
  assert.equal(m.identity!.authBridge.paymaster!["100"], "0x1111111111111111111111111111111111111111");
  assert.equal(m.identity!.authBridge.paymaster!["8453"], "0x2222222222222222222222222222222222222222");
});

test("authBridge.paymaster rejects a non-numeric key and a non-address value", () => {
  const badKey = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, paymaster: { base: "0x1111111111111111111111111111111111111111" } },
    },
  };
  assert.equal(safeParseManifest(badKey).success, false);

  const badValue = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, paymaster: { "100": "not-an-address" } },
    },
  };
  assert.equal(safeParseManifest(badValue).success, false);
});

// ---------------------------------------------------------------------------
// authBridge.sponsorship — the signer's /v1/sponsor endpoint (fail-closed
// per-chain budgets + EIP-712 vouchers). Declaring this is what turns
// `packages/signer`'s Task 3 policy plane into a reachable rendered node.
// ---------------------------------------------------------------------------

test("authBridge.sponsorship round-trips enabled + signerKey + budgets + maxVoucherWei", () => {
  const withSponsorship = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        sponsorship: {
          enabled: true,
          signerKey: "$SIGNER_SPONSOR_KEY",
          budgets: [{ chainId: 100, dailyCapWei: "2000000000000000000" }],
          maxVoucherWei: "30000000000000000",
        },
      },
    },
  };
  const m = parseManifest(withSponsorship);
  const s = m.identity!.authBridge.sponsorship!;
  assert.equal(s.enabled, true);
  assert.equal(s.signerKey, "$SIGNER_SPONSOR_KEY");
  assert.deepEqual(s.budgets, [{ chainId: 100, dailyCapWei: "2000000000000000000" }]);
  assert.equal(s.maxVoucherWei, "30000000000000000");
});

test("authBridge.sponsorship is optional and defaults to nothing declared", () => {
  const m = parseManifest(roebel);
  assert.equal(m.identity!.authBridge.sponsorship, undefined);
});

test("authBridge.sponsorship rejects unknown keys (strict) and an inline signerKey", () => {
  const badKeys = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, sponsorship: { enabled: true, sponsorKey: "$X" } },
    },
  };
  assert.equal(safeParseManifest(badKeys).success, false);

  const inlineKey = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, sponsorship: { enabled: true, signerKey: "0xdeadbeef" } },
    },
  };
  assert.equal(safeParseManifest(inlineKey).success, false);
});

// ---------------------------------------------------------------------------
// testnode.netizen.json — the fixture the paymaster tranche closes a gap on.
// A prior tranche shipped a bundler that could never boot precisely because
// no fixture exercised its render path (`netizen render` was never asked to
// build it against real input). This is that fixture: a real `authBridge`
// with `provider: "netizen"`, two chains, a signer, a bundler rail, gas
// sponsorship, and a paymaster map, all wired together — not just each
// piece round-tripped in isolation against a synthetic manifest.
// ---------------------------------------------------------------------------

test("the test-node fixture (full authBridge: signer, bundler, sponsorship, paymaster) validates against the schema", () => {
  const m = parseManifest(testnode);
  assert.equal(m.id, "testnode");
  assert.equal(m.identity!.authBridge.provider, "netizen");
  assert.deepEqual(m.identity!.authBridge.chains, [100, 8453]);
  assert.equal(m.identity!.authBridge.signer!.masterKey, "$SIGNER_MASTER_KEY");
  assert.equal(m.identity!.authBridge.bundler!.enabled, true);
  assert.equal(m.identity!.authBridge.sponsorship!.signerKey, "$SIGNER_SPONSOR_KEY");
  assert.equal(m.identity!.authBridge.sponsorship!.budgets!.length, 2);
  assert.equal(m.identity!.authBridge.paymaster!["100"], "0x1111111111111111111111111111111111111111");
  assert.equal(m.identity!.authBridge.paymaster!["8453"], "0x2222222222222222222222222222222222222222");
});

test("authBridge.sponsorship.budgets rejects a non-decimal dailyCapWei", () => {
  const bad = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        sponsorship: { enabled: true, signerKey: "$SIGNER_SPONSOR_KEY", budgets: [{ chainId: 100, dailyCapWei: "not-a-number" }] },
      },
    },
  };
  assert.equal(safeParseManifest(bad).success, false);
});

// ---- services.buzz (line B: the agentic workspace, stock block/buzz) ----


test("a buzz-declaring manifest validates — and the testnode fixture exercises the rail", () => {
  const withBuzz = { ...roebel, services: { ...roebel.services, buzz: buzzBlock } };
  const m = parseManifest(withBuzz);
  assert.equal(m.services.buzz!.imageTag, "sha-3e48f1b");
  // The example-manifest fixture rule: every new rendered service appears in one.
  const t = parseManifest(testnode);
  assert.equal(t.services.buzz!.url, "https://buzz.testnode.example");
  assert.equal(t.services.buzz!.agentPubkeys!.length, 1);
});

test("a resident agent declaration validates — and the testnode fixture exercises the rail", () => {
  const m = parseManifest(withAcpAgents([meckyResident]));
  assert.equal(m.services.buzz!.acpAgents![0].name, "mecky");
  // The example-manifest fixture rule: every new rendered service appears in one.
  const t = parseManifest(testnode);
  assert.equal(t.services.buzz!.acpAgents![0].name, "testagent");
});


test("OSP-20: sealed kinds can be neither indexed nor federated", () => {
  const indexed = structuredClone(roebel);
  indexed.services.indexer.kinds.push(1059);
  const r = safeParseManifest(indexed);
  assert.equal(r.success, false);
  assert.match(JSON.stringify(r), /named readers only/);

  const federated = structuredClone(roebel);
  federated.peers[0].kinds.push(13);
  assert.equal(safeParseManifest(federated).success, false);
});
