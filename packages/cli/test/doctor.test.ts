import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { doctor, formatDoctorReport, detectIdpDrift, sovereigntyReport, doctorLive } from "../src/doctor.js";

const roebel = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../protocol/examples/roebel.netizen.json", import.meta.url)),
    "utf8",
  ),
);

// Endpoint coverage is asserted against a node that declares the whole suite,
// including Matrix — see test/fixtures/full-node.json.
const withMatrix = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/full-node.json", import.meta.url)), "utf8"),
);

// A fully-declared self-hosted AI node: gpuHost + gatewayHost + a pinned
// non-embed role + a pinned embed role + sovereignty.model — every static
// rule this file exercises should pass against this fixture. Mirrors the
// `aiManifest` fixture in render.test.ts so the two suites agree on shape.
const aiManifest = {
  ...roebel,
  ai: {
    ...roebel.ai,
    selfHosted: true,
    gpuHost: "gpu.example.org",
    gatewayHost: "ai.example.org",
    models: {
      "sovereign-chat": "hosted_vllm/placeholder",
      embed: "text-embedding-3-large",
      chat: "anthropic/claude-sonnet-5",
      image: "nano-banana-2-lite",
    },
    sovereignty: {
      tier: "eu-gpu",
      model: "utter-project/EuroLLM-9B-Instruct",
      dataEgressPolicy: "governance-gated",
      pinnedRoles: ["sovereign-chat", "embed"],
    },
  },
};

test("doctor reports secrets, endpoints, and plan for the node", () => {
  const r = doctor(withMatrix);
  assert.equal(r.node, "roebel");
  assert.ok(r.secretRefs.includes("$ROEBEL_ID_JWKS"));
  assert.ok(r.endpoints.some((e) => e.name === "matrix homeserver" && e.url.includes("matrix.roebel.app")));
  assert.ok(r.plan.length >= 7);
});

test("doctor surfaces sovereignty warnings (thirdweb bridge, off-node AI)", () => {
  const r = doctor(roebel);
  assert.ok(r.warnings.some((w) => /thirdweb/.test(w)));
  assert.ok(r.warnings.some((w) => /not self-hosted/.test(w)));
});

test("formatDoctorReport is human-readable", () => {
  const out = formatDoctorReport(doctor(roebel));
  assert.match(out, /node: roebel/);
  assert.match(out, /secrets to supply/);
  assert.match(out, /plan \(\d+ steps\)/);
});

// --- manifest <-> keystone drift (the failure that bit the live node twice) ---

test("detects the issuer mismatch that broke logins on the live node", () => {
  const d = detectIdpDrift(roebel, {
    issuer: "https://roebel-id.fly.dev", // what the keystone actually served
    scopes_supported: roebel.identity.idp.scopes,
    claims_supported: roebel.identity.idp.claims,
  });
  const issuer = d.find((f) => f.field === "issuer");
  assert.ok(issuer, "issuer drift must be reported");
  assert.equal(issuer.expected, "https://id.roebel.app");
  assert.equal(issuer.actual, "https://roebel-id.fly.dev");
});

test("reports a keystone that cannot be reached at all", () => {
  const d = detectIdpDrift(roebel, null);
  assert.equal(d.length, 1);
  assert.equal(d[0].actual, "unreachable");
});

test("flags a missing groups claim — workspace authorisation depends on it", () => {
  const d = detectIdpDrift(roebel, {
    issuer: roebel.identity.idp.issuer,
    scopes_supported: roebel.identity.idp.scopes,
    claims_supported: roebel.identity.idp.claims.filter((c: string) => c !== "groups"),
  });
  assert.ok(d.some((f) => f.field === "claim:groups"));
});

test("a keystone matching the manifest reports no drift", () => {
  const d = detectIdpDrift(roebel, {
    issuer: roebel.identity.idp.issuer,
    authorization_endpoint: `${roebel.identity.idp.issuer}/auth`,
    scopes_supported: roebel.identity.idp.scopes,
    claims_supported: roebel.identity.idp.claims,
  });
  assert.deepEqual(d, []);
});

