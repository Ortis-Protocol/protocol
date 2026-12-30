import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { buildBindingEvent, buildVanishEvent, deriveNostrIdentity, type NostrEvent } from "@ortis-protocol/nostr";
import { createRunner } from "../src/runner.js";
import { clientAddress, connectionKey, createSignup, createSignupServer, createSupabaseBindingStore, type BindingStore } from "../src/signup.js";

const NOW = 1_800_000_000;
const RELAY = "wss://relay.example";
const person = (n: number) => {
  const id = deriveNostrIdentity("0x" + n.toString(16).padStart(130, "1"));
  const wallet = "0x" + n.toString(16).padStart(40, "0");
  const body = (extra: Record<string, unknown> = {}, at = NOW) => ({
    wallet, pubkey_hex: id.publicKey, eth_signature: "0x" + "ab".repeat(65),
    binding_event: buildBindingEvent(id.secretKey, wallet, { createdAt: at }), ...extra,
  });
  return { ...id, wallet, body };
};

function setup(options: { valid?: boolean | Error; perConnection?: number; perDay?: number } = {}) {
  const rows = new Map<string, { pubkey_hex: string; revoked_at: string | null }>();
  const store: BindingStore = {
    byWallet: async (w) => rows.get(w) ?? null,
    insert: async (r) => {
      await new Promise((done) => setTimeout(done, 1));
      if (rows.has(r.wallet_address) || [...rows.values()].some((x) => x.pubkey_hex === r.pubkey_hex)) return false;
      rows.set(r.wallet_address, { pubkey_hex: r.pubkey_hex, revoked_at: null });
      return true;
    },
    removeByPubkey: async (p) => {
      for (const [w, r] of rows) if (r.pubkey_hex === p && !r.revoked_at) rows.delete(w);
      return ![...rows.values()].some((r) => r.pubkey_hex === p);
    },
  };
  let changes = 0;
  const signup = createSignup({
    store, relayUrls: [RELAY], perConnection: options.perConnection ?? 2, perDay: options.perDay ?? 100, now: () => NOW,
    chain: { verifyWalletSignature: async () => { if (options.valid instanceof Error) throw options.valid; return options.valid ?? true; } },
    onChange: () => { changes += 1; },
  });
  return { signup, rows, changes: () => changes };
}

