import { test } from "node:test";
import assert from "node:assert/strict";
import { parseManifest } from "@ortis-protocol/protocol";
import { hostnamesFor, planDns, type DnsRecord } from "../src/dns.js";
import { renderCaddyfile } from "../src/render.js";

const MANIFEST = parseManifest({
  nsp: "0",
  manifestVersion: "1.0.0",
  id: "waren",
  name: "Waren",
  identity: undefined,
  services: {
    host: { provider: "hetzner", region: "eu-central", ip: "10.0.0.1" },
    dns: { provider: "ionos", zone: "waren.example", apiKey: "$IONOS_API_KEY" },
    chat: {
      matrix: {
        homeserver: "https://chat.waren.example",
        mas: "https://auth.waren.example",
        element: "https://element.waren.example",
      },
      nostr: { relay: "wss://relay.waren.example" },
    },
    workspace: { nextcloud: "https://cloud.waren.example", collabora: true },
    indexer: { publicRead: "https://index.waren.example", kinds: [1] },
  },
});

test("hostnamesFor collects every declared URL's hostname, deduped and sorted", () => {
  assert.deepEqual(hostnamesFor(MANIFEST), [
    "auth.waren.example",
    "chat.waren.example",
    "cloud.waren.example",
    "element.waren.example",
    "index.waren.example",
    "relay.waren.example",
  ]);
});

test("hostnamesFor skips an externally-hosted IdP but includes a node-hosted one", () => {
  const identityBase = {
    idp: {
      issuer: "https://id.waren.example",
      discovery: "https://id.waren.example/.well-known/openid-configuration",
      jwks: "$JWKS",
      authMethods: ["wallet-siwe"],
      scopes: ["openid"],
      claims: ["sub"],
    },
    authBridge: { provider: "netizen", chain: 100, accountType: "erc4337-smart" },
    relyingParties: [],
    membership: {
      credential: "citizen-nft",
      admission: { attesterBand: "30/2/7", sybilTier: "attested" },
      portable: true,
      exitable: true,
    },
    agentIdentity: { grant: "client_credentials", delegation: "rfc8693-act", killSwitch: true },
    federation: { trustedIssuers: [] },
  };
  const hosted = parseManifest({
    ...MANIFEST,
    identity: { ...identityBase, idp: { ...identityBase.idp, hosted: "node" } },
  });
  assert.ok(hostnamesFor(hosted).includes("id.waren.example"));
  const external = parseManifest({
    ...MANIFEST,
    identity: { ...identityBase, idp: { ...identityBase.idp, hosted: "external" } },
  });
  assert.ok(!hostnamesFor(external).includes("id.waren.example"));
});

// ---------------------------------------------------------------------------
// Node signer + bundler rails (OSP-1, Accounts spec §3.2/§3.3): hostnamesFor()
// must include exactly the hostnames renderCaddyfile builds vhosts for — the
// bug this file's changes fix was those vhosts having NO matching DNS record,
// which leaves ACME unable to issue a cert and the rail unreachable over TLS.
// ---------------------------------------------------------------------------

/** Same shape as MANIFEST's identity, with authBridge.signer/bundler spliced in
 * so each test states only the bits it's about. Chain 100 is the primary chain
 * (mirrors the render.test.ts `bundlerNode` fixture); 8453 needs its own RPC. */
const authBridgeManifest = (bits: Record<string, unknown>) =>
  parseManifest({
    ...MANIFEST,
    // The primary chain's RPC — renderCaddyfile's bundler block resolves it
    // through bundlerRails, which (unlike hostnamesFor's own bundlerHostnames)
    // needs every chain's RPC to actually be resolvable.
    chain: { chainId: 100, rpc: "$GNOSIS_RPC" },
    identity: {
      idp: {
        issuer: "https://id.waren.example",
        discovery: "https://id.waren.example/.well-known/openid-configuration",
        hosted: "node",
        jwks: "$JWKS",
        authMethods: ["wallet-siwe"],
        scopes: ["openid"],
        claims: ["sub"],
      },
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        chains: [100, 8453],
        rpc: { "8453": "$BASE_RPC" },
        ...bits,
      },
      relyingParties: [],
      membership: {
        credential: "citizen-nft",
        admission: { attesterBand: "30/2/7", sybilTier: "attested" },
        portable: true,
        exitable: true,
      },
      agentIdentity: { grant: "client_credentials", delegation: "rfc8693-act", killSwitch: true },
      federation: { trustedIssuers: [] },
    },
  });