test("sovereignty is measured from the manifest, pessimistically", () => {
  const r = sovereigntyReport(roebel);
  const byLayer = Object.fromEntries(r.map((l) => [l.layer, l]));

  // The deepest lock-in: the account minter decides every citizen's ADDRESS.
  assert.equal(byLayer["identity-keys"].provider, "thirdweb");
  assert.equal(byLayer["identity-keys"].sovereign, false);
  assert.match(byLayer["identity-keys"].note, /changing it changes addresses/);

  // The app's data spine is still managed SaaS.
  assert.equal(byLayer["data"].provider, "supabase");
  assert.equal(byLayer["data"].sovereign, false);

  // What the node genuinely owns. Röbel runs relay + index only, so the
  // workspace layer reads as "none" rather than being omitted — see the
  // full-suite assertion below for the self-hosted case.
  assert.equal(byLayer["comms"].sovereign, true);
  assert.equal(byLayer["workspace"].sovereign, false);
  assert.match(byLayer["workspace"].note, /no workspace declared/);

  // Durability counts as a sovereignty layer, and it is scored from REALITY.
  // Röbel declares restic-sftp, but a declaration is not a backup: the restic
  // credentials live in the box's .env, which the manifest cannot see. With no
  // live facts supplied, the honest verdict is "unverified", not ✓. (This
  // reverses an earlier deliberate choice to score the declaration — Röbel
  // declared restic-sftp for weeks while the node reported "unconfigured", so
  // the ✓ was telling the operator their data was safe when it was not.)
  assert.equal(byLayer["durability"].sovereign, false);
  assert.match(byLayer["durability"].note, /NOT VERIFIED/);
  assert.match(byLayer["durability"].provider, /unverified/);
});

test("durability is scored from the node's own status, not the declaration", () => {
  const byLayer = (live?: Parameters<typeof sovereigntyReport>[1]) =>
    Object.fromEntries(sovereigntyReport(roebel, live).map((l) => [l.layer, l]));

  // The only path to ✓: the node itself reports the last push reached off-box.
  const ok = byLayer({ offsiteBackup: "ok" })["durability"];
  assert.equal(ok.sovereign, true);
  assert.equal(ok.provider, "self+offsite");
  assert.match(ok.note, /confirmed off-box/);

  // Declared but never configured — the exact state Röbel was in. This is the
  // case that must never read as sovereign.
  const unconfigured = byLayer({ offsiteBackup: "unconfigured" })["durability"];
  assert.equal(unconfigured.sovereign, false);
  assert.match(unconfigured.note, /NOT leaving the box/);

  // A push that ran and failed is no better than one that never ran.
  assert.equal(byLayer({ offsiteBackup: "failed" })["durability"].sovereign, false);

  // And it surfaces as a warning too, because the operator believes they are covered.
  const warned = doctor(roebel, { offsiteBackup: "unconfigured" }).warnings;
  assert.ok(warned.some((w) => /still shares the fate of the box/.test(w)));
  assert.ok(!doctor(roebel, { offsiteBackup: "ok" }).warnings.some((w) => /fate of the box/.test(w)));
});

test("a node with no backups is reported as not durable, loudly", () => {
  const bare = { ...roebel };
  delete (bare as Record<string, unknown>).operations;
  const d = doctor(bare);
  const dur = d.sovereignty.find((l) => l.layer === "durability");
  assert.equal(dur?.sovereign, false);
  assert.match(dur?.note ?? "", /NO BACKUPS DECLARED/);
  assert.ok(d.warnings.some((w) => /less sovereign than the SaaS it replaced/.test(w)));
  assert.ok(d.warnings.some((w) => /no hardening declared/.test(w)));

  // On-box-only backups are called out separately: they protect against
  // corruption, not against losing the machine.
  const onBox = { ...roebel, operations: { backup: { schedule: "02:30", retentionDays: 14, offsite: "none" } } };
  assert.ok(doctor(onBox).warnings.some((w) => /never leave the box/.test(w)));
});

test("a node that declares a workspace scores it as its own", () => {
  const byLayer = Object.fromEntries(sovereigntyReport(withMatrix).map((l) => [l.layer, l]));
  assert.equal(byLayer["workspace"].sovereign, true);
});

test("the human report shows a sovereignty score an operator can watch move", () => {
  const text = formatDoctorReport(doctor(withMatrix));
  assert.match(text, /sovereignty \(\d+\/\d+ layers under own control\)/);
  assert.match(text, /✗ identity-keys: thirdweb/);
  assert.match(text, /✓ workspace: self/);
});