describe("open sign-up", () => {
  it("adds an account once and recognises it afterwards", async () => {
    const t = setup();
    const p = person(1);
    assert.deepEqual((await t.signup.register(p.body(), "1.1.1.1")).body.status, "registered");
    assert.deepEqual((await t.signup.register(p.body(), "1.1.1.1")).body.status, "exists");
    assert.equal(t.rows.size, 1);
    assert.equal(t.changes(), 1);
  });

  it("never replaces the key of an account", async () => {
    const t = setup();
    const [a, b] = [person(1), person(2)];
    await t.signup.register(a.body(), "1.1.1.1");
    const takeover = { ...b.body(), wallet: a.wallet, binding_event: buildBindingEvent(b.secretKey, a.wallet, { createdAt: NOW }) };
    assert.deepEqual(await t.signup.register(takeover, "2.2.2.2"), { status: 409, body: { error: "account-has-another-key" } });
    assert.equal(t.rows.get(a.wallet)?.pubkey_hex, a.publicKey);
  });

  it("does not let a revoked account back in", async () => {
    const t = setup();
    const p = person(1);
    t.rows.set(p.wallet, { pubkey_hex: p.publicKey, revoked_at: "2026-01-01" });
    assert.equal((await t.signup.register(p.body(), "1.1.1.1")).status, 403);
  });

  it("refuses bad, foreign and old signatures", async () => {
    const p = person(1);
    assert.equal((await setup({ valid: false }).signup.register(p.body(), "a")).body.error, "bad-account-signature");
    const t = setup();
    assert.equal((await t.signup.register(p.body({ wallet: person(2).wallet }), "a")).body.error, "binding-account-mismatch");
    assert.equal((await t.signup.register(p.body({}, NOW - 3600), "a")).body.error, "stale");
    const event = { ...(p.body().binding_event as NostrEvent), sig: "0".repeat(128) };
    assert.equal((await t.signup.register(p.body({ binding_event: event }), "a")).body.error, "binding-bad-signature");
    for (const junk of [{}, { wallet: 5 }, p.body({ binding_event: { pubkey: p.publicKey } }), p.body({ eth_signature: "0x" })]) {
      assert.equal((await t.signup.register(junk, "b")).status, 400);
    }
    assert.equal(t.rows.size, 0);
  });

  it("says try again when the chain cannot be asked", async () => {
    assert.equal((await setup({ valid: new Error("rpc down") }).signup.register(person(1).body(), "a")).status, 503);
  });

  it("only looks when asked to only look", async () => {
    const t = setup();
    assert.equal((await t.signup.register(person(1).body({ existing_only: true }), "a")).status, 404);
    assert.equal(t.rows.size, 0);
  });

  it("holds both limits, also for parallel requests", async () => {
    const t = setup({ perConnection: 2, perDay: 3 });
    const same = await Promise.all([1, 2, 3, 4].map((n) => t.signup.register(person(n).body(), "1.1.1.1")));
    assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 429, 429]);
    assert.equal((await t.signup.register(person(5).body(), "2.2.2.2")).status, 200);
    assert.equal((await t.signup.register(person(6).body(), "3.3.3.3")).body.error, "node-limit");
  });

  it("forgets the binding on a signed request to vanish, and only that one", async () => {
    const t = setup();
    const [a, b] = [person(1), person(2)];
    await t.signup.register(a.body(), "1.1.1.1");
    await t.signup.register(b.body(), "1.1.1.1");
    const wrongRelay = buildVanishEvent(a.secretKey, ["wss://other.example"], { createdAt: NOW });
    assert.equal((await t.signup.forget({ vanish_event: wrongRelay }, "a")).status, 400);
    const event = buildVanishEvent(a.secretKey, [RELAY], { createdAt: NOW });
    assert.equal((await t.signup.forget({ vanish_event: { ...event, pubkey: b.publicKey } }, "a")).status, 400);
    assert.equal((await t.signup.forget({ vanish_event: event }, "a")).status, 200);
    assert.deepEqual([...t.rows.keys()], [b.wallet]);
  });

  it("keeps a revoked binding, so deleting the account does not lift the block", async () => {
    const t = setup();
    const a = person(1);
    await t.signup.register(a.body(), "1.1.1.1");
    t.rows.get(a.wallet)!.revoked_at = "2026-12-30T00:00:00Z";
    const event = buildVanishEvent(a.secretKey, [RELAY], { createdAt: NOW });
    assert.deepEqual(await t.signup.forget({ vanish_event: event }, "a"), { status: 403, body: { error: "revoked" } });
    assert.equal((await t.signup.register(a.body(), "1.1.1.1")).status, 403);
  });

  it("asks the registry to delete only what is not revoked", async () => {
    const calls: string[] = [];
    const answers = [new Response(null, { status: 204 }), Response.json([{ revoked_at: "x" }])];
    const store = createSupabaseBindingStore({
      url: "https://db.example", serviceKey: "k",
      fetchImpl: (async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return answers.shift()!; }) as typeof fetch,
    });
    assert.equal(await store.removeByPubkey("ab"), false);
    assert.match(calls[0]!, /^DELETE .*pubkey_hex=eq\.ab&revoked_at=is\.null$/);
  });

  it("counts an IPv6 household as one connection", () => {
    assert.equal(connectionKey("2001:db8:1:2:aaaa::1"), connectionKey("2001:0db8:0001:0002:bbbb:cccc:0:9"));
    assert.notEqual(connectionKey("2001:db8:1:2::1"), connectionKey("2001:db8:1:3::1"));
    assert.equal(connectionKey("::ffff:10.0.0.1"), "10.0.0.1");
  });

  it("believes only the address the proxy added", () => {
    const req = { headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4" }, socket: { remoteAddress: "172.18.0.2" } };
    assert.equal(clientAddress(req as never), "1.2.3.4");
  });

  it("answers over HTTP with CORS and refuses oversized bodies", async () => {
    const server = createSignupServer(setup().signup).listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const pre = await fetch(`${base}/signup`, { method: "OPTIONS" });
      assert.equal(pre.status, 204);
      const ok = await fetch(`${base}/signup`, { method: "POST", body: JSON.stringify(person(1).body()) });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("access-control-allow-origin"), "*");
      assert.equal((await fetch(`${base}/signup`, { method: "POST", body: "x".repeat(20_000) })).status, 400);
      assert.equal((await fetch(`${base}/signup`)).status, 405);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe("runner", () => {
  it("never overlaps passes and repeats once for requests made meanwhile", async () => {
    let active = 0, most = 0, runs = 0;
    const run = createRunner(async () => {
      runs += 1; active += 1; most = Math.max(most, active);
      await new Promise((done) => setTimeout(done, 5));
      active -= 1;
    });
    await Promise.all([run(), run(), run()]);
    assert.deepEqual([most, runs], [1, 2]);
  });
});