test("hostnamesFor includes the signer host and every bundler host when both rails are enabled", () => {
  const m = authBridgeManifest({
    signer: { enabled: true, url: "https://signer.waren.example", masterKey: "$SIGNER_MASTER_KEY" },
    bundler: { enabled: true },
  });
  const hosts = hostnamesFor(m);
  assert.ok(hosts.includes("signer.waren.example"), "signer host missing from the DNS plan");
  assert.ok(hosts.includes("bundler-100.waren.example"), "chain 100 bundler host missing from the DNS plan");
  assert.ok(hosts.includes("bundler-8453.waren.example"), "chain 8453 bundler host missing from the DNS plan");
});

test("hostnamesFor omits the signer and bundler hosts when both rails are disabled", () => {
  const m = authBridgeManifest({
    signer: { enabled: false, url: "https://signer.waren.example", masterKey: "$SIGNER_MASTER_KEY" },
    bundler: { enabled: false },
  });
  const hosts = hostnamesFor(m);
  assert.ok(!hosts.includes("signer.waren.example"));
  assert.ok(!hosts.includes("bundler-100.waren.example"));
  assert.ok(!hosts.includes("bundler-8453.waren.example"));
});

test("a signer delegated to a DIFFERENT apex domain gets no A record in this zone", () => {
  // The signer sits on an entirely separate domain — an externally hosted
  // service resolving through ITS OWN DNS. This zone (waren.example) has no
  // authority over that domain, so hostnamesFor() must not offer it up for an
  // A record here (doing so would point someone else's hostname at this box).
  const m = authBridgeManifest({
    signer: { enabled: true, url: "https://signer.other-domain.example", masterKey: "$SIGNER_MASTER_KEY" },
  });
  assert.ok(!hostnamesFor(m).includes("signer.other-domain.example"));
  // The rest of the node's own hostnames are still managed as normal.
  assert.ok(hostnamesFor(m).includes("relay.waren.example"));
});

test("render/dns consistency: every in-domain Caddyfile vhost has a matching DNS hostname", () => {
  const m = authBridgeManifest({
    signer: { enabled: true, url: "https://signer.waren.example", masterKey: "$SIGNER_MASTER_KEY" },
    bundler: { enabled: true },
  });
  const caddy = renderCaddyfile(m);
  // Vhost headers are unindented `hostname {` lines; nested `handle ... {`
  // directives are indented, so this only picks up top-level vhosts.
  const vhosts = [...caddy.matchAll(/^([a-z0-9.-]+) \{/gm)].map((match) => match[1]);
  assert.ok(vhosts.length > 0, "expected the Caddyfile fixture to declare at least one vhost");
  const zone = "waren.example";
  const inDomain = (h: string) => h === zone || h.endsWith(`.${zone}`);
  const dns = hostnamesFor(m);
  for (const h of vhosts.filter(inDomain)) {
    assert.ok(dns.includes(h), `Caddyfile serves ${h} but hostnamesFor() does not manage it`);
  }
});

test("planDns buckets create / ok / mismatch / outsideZone and never proposes changes to mismatches", () => {
  const records: DnsRecord[] = [
    { name: "relay.waren.example", type: "A", content: "10.0.0.1" }, // ok
    { name: "cloud.waren.example", type: "A", content: "192.168.1.1" }, // mismatch
    { name: "unrelated.waren.example", type: "A", content: "10.0.0.1" }, // not needed — untouched
    { name: "chat.waren.example", type: "AAAA", content: "::1" }, // wrong type — ignored
  ];
  const plan = planDns(
    ["relay.waren.example", "cloud.waren.example", "chat.waren.example", "elsewhere.example.org"],
    "waren.example",
    "10.0.0.1",
    records,
  );
  assert.deepEqual(plan.ok, ["relay.waren.example"]);
  assert.deepEqual(plan.create, ["chat.waren.example"]);
  assert.deepEqual(plan.mismatch, [
    { name: "cloud.waren.example", current: "192.168.1.1", wanted: "10.0.0.1" },
  ]);
  assert.deepEqual(plan.outsideZone, ["elsewhere.example.org"]);
});

test("planDns matches record names case-insensitively", () => {
  const plan = planDns(
    ["relay.waren.example"],
    "waren.example",
    "10.0.0.1",
    [{ name: "Relay.Waren.Example", type: "A", content: "10.0.0.1" }],
  );
  assert.deepEqual(plan.ok, ["relay.waren.example"]);
  assert.deepEqual(plan.create, []);
});