// ---- services.buzz in the doctor report ----

test("a declared buzz workspace is an endpoint, counts for comms, and nags about agent keys", () => {
  const withBuzz = {
    ...roebel,
    services: {
      ...roebel.services,
      buzz: {
        url: "https://buzz.roebel.app",
        imageTag: "sha-3e48f1b",
        ownerPubkey: "a".repeat(64),
        secrets: {
          postgresPassword: "$BUZZ_POSTGRES_PASSWORD",
          redisPassword: "$BUZZ_REDIS_PASSWORD",
          s3AccessKey: "$BUZZ_S3_ACCESS_KEY",
          s3SecretKey: "$BUZZ_S3_SECRET_KEY",
          relayPrivateKey: "$BUZZ_RELAY_PRIVATE_KEY",
          gitHookHmac: "$BUZZ_GIT_HOOK_HMAC_SECRET",
        },
      },
    },
  };
  const report = doctor(withBuzz);
  assert.ok(report.endpoints.some((e) => e.name === "buzz" && e.url === "https://buzz.roebel.app"));
  const comms = report.sovereignty.find((l) => l.layer === "comms")!;
  assert.equal(comms.sovereign, true);
  assert.match(comms.note, /agentic workspace relay at https:\/\/buzz\.roebel\.app/);
  // No agentPubkeys declared -> the human-only warning fires.
  assert.ok(report.warnings.some((w) => w.includes("buzz declared without agentPubkeys")));

  // With agents declared the warning goes away.
  const withAgents = {
    ...withBuzz,
    services: {
      ...withBuzz.services,
      buzz: { ...withBuzz.services.buzz, agentPubkeys: ["b".repeat(64)] },
    },
  };
  assert.ok(!doctor(withAgents).warnings.some((w) => w.includes("buzz declared without")));

  // Undeclared -> no buzz endpoint, comms note unchanged. (The canonical
  // manifest now declares buzz, so strip it for the baseline.)
  const { buzz: _buzz, ...servicesWithoutBuzz } = roebel.services;
  const plain = doctor({ ...roebel, services: servicesWithoutBuzz });
  assert.ok(!plain.endpoints.some((e) => e.name === "buzz"));
  assert.doesNotMatch(plain.sovereignty.find((l) => l.layer === "comms")!.note, /workspace relay/);
});

// --- node signer (OSP-1, Accounts spec §3.2) ---

test("doctor flags a netizen bridge with no signer service declared", () => {
  // Röbel's real manifest now declares a signer (Phase A) — spreading its
  // authBridge would silently carry that signer along, defeating the point
  // of this fixture. Drop it explicitly rather than relying on override order.
  const { signer: _signer, ...authBridgeNoSigner } = roebel.identity.authBridge as Record<string, unknown>;
  const netizenNoSigner = {
    ...roebel,
    identity: { ...roebel.identity, authBridge: { ...authBridgeNoSigner, provider: "netizen" } },
  };
  const r = doctor(netizenNoSigner);
  assert.ok(
    r.warnings.some((w) => /provider is netizen but no signer service is declared/.test(w)),
    "a netizen bridge with nothing signing for it must be flagged",
  );
});

test("a declared, enabled signer clears the netizen warning and the thirdweb warning stays absent", () => {
  const netizenWithSigner = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        provider: "netizen",
        signer: { enabled: true, url: "https://signer.roebel.app", masterKey: "$SIGNER_MASTER_KEY" },
      },
    },
  };
  const r = doctor(netizenWithSigner);
  assert.ok(!r.warnings.some((w) => /no signer service is declared/.test(w)));
  // The thirdweb-specific warning only ever fires for provider === "thirdweb" —
  // switching to netizen (with or without a signer) must never resurrect it.
  assert.ok(!r.warnings.some((w) => /thirdweb/.test(w)));
});

test("a declared but disabled signer still gets its own warning, distinct from 'not declared'", () => {
  const disabled = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, provider: "netizen", signer: { enabled: false } },
    },
  };
  const r = doctor(disabled);
  assert.ok(r.warnings.some((w) => /signer\.enabled is false/.test(w)));
  assert.ok(!r.warnings.some((w) => /no signer service is declared/.test(w)));
});

// --- bundler rails (OSP-1, Accounts spec §3.3/§3.4) ---

/** A netizen bridge that declares chains, with the bundler bits under test. */
const chainsNode = (authBridgeBits: Record<string, unknown>) => ({
  ...roebel,
  identity: {
    ...roebel.identity,
    authBridge: {
      provider: "netizen",
      chain: 100,
      accountType: "erc4337-smart",
      chains: [100, 8453],
      signer: { enabled: true, url: "https://signer.roebel.app", masterKey: "$SIGNER_MASTER_KEY" },
      ...authBridgeBits,
    },
  },
});

test("doctor flags declared chains with no bundler rail behind them", () => {
  // `chains[]` without a bundler is a list of chain IDs nobody backs with
  // infrastructure: accounts exist, and no UserOp can ever be submitted.
  const r = doctor(chainsNode({}));
  assert.ok(r.warnings.some((w) => /no bundler declared/.test(w)));
});

test("a declared, enabled bundler clears the no-bundler warning", () => {
  const r = doctor(chainsNode({ bundler: { enabled: true } }));
  assert.ok(!r.warnings.some((w) => /no bundler declared/.test(w)));
  // The rendered rails' executor keys are part of what the operator must supply.
  assert.ok(r.secretRefs.includes("$ALTO_EXECUTOR_KEY_100"));
  assert.ok(r.secretRefs.includes("$ALTO_EXECUTOR_KEY_8453"));
});

test("an external bundlerRpc counts as a rail too — doctor asks for a rail, not for ours", () => {
  const r = doctor(chainsNode({ bundlerRpc: "$GNOSIS_BUNDLER_RPC" }));
  assert.ok(!r.warnings.some((w) => /no bundler declared/.test(w)));
});

test("a declared but disabled bundler is flagged distinctly from one never declared", () => {
  const r = doctor(chainsNode({ bundler: { enabled: false } }));
  assert.ok(r.warnings.some((w) => /no bundler declared/.test(w)));
  assert.ok(r.warnings.some((w) => /bundler\.enabled is false/.test(w)));
});

test("a thirdweb bridge is not asked for its own bundler", () => {
  // Röbel is on thirdweb with a third-party bundlerRpc and declares no chains[].
  assert.ok(!doctor(roebel).warnings.some((w) => /no bundler declared/.test(w)));
});

// --- sponsorship (C3) + safe-mode/debug_traceCall (I3) ---

test("doctor warns when a bundler is rendered but sponsorship is not declared — transactions will not be gasless", () => {
  const r = doctor(chainsNode({ bundler: { enabled: true } }));
  assert.ok(
    r.warnings.some((w) => /bundler rendered but no sponsorship declared/.test(w)),
    "a bundler with no sponsorship behind it must be flagged — nobody covers gas",
  );
});

test("a declared, enabled sponsorship clears the no-sponsorship warning", () => {
  const r = doctor(
    chainsNode({
      bundler: { enabled: true },
      sponsorship: { enabled: true, signerKey: "$SIGNER_SPONSOR_KEY", budgets: [{ chainId: 100, dailyCapWei: "1" }] },
    }),
  );
  assert.ok(!r.warnings.some((w) => /no sponsorship declared/.test(w)));
});

test("sponsorship declared but explicitly disabled still gets the no-sponsorship warning", () => {
  const r = doctor(chainsNode({ bundler: { enabled: true }, sponsorship: { enabled: false } }));
  assert.ok(r.warnings.some((w) => /no sponsorship declared/.test(w)));
});

test("no bundler rendered at all -> neither the sponsorship warning nor the safe-mode warning fires", () => {
  const r = doctor(chainsNode({}));
  assert.ok(!r.warnings.some((w) => /no sponsorship declared/.test(w)));
  assert.ok(!r.warnings.some((w) => /debug_traceCall/.test(w)));
});

test("doctor warns that a rendered bundler's safe mode needs a debug_traceCall-capable RPC", () => {
  const r = doctor(chainsNode({ bundler: { enabled: true } }));
  assert.ok(
    r.warnings.some((w) => /debug_traceCall/.test(w)),
    "safe mode's tracing requirement must be surfaced before an operator relies on the rail",
  );
});

// --- sovereign AI (OSP-8, Proof 0, task A4) ---

test("doctor refuses selfHosted without a gpuHost and pinned roles", () => {
  const r = doctor({
    ...roebel,
    ai: { gateway: "litellm", selfHosted: true, models: { chat: "anthropic/claude-sonnet-5" } },
  });
  assert.match(r.errors.join(), /selfHosted.*gpuHost/);
  assert.match(r.errors.join(), /pinnedRoles/);
});

test("doctor refuses selfHosted without a declared gatewayHost (the vhost only renders when declared)", () => {
  const noGatewayHost = { ...roebel, ai: { ...aiManifest.ai, gatewayHost: undefined } };
  const r = doctor(noGatewayHost);
  assert.match(r.errors.join(), /gatewayHost/);
  assert.match(r.errors.join(), /only renders when declared/);
  // The other static rules must still be satisfied by this fixture — only the
  // gatewayHost rule should fire.
  assert.doesNotMatch(r.errors.join(), /selfHosted.*gpuHost/);
});

test("doctor refuses a pinned non-embed role with no sovereignty.model declared", () => {
  const noServedModel = {
    ...roebel,
    ai: { ...aiManifest.ai, sovereignty: { ...aiManifest.ai.sovereignty, model: undefined } },
  };
  const r = doctor(noServedModel);
  assert.match(r.errors.join(), /sovereignty\.model/);
  assert.match(r.errors.join(), /hosted_vllm\/undefined/);
});

test("a fully-declared self-hosted AI manifest gets no static AI errors", () => {
  const r = doctor(aiManifest);
  assert.deepEqual(r.errors, []);
});

test("keeps the egress warning when not self-hosted, drops it when it is", () => {
  assert.ok(doctor(roebel).warnings.some((w) => /egress off-node/.test(w)));
  assert.ok(!doctor(aiManifest).warnings.some((w) => /egress off-node/.test(w)));
});

test("the sovereign note names which roles are actually pinned local", () => {
  const layers = sovereigntyReport(aiManifest);
  const ai = layers.find((l) => l.layer === "ai");
  assert.equal(ai?.sovereign, true);
  assert.match(ai?.note ?? "", /pinned local: sovereign-chat, embed/);
});

test("formatDoctorReport surfaces static AI errors", () => {
  const broken = {
    ...roebel,
    ai: { gateway: "litellm", selfHosted: true, models: { chat: "anthropic/claude-sonnet-5" } },
  };
  const text = formatDoctorReport(doctor(broken));
  assert.match(text, /errors \(\d+\):/);
  assert.match(text, /selfHosted requires gpuHost/);
});

// --- doctorLive: injected-fetch probes, no network (task A4) ---

interface FakeResponse {
  status: number;
  json?: unknown;
}

interface FakeCall {
  url: string;
  init?: RequestInit;
}

/** Builds a fetch stand-in keyed by a substring of the request URL, so tests
 * never touch the network and can assert exactly what doctorLive sent. */
function fakeFetch(responses: Record<string, FakeResponse>): { fn: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    calls.push({ url: href, init });
    const key = Object.keys(responses).find((k) => href.includes(k));
    if (!key) throw new Error(`fakeFetch: no response registered for ${href}`);
    const r = responses[key];
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.json,
    } as Response;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const GREEN_RESPONSES: Record<string, FakeResponse> = {
  "/health/liveliness": { status: 200 },
  "/v1/chat/completions": { status: 200, json: { model: "hosted_vllm/utter-project/EuroLLM-9B-Instruct" } },
  "/v1/embeddings": { status: 200, json: { data: [{ embedding: new Array(1024).fill(0) }] } },
};

function withMasterKey<T>(run: () => Promise<T>): Promise<T> {
  const original = process.env.LITELLM_MASTER_KEY;
  process.env.LITELLM_MASTER_KEY = "test-master-key";
  return run().finally(() => {
    if (original === undefined) delete process.env.LITELLM_MASTER_KEY;
    else process.env.LITELLM_MASTER_KEY = original;
  });
}

test("doctorLive: a fully green gateway reports zero failures and probes the right URLs, auth, and bodies", () =>
  withMasterKey(async () => {
    const { fn, calls } = fakeFetch(GREEN_RESPONSES);
    const failures = await doctorLive(aiManifest, fn);
    assert.deepEqual(failures, []);

    const health = calls.find((c) => c.url.includes("/health/liveliness"));
    assert.equal(health?.url, "https://ai.example.org/health/liveliness");

    const chat = calls.find((c) => c.url.includes("/v1/chat/completions"));
    assert.equal(chat?.url, "https://ai.example.org/v1/chat/completions");
    const chatHeaders = chat?.init?.headers as Record<string, string>;
    assert.equal(chatHeaders.authorization, "Bearer test-master-key");
    const chatBody = JSON.parse(String(chat?.init?.body));
    assert.equal(chatBody.model, "sovereign-chat"); // the first pinned NON-embed role
    assert.deepEqual(chatBody.messages, [{ role: "user", content: "Antworte mit OK" }]);
    assert.equal(chatBody.max_tokens, 4);

    const embed = calls.find((c) => c.url.includes("/v1/embeddings"));
    assert.equal(embed?.url, "https://ai.example.org/v1/embeddings");
    const embedHeaders = embed?.init?.headers as Record<string, string>;
    assert.equal(embedHeaders.authorization, "Bearer test-master-key");
    const embedBody = JSON.parse(String(embed?.init?.body));
    assert.equal(embedBody.model, "embed");
    assert.equal(embedBody.input, "probe");
  }));

test("doctorLive: a non-200 liveliness probe is one plain-language failure", () =>
  withMasterKey(async () => {
    const { fn } = fakeFetch({ ...GREEN_RESPONSES, "/health/liveliness": { status: 503 } });
    const failures = await doctorLive(aiManifest, fn);
    assert.ok(failures.some((f) => /liveliness/.test(f) && /503/.test(f)));
  }));

test("doctorLive: a completion answered by the wrong model is a failure naming the expected model", () =>
  withMasterKey(async () => {
    const { fn } = fakeFetch({
      ...GREEN_RESPONSES,
      "/v1/chat/completions": { status: 200, json: { model: "anthropic/claude-sonnet-5" } },
    });
    const failures = await doctorLive(aiManifest, fn);
    assert.ok(failures.some((f) => /chat\/completions/.test(f) && /EuroLLM-9B-Instruct/.test(f)));
  }));

test("doctorLive: an embedding vector shorter than 1024 is a failure", () =>
  withMasterKey(async () => {
    const { fn } = fakeFetch({
      ...GREEN_RESPONSES,
      "/v1/embeddings": { status: 200, json: { data: [{ embedding: [0.1, 0.2, 0.3] }] } },
    });
    const failures = await doctorLive(aiManifest, fn);
    assert.ok(failures.some((f) => /embeddings/.test(f) && /1024/.test(f)));
  }));

test("doctorLive: a network error is caught and reported, never thrown", () =>
  withMasterKey(async () => {
    const throwing = (async () => {
      throw new Error("getaddrinfo ENOTFOUND ai.example.org");
    }) as unknown as typeof fetch;
    const failures = await doctorLive(aiManifest, throwing);
    assert.ok(failures.length > 0);
    assert.ok(failures.every((f) => typeof f === "string"));
  }));

test("doctorLive: missing LITELLM_MASTER_KEY is a single clear failure telling the operator to export it", async () => {
  const original = process.env.LITELLM_MASTER_KEY;
  delete process.env.LITELLM_MASTER_KEY;
  try {
    const { fn } = fakeFetch(GREEN_RESPONSES);
    const failures = await doctorLive(aiManifest, fn);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /LITELLM_MASTER_KEY/);
    assert.match(failures[0], /export/);
  } finally {
    if (original !== undefined) process.env.LITELLM_MASTER_KEY = original;
  }
});

test("doctorLive: a manifest with no declared gatewayHost is refused with one clear failure, no network call", () =>
  withMasterKey(async () => {
    let called = false;
    const spy = (async () => {
      called = true;
      throw new Error("should never be called");
    }) as unknown as typeof fetch;
    const failures = await doctorLive(roebel, spy); // roebel: ai.selfHosted is false, no gatewayHost
    assert.equal(failures.length, 1);
    assert.ok(!called, "doctorLive must not attempt any probe when there is nothing to probe");
  }));

// ---- services.buzz in the doctor report (line B, port of Röbel 701efeb2) ----

