import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { describe, it } from "node:test";
import { concatHex, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import { createSignerServer, type SignerServerOpts } from "../src/api.js";
import { StaticTokenVerifier, type TokenVerifier } from "../src/auth.js";
import { MemoryAuditSink, type AuditSink } from "../src/audit.js";
import { MemoryEventSink, type EventSink } from "../src/events.js";
import { PolicyEngine } from "../src/policy.js";
import { MemoryKeyStore, Vault } from "../src/vault.js";
import { BudgetLedger, MemoryBudgetStore } from "../src/budget.js";
import { DEFAULT_PAYMASTER_POSTOP_GAS, DEFAULT_PAYMASTER_VERIFICATION_GAS } from "../src/cli-env.js";
import {
  encodePaymasterAndData,
  hashSubject,
  VoucherSigner,
  verifySponsorshipVoucher,
  type UserOperationV07,
} from "../src/vouchers.js";

/**
 * Spins up `createSignerServer` on an ephemeral port (0) for the duration of
 * one test, and guarantees it is closed afterwards even on assertion failure —
 * a leaked listener across tests is how "works alone, flakes in the suite"
 * bugs get made.
 */
async function withServer(
  opts: {
    policy?: PolicyEngine;
    audit?: AuditSink;
    events?: EventSink;
    verifier?: TokenVerifier;
    vault?: Vault;
    sponsorship?: SignerServerOpts["sponsorship"];
  },
  fn: (ctx: { url: string; vault: Vault; audit: MemoryAuditSink; events: MemoryEventSink }) => Promise<void>,
): Promise<void> {
  const vault = opts.vault ?? new Vault({ store: new MemoryKeyStore(), masterKey: randomBytes(32).toString("hex") });
  const policy = opts.policy ?? new PolicyEngine({});
  const audit = (opts.audit as MemoryAuditSink) ?? new MemoryAuditSink();
  const events = (opts.events as MemoryEventSink) ?? new MemoryEventSink();
  const verifier =
    opts.verifier ??
    new StaticTokenVerifier({
      "citizen-token": { subject: "citizen:alice", cls: "citizen" },
    });

  const server: Server = createSignerServer({
    vault,
    policy,
    audit,
    events,
    verifier,
    sponsorship: opts.sponsorship,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  try {
    await fn({ url, vault, audit, events });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("createSignerServer", () => {
  it("GET /health is unauthenticated and returns 200", async () => {
    await withServer({}, async ({ url }) => {
      const res = await fetch(`${url}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
    });
  });

  it("create + sign round-trip: the signature verifies against the returned address", async () => {
    const verifier = new StaticTokenVerifier({ tok1: { subject: "citizen:bob", cls: "citizen" } });
    await withServer({ verifier }, async ({ url, events }) => {
      const createRes = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tok1" },
      });
      assert.equal(createRes.status, 200);
      const created = await createRes.json();
      assert.match(created.address, /^0x[0-9a-fA-F]{40}$/);
      assert.equal(created.created, true);

      // Idempotent: creating again for the same subject reports created: false.
      const secondCreate = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tok1" },
      });
      const secondBody = await secondCreate.json();
      assert.equal(secondBody.created, false);
      assert.equal(secondBody.address, created.address);

      // The wallets-created counter must move exactly once across these two
      // calls — the idempotent repeat must not fire a second `account.created`
      // event. Asserting the exact count, not merely presence, so a regression
      // that inverted or dropped the `if (result.created)` guard would fail
      // this test even though it would still leave >=1 event recorded.
      const accountCreatedEvents = events.events.filter((e) => e.kind === "account.created");
      assert.equal(
        accountCreatedEvents.length,
        1,
        "account.created must fire exactly once: on the first create, never on the idempotent repeat",
      );
      assert.equal(accountCreatedEvents[0]?.subject, "citizen:bob");

      const meRes = await fetch(`${url}/v1/accounts/me`, { headers: { authorization: "Bearer tok1" } });
      assert.equal(meRes.status, 200);
      assert.equal((await meRes.json()).address, created.address);

      const message = "Netizen vote: proposal-9 = yes";
      const signRes = await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tok1", "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });
      assert.equal(signRes.status, 200);
      const { signature } = await signRes.json();
      const ok = await verifyMessage({ address: created.address, message, signature });
      assert.ok(ok, "signature must verify against the address the server reported");
    });
  });

  it("account creation returns the Nostr identity too — one act, not two", async () => {
    // A wallet and an npub are the same identity expressed twice; deriving the npub here
    // means a client never has to run a second ceremony, and the two can never diverge.
    const verifier = new StaticTokenVerifier({ tokNostr: { subject: "citizen:nadia", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      const res = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tokNostr" },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.match(body.address, /^0x[0-9a-fA-F]{40}$/);
      assert.match(body.npub, /^npub1[0-9a-z]+$/);
      assert.match(body.nostrPublicKey, /^[0-9a-f]{64}$/);

      // The absolute rule: `deriveNostrIdentity` also returns a secret key, and it must
      // never reach the response body. Checking both the parsed shape and the raw JSON
      // text, so a field rename (e.g. `secretKey` -> `nostrSecretKey`) can't slip past.
      assert.equal((body as Record<string, unknown>).secretKey, undefined);
      const raw = JSON.stringify(body);
      assert.ok(!raw.toLowerCase().includes("secret"), "the response must never carry the Nostr secret key");
    });
  });

  it("the npub is stable across repeated account creation", async () => {
    // Derivation is deterministic (RFC-6979), so an idempotent create must not mint a new
    // identity. If this ever fails, every Nostr note a member signed is orphaned.
    const verifier = new StaticTokenVerifier({ tokNostr2: { subject: "citizen:nolan", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      const call = () => fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tokNostr2" } });
      const first = await (await call()).json();
      const second = await (await call()).json();
      assert.equal(second.address, first.address);
      assert.equal(second.npub, first.npub);
      assert.equal(second.nostrPublicKey, first.nostrPublicKey);
    });
  });

  it("GET /v1/accounts/me is 404 before an account exists", async () => {
    const verifier = new StaticTokenVerifier({ tok2: { subject: "citizen:nobody", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      const res = await fetch(`${url}/v1/accounts/me`, { headers: { authorization: "Bearer tok2" } });
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.equal(body.code, "NOT_FOUND");
    });
  });

  it("missing bearer token -> 401 on an authenticated route", async () => {
    await withServer({}, async ({ url }) => {
      const res = await fetch(`${url}/v1/accounts`, { method: "POST" });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.equal(body.code, "UNAUTHORIZED");
    });
  });

  it("a token unknown to the verifier -> 401, same as no token", async () => {
    await withServer({}, async ({ url }) => {
      const res = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer not-a-real-token" },
      });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.code, "UNAUTHORIZED");
    });
  });

  it("kill switch on -> 403 with the reason in the body, code FORBIDDEN_POLICY", async () => {
    const policy = new PolicyEngine({ killSwitch: () => true });
    const verifier = new StaticTokenVerifier({ tok3: { subject: "citizen:carol", cls: "citizen" } });
    await withServer({ policy, verifier }, async ({ url }) => {
      const res = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tok3" },
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, "kill switch");
      assert.equal(body.code, "FORBIDDEN_POLICY");
    });
  });

  it("/v1/export without stepUp -> 403 code STEP_UP_REQUIRED; with stepUp -> the key re-derives the address", async () => {
    const verifier = new StaticTokenVerifier({
      noStepUp: { subject: "citizen:dana", cls: "citizen" },
      withStepUp: { subject: "citizen:dana", cls: "citizen", stepUp: true },
    });
    await withServer({ verifier }, async ({ url, vault }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer noStepUp" } });

      const denied = await fetch(`${url}/v1/export`, {
        method: "POST",
        headers: { authorization: "Bearer noStepUp" },
      });
      assert.equal(denied.status, 403);
      const deniedBody = await denied.json();
      assert.ok(typeof deniedBody.error === "string" && deniedBody.error.length > 0);
      assert.equal(deniedBody.code, "STEP_UP_REQUIRED");

      const allowed = await fetch(`${url}/v1/export`, {
        method: "POST",
        headers: { authorization: "Bearer withStepUp" },
      });
      assert.equal(allowed.status, 200);
      const { privateKey } = await allowed.json();
      const derived = privateKeyToAccount(privateKey);
      const address = await vault.getAddress("citizen:dana");
      assert.equal(derived.address, address);
    });
  });

  it("second /v1/export within a minute (with stepUp) -> 403 code RATE_LIMITED, not STEP_UP_REQUIRED", async () => {
    const verifier = new StaticTokenVerifier({
      withStepUp: { subject: "citizen:rae", cls: "citizen", stepUp: true },
    });
    await withServer({ verifier }, async ({ url }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer withStepUp" } });

      const first = await fetch(`${url}/v1/export`, {
        method: "POST",
        headers: { authorization: "Bearer withStepUp" },
      });
      assert.equal(first.status, 200);

      const second = await fetch(`${url}/v1/export`, {
        method: "POST",
        headers: { authorization: "Bearer withStepUp" },
      });
      assert.equal(second.status, 403);
      const body = await second.json();
      assert.equal(body.code, "RATE_LIMITED");
    });
  });

  it("/v1/export for a subject with no account -> 404 code NOT_FOUND", async () => {
    const verifier = new StaticTokenVerifier({
      withStepUp: { subject: "citizen:ghost", cls: "citizen", stepUp: true },
    });
    await withServer({ verifier }, async ({ url }) => {
      const res = await fetch(`${url}/v1/export`, {
        method: "POST",
        headers: { authorization: "Bearer withStepUp" },
      });
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.code, "NOT_FOUND");
    });
  });

  it("a request body over the 64 KiB cap is rejected with 413 before it is parsed, code PAYLOAD_TOO_LARGE", async () => {
    const verifier = new StaticTokenVerifier({ tokBig: { subject: "citizen:big", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tokBig" } });

      const oversized = "x".repeat(64 * 1024 + 1);
      const res = await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tokBig", "content-type": "application/json" },
        body: oversized,
      });
      assert.equal(res.status, 413);
      const body = await res.json();
      assert.ok(typeof body.error === "string" && body.error.length > 0);
      assert.equal(body.code, "PAYLOAD_TOO_LARGE");
    });
  });

  it("a request body right at the 64 KiB cap is still accepted (off-by-one check)", async () => {
    const verifier = new StaticTokenVerifier({ tokEdge: { subject: "citizen:edge", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tokEdge" } });

      // A message that pads the JSON body to exactly the cap.
      const padLength = 64 * 1024 - JSON.stringify({ message: "" }).length;
      const message = "m".repeat(padLength);
      const res = await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tokEdge", "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });
      assert.equal(res.status, 200);
    });
  });

  it("unknown route -> 404 code NOT_FOUND", async () => {
    await withServer({}, async ({ url }) => {
      const res = await fetch(`${url}/v1/nope`, { headers: { authorization: "Bearer citizen-token" } });
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.code, "NOT_FOUND");
    });
  });

  it("audit sink records every call, allowed and denied, without ever recording the raw message", async () => {
    const audit = new MemoryAuditSink();
    const verifier = new StaticTokenVerifier({ tok4: { subject: "citizen:erin", cls: "citizen" } });
    const policy = new PolicyEngine({ killSwitch: () => true });
    await withServer({ audit, verifier, policy }, async ({ url }) => {
      // Denied: no token at all.
      await fetch(`${url}/v1/accounts`, { method: "POST" });
      // Denied: kill switch.
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tok4" } });
    });

    assert.ok(audit.events.length >= 2, "expected at least one audit event per call");
    assert.ok(
      audit.events.some((e) => e.allowed === false && e.reason === "kill switch"),
      "expected the kill-switch denial to be recorded with its reason",
    );
    assert.ok(
      audit.events.every((e) => e.subject !== undefined),
      "every audit event must carry a subject",
    );
  });

  it("audit sink records a sign call's message as a sha256, never the plaintext", async () => {
    const audit = new MemoryAuditSink();
    const verifier = new StaticTokenVerifier({ tok5: { subject: "citizen:frank", cls: "citizen" } });
    await withServer({ audit, verifier }, async ({ url }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tok5" } });

      const secretMessage = "the-super-secret-vote-content";
      await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tok5", "content-type": "application/json" },
        body: JSON.stringify({ message: secretMessage }),
      });
    });

    const serialized = JSON.stringify(audit.events);
    assert.ok(!serialized.includes("secret-vote-content"), "the raw message must never appear in the audit log");
    const signEvent = audit.events.find((e) => e.action === "sign" && e.allowed);
    assert.ok(signEvent, "expected an allowed sign audit event");
    assert.ok(signEvent?.meta?.route, "audit event should carry the route in meta");
  });

  it("a successful sign records exactly one message.signed usage event", async () => {
    const verifier = new StaticTokenVerifier({ tok6: { subject: "citizen:gina", cls: "citizen" } });
    await withServer({ verifier }, async ({ url, events }) => {
      await fetch(`${url}/v1/accounts`, { method: "POST", headers: { authorization: "Bearer tok6" } });

      const res = await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tok6", "content-type": "application/json" },
        body: JSON.stringify({ message: "hello" }),
      });
      assert.equal(res.status, 200);

      const signed = events.events.filter((e) => e.kind === "message.signed");
      assert.equal(signed.length, 1, "expected exactly one message.signed usage event");
      assert.equal(signed[0]?.subject, "citizen:gina");
    });
  });

  it("a request denied by policy records zero usage events", async () => {
    const policy = new PolicyEngine({ killSwitch: () => true });
    const verifier = new StaticTokenVerifier({ tok7: { subject: "citizen:hank", cls: "citizen" } });
    await withServer({ policy, verifier }, async ({ url, events }) => {
      const res = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tok7" },
      });
      assert.equal(res.status, 403);
      // Denials are the audit sink's job; counting them would inflate every
      // usage figure a dashboard later reports.
      assert.equal(events.events.length, 0, "expected zero usage events for a policy-denied request");
    });
  });

  it("a throwing event sink does not fail an otherwise successful create or sign request", async () => {
    const verifier = new StaticTokenVerifier({ tok8: { subject: "citizen:ivy", cls: "citizen" } });
    const throwingEvents: EventSink = {
      async record() {
        throw new Error("simulated event-sink failure (e.g. disk full)");
      },
    };
    await withServer({ verifier, events: throwingEvents }, async ({ url }) => {
      const createRes = await fetch(`${url}/v1/accounts`, {
        method: "POST",
        headers: { authorization: "Bearer tok8" },
      });
      assert.equal(createRes.status, 200, "a throwing event sink must not turn a successful create into a 500");

      const signRes = await fetch(`${url}/v1/sign/message`, {
        method: "POST",
        headers: { authorization: "Bearer tok8", "content-type": "application/json" },
        body: JSON.stringify({ message: "hello" }),
      });
      assert.equal(signRes.status, 200, "a throwing event sink must not turn a successful sign into a 500");
    });
  });
});

describe("createSignerServer — POST /v1/sponsor (vouchers v2: userOp-bound)", () => {
  // Matches `SIGNER_MAX_VOUCHER_WEI`'s default (0.03 native token, in wei).
  const MAX_VOUCHER_WEI = 30_000_000_000_000_000n;
  const PAYMASTER = "0xcccccccccccccccccccccccccccccccccccccccc" as const;
  const DEFAULT_VERIFICATION_GAS = BigInt(DEFAULT_PAYMASTER_VERIFICATION_GAS);
  const DEFAULT_POSTOP_GAS = BigInt(DEFAULT_PAYMASTER_POSTOP_GAS);

  /** Builds a `sponsorship` config for one chain (`overrides.chainId`,
   * default 100). `overrides.paymaster`: omit for the default `PAYMASTER`
   * address, pass an explicit address to use a different one, or pass
   * `null` to configure the chain's BUDGET without a paymaster address —
   * the "budgeted but unpaymastered chain" case Task 3 adds (per-chain
   * `SIGNER_PAYMASTERS`). */
  function sponsorship(
    overrides: {
      dailyCapWei?: bigint;
      chainId?: number;
      perSubjectDailyCapWei?: bigint;
      paymaster?: `0x${string}` | null;
    } = {},
  ): SignerServerOpts["sponsorship"] {
    const chainId = overrides.chainId ?? 100;
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const ledger = new BudgetLedger({
      budgets: [
        {
          chainId,
          dailyCapWei: overrides.dailyCapWei ?? MAX_VOUCHER_WEI * 10n,
          ...(overrides.perSubjectDailyCapWei !== undefined
            ? { perSubjectDailyCapWei: overrides.perSubjectDailyCapWei }
            : {}),
        },
      ],
      store: new MemoryBudgetStore(),
    });
    const paymasters = new Map<number, `0x${string}`>();
    if (overrides.paymaster !== null) {
      paymasters.set(chainId, overrides.paymaster ?? PAYMASTER);
    }
    return {
      ledger,
      signer,
      maxVoucherWei: MAX_VOUCHER_WEI,
      paymasters,
      paymasterVerificationGasLimit: DEFAULT_VERIFICATION_GAS,
      paymasterPostOpGasLimit: DEFAULT_POSTOP_GAS,
    };
  }

  /** Creates (or fetches) the subject's own account and returns its SMART
   * account address — the ERC-4337 sender the sponsor route binds to since
   * Phase B (the vault EOA is not a valid sender: no code at the address). */
  async function createAccount(url: string, token: string): Promise<`0x${string}`> {
    const res = await fetch(`${url}/v1/accounts`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const body = await res.json();
    return body.smartAccountAddress;
  }

  /** Packs two values into one bytes32 the way EntryPoint v0.7 packs
   * `accountGasLimits` (verificationGasLimit hi128 / callGasLimit lo128) and
   * `gasFees` (maxPriorityFeePerGas hi128 / maxFeePerGas lo128). */
  function packHiLo(hi: bigint, lo: bigint): `0x${string}` {
    return concatHex([numberToHex(hi, { size: 16 }), numberToHex(lo, { size: 16 })]);
  }

  /** Builds a userOp whose `requiredPrefund` is exactly `costWei`: all gas
   * folded into `callGasLimit` at `maxFeePerGas = 1` wei/gas, everything
   * else zero, so `(0 + costWei + 0 + 0 + 0) * 1 == costWei` — deterministic
   * and easy to reason about across the budget/rate-limit tests below,
   * which care about the exact reserved amount, not real-world gas shapes. */
  function userOpCosting(sender: `0x${string}`, costWei: bigint): Record<string, unknown> {
    return {
      sender,
      nonce: "0",
      initCode: "0x",
      callData: "0x",
      accountGasLimits: packHiLo(0n, costWei),
      preVerificationGas: "0",
      gasFees: packHiLo(0n, 1n),
      paymasterVerificationGasLimit: "0",
      paymasterPostOpGasLimit: "0",
    };
  }

  it("happy path: paymasterAndData decodes to a voucher that verifies against the returned signer", async () => {
    const verifier = new StaticTokenVerifier({ tokSponsor: { subject: "citizen:sam", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tokSponsor");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI);
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tokSponsor", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.signer, sp!.signer.address);
      assert.equal(body.paymaster, PAYMASTER);
      assert.equal(body.voucher.subjectHash, hashSubject("citizen:sam"));
      assert.equal(typeof body.voucher.maxCostWei, "string", "maxCostWei must be JSON-safe (a string, not a bigint)");

      const maxCostWei = BigInt(body.voucher.maxCostWei);
      assert.equal(maxCostWei, MAX_VOUCHER_WEI, "the reserved cost must be the userOp's real requiredPrefund");

      assert.ok(body.voucher.validAfter < body.voucher.validUntil);
      assert.match(body.voucher.nonce, /^0x[0-9a-f]{64}$/);

      const voucher = {
        userOpHash: body.voucher.userOpHash,
        subjectHash: body.voucher.subjectHash,
        maxCostWei,
        validAfter: body.voucher.validAfter,
        validUntil: body.voucher.validUntil,
        nonce: body.voucher.nonce,
      };
      const ok = await verifySponsorshipVoucher(voucher, body.signature, body.signer, {
        chainId: 100,
        paymaster: PAYMASTER,
      });
      assert.ok(ok, "the returned signature must verify against the returned signer for the returned voucher");

      const expectedPaymasterAndData = encodePaymasterAndData({
        paymaster: PAYMASTER,
        paymasterVerificationGasLimit: 0n,
        paymasterPostOpGasLimit: 0n,
        voucher,
        signature: body.signature,
      });
      assert.equal(
        body.paymasterAndData,
        expectedPaymasterAndData,
        "the response's paymasterAndData must match what encodePaymasterAndData would build from the same voucher/signature",
      );
    });
  });

  describe("sender is bound to the authenticated subject", () => {
    it("a userOperation.sender matching the subject's own resolved account (case-insensitive) is accepted", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:match", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const address = await createAccount(url, "tok");
        // Deliberately a different case than the vault's own checksummed
        // address — the comparison must be case-insensitive.
        const userOperation = userOpCosting(address.toLowerCase() as `0x${string}`, MAX_VOUCHER_WEI);
        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 200);
      });
    });

    it("a userOperation.sender that does NOT match the subject's own account -> 403 FORBIDDEN_POLICY", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:mismatch", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        await createAccount(url, "tok");
        const userOperation = userOpCosting("0x9999999999999999999999999999999999999999", MAX_VOUCHER_WEI);
        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(body.code, "FORBIDDEN_POLICY");
      });
    });

    it("the subject has no account yet -> 404 NOT_FOUND, same as /v1/sign/message", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:ghost2", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const userOperation = userOpCosting("0x9999999999999999999999999999999999999999", MAX_VOUCHER_WEI);
        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.code, "NOT_FOUND");
      });
    });
  });

  it("validAfter/validUntil bracket 'now' by roughly -60s/+600s", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:tim", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI);
      const before = Math.floor(Date.now() / 1000);
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      const after = Math.floor(Date.now() / 1000);
      const body = await res.json();

      assert.ok(body.voucher.validAfter >= before - 61 && body.voucher.validAfter <= after - 59);
      assert.ok(body.voucher.validUntil >= before + 599 && body.voucher.validUntil <= after + 601);
    });
  });

  it("kill switch on -> 403 code FORBIDDEN_POLICY", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:una", cls: "citizen" } });
    const policy = new PolicyEngine({ killSwitch: () => true });
    const sp = sponsorship();
    await withServer({ verifier, policy, sponsorship: sp }, async ({ url }) => {
      // Never reached: policy is checked before the body is parsed.
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100 }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, "FORBIDDEN_POLICY");
    });
  });

  it("per-subject sponsor rate limit -> 403 code RATE_LIMITED", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:val", cls: "citizen" } });
    const policy = new PolicyEngine({ sponsorMaxPerMinute: { citizen: 1, agent: 60, org: 20 } });
    const sp = sponsorship();
    await withServer({ verifier, policy, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI);
      const first = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(first.status, 200);

      const second = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(second.status, 403);
      const body = await second.json();
      assert.equal(body.code, "RATE_LIMITED");
    });
  });

  it("a userOp whose requiredPrefund exceeds SIGNER_MAX_VOUCHER_WEI -> 403 code BUDGET_EXHAUSTED (ceiling, not ledger)", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:wes", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI + 1n);
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, "BUDGET_EXHAUSTED");
      assert.match(body.error, /ceiling/i);
    });
  });

  it("budget exhausted (daily cap smaller than the userOp's requiredPrefund) -> 403 code BUDGET_EXHAUSTED", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:wes2", cls: "citizen" } });
    const sp = sponsorship({ dailyCapWei: MAX_VOUCHER_WEI - 1n });
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI);
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, "BUDGET_EXHAUSTED");
    });
  });

  it("unknown chainId -> 403 code BUDGET_EXHAUSTED (unbudgeted chains are refused, not unlimited)", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:xin", cls: "citizen" } });
    const sp = sponsorship(); // only chain 100 is budgeted
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const userOperation = userOpCosting(address, MAX_VOUCHER_WEI);
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 999, userOperation }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, "BUDGET_EXHAUSTED");
    });
  });

  it("malformed body (missing chainId, wrong chainId type, missing userOperation, or malformed sender) -> 400", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:yan", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");

      const missingChainId = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      assert.equal(missingChainId.status, 400);

      const missingUserOp = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100 }),
      });
      assert.equal(missingUserOp.status, 400);

      const badSender = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({
          chainId: 100,
          userOperation: { ...userOpCosting(address, MAX_VOUCHER_WEI), sender: "not-an-address" },
        }),
      });
      assert.equal(badSender.status, 400);

      const badChainId = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: "100", userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      assert.equal(badChainId.status, 400);
    });
  });

  // M-4: parseBigIntField had no upper bound. A `nonce` string decoding to a
  // value above uint256's max reached `hashStableFields` -> viem's
  // `encodeAbiParameters`, which throws for an out-of-range uint256 — caught
  // only by the handler's generic top-level catch, answering 500 INTERNAL
  // instead of a clean 400. A malformed request must never look like a
  // server crash to the caller.
  it("a nonce string above uint256's max is a 400, not a 500 (M-4)", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:zack", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      // 2^256, one past uint256's max (2^256 - 1) — decimal, so `BigInt()`
      // parses it without complaint; only a bound check catches this.
      const tooLargeNonce = (2n ** 256n).toString();
      const userOperation = { ...userOpCosting(address, 1_000n), nonce: tooLargeNonce };

      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation }),
      });
      assert.equal(res.status, 400, "an out-of-range nonce must be a clean 400, not a 500 from an unhandled throw");
      const body = await res.json();
      assert.notEqual(body.code, "INTERNAL");
    });
  });

  describe("paymaster gas-limit defaults (SIGNER_PAYMASTER_VERIFICATION_GAS / SIGNER_PAYMASTER_POSTOP_GAS)", () => {
    it("omitted paymaster gas limits are filled in with the configured defaults and echoed back in the response", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:gigi", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const address = await createAccount(url, "tok");
        // `userOpCosting` sets both fields to "0" explicitly; delete them to
        // simulate a client that omits them entirely.
        const userOperation = userOpCosting(address, 1_000n);
        delete userOperation.paymasterVerificationGasLimit;
        delete userOperation.paymasterPostOpGasLimit;

        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();

        assert.equal(body.paymasterVerificationGasLimit, DEFAULT_VERIFICATION_GAS.toString());
        assert.equal(body.paymasterPostOpGasLimit, DEFAULT_POSTOP_GAS.toString());

        // userOpCosting's helper folds `costWei` entirely into callGasLimit at
        // maxFeePerGas = 1 wei/gas, so the applied defaults must show up
        // directly, gas-unit-for-wei, in the reserved requiredPrefund.
        const expectedCost = 1_000n + DEFAULT_VERIFICATION_GAS + DEFAULT_POSTOP_GAS;
        assert.equal(
          BigInt(body.voucher.maxCostWei),
          expectedCost,
          "requiredPrefund must reflect the applied default gas limits, not treat them as zero",
        );
      });
    });

    it("explicitly provided paymaster gas limits are used as-is and echoed back unchanged", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:hana", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const address = await createAccount(url, "tok");
        const userOperation = {
          ...userOpCosting(address, 1_000n),
          paymasterVerificationGasLimit: "12345",
          paymasterPostOpGasLimit: "6789",
        };

        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();

        assert.equal(body.paymasterVerificationGasLimit, "12345");
        assert.equal(body.paymasterPostOpGasLimit, "6789");
        assert.equal(BigInt(body.voucher.maxCostWei), 1_000n + 12345n + 6789n);
      });
    });

    it("a present but unparseable paymaster gas limit is still a 400, not silently defaulted", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:ines", cls: "citizen" } });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const address = await createAccount(url, "tok");
        const userOperation = { ...userOpCosting(address, 1_000n), paymasterVerificationGasLimit: "not-a-number" };

        const res = await fetch(`${url}/v1/sponsor`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ chainId: 100, userOperation }),
        });
        assert.equal(res.status, 400, "garbage is not the same input as omitted — must not silently apply the default");
      });
    });
  });

  describe("I1 — per-subject daily share", () => {
    it("a single subject cannot exceed their default 20% share, even though the chain's overall cap has room", async () => {
      const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:zoe", cls: "citizen" } });
      // dailyCapWei = 10x a voucher, so the default per-subject share
      // (dailyCapWei / 5) is exactly 2 vouchers' worth.
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const address = await createAccount(url, "tok");
        const call = () =>
          fetch(`${url}/v1/sponsor`, {
            method: "POST",
            headers: { authorization: "Bearer tok", "content-type": "application/json" },
            body: JSON.stringify({ chainId: 100, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
          });

        assert.equal((await call()).status, 200, "first voucher: within the subject's share");
        assert.equal((await call()).status, 200, "second voucher: lands exactly on the subject's share");

        const third = await call();
        assert.equal(third.status, 403, "third voucher: exceeds the subject's own share");
        const body = await third.json();
        assert.equal(body.code, "BUDGET_EXHAUSTED");
        assert.match(body.error, /per-subject/i);
      });
    });

    it("one subject exhausting their own share does not block a different subject on the same chain", async () => {
      const verifier = new StaticTokenVerifier({
        tokA: { subject: "citizen:aaron", cls: "citizen" },
        tokB: { subject: "citizen:bianca", cls: "citizen" },
      });
      const sp = sponsorship();
      await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
        const addressA = await createAccount(url, "tokA");
        const addressB = await createAccount(url, "tokB");
        const call = (token: string, address: `0x${string}`) =>
          fetch(`${url}/v1/sponsor`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ chainId: 100, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
          });

        await call("tokA", addressA);
        await call("tokA", addressA);
        assert.equal((await call("tokA", addressA)).status, 403, "aaron's own share is now exhausted");

        const bianca = await call("tokB", addressB);
        assert.equal(bianca.status, 200, "bianca's independent share is untouched by aaron's exhaustion");
      });
    });
  });

  it("missing bearer token -> 401 UNAUTHORIZED (auth is still checked before the budget)", async () => {
    const sp = sponsorship();
    await withServer({ sponsorship: sp }, async ({ url }) => {
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100 }),
      });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).code, "UNAUTHORIZED");
    });
  });

  it("no sponsorship configured (no SIGNER_BUDGETS) -> 404 NOT_FOUND, feature disabled", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:zed", cls: "citizen" } });
    await withServer({ verifier }, async ({ url }) => {
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100 }),
      });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).code, "NOT_FOUND");
    });
  });

  it("chain has a budget but no paymaster configured for it -> 404 NOT_FOUND (config gap, not a broken signature)", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:zed2", cls: "citizen" } });
    const sp = sponsorship({ paymaster: null });
    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100 }),
      });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).code, "NOT_FOUND");
    });
  });

  it("SIGNER_PAYMASTERS is per-chain: chain A sponsors fine while chain B (budgeted, no paymaster entry) 404s", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:multi", cls: "citizen" } });
    const chainA = 100;
    const chainB = 137;
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const ledger = new BudgetLedger({
      budgets: [
        { chainId: chainA, dailyCapWei: MAX_VOUCHER_WEI * 10n },
        { chainId: chainB, dailyCapWei: MAX_VOUCHER_WEI * 10n },
      ],
      store: new MemoryBudgetStore(),
    });
    const paymasters = new Map<number, `0x${string}`>([[chainA, PAYMASTER]]); // chainB deliberately absent
    const sp: SignerServerOpts["sponsorship"] = {
      ledger,
      signer,
      maxVoucherWei: MAX_VOUCHER_WEI,
      paymasters,
      paymasterVerificationGasLimit: DEFAULT_VERIFICATION_GAS,
      paymasterPostOpGasLimit: DEFAULT_POSTOP_GAS,
    };

    await withServer({ verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");

      const okRes = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: chainA, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      assert.equal(okRes.status, 200, "chain A has a configured paymaster and must sponsor");
      assert.equal((await okRes.json()).paymaster, PAYMASTER);

      const missingRes = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: chainB, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      assert.equal(missingRes.status, 404, "chain B is budgeted but has no paymaster address — 404, not BUDGET_EXHAUSTED");
      assert.equal((await missingRes.json()).code, "NOT_FOUND");
    });
  });

  it("audit records chainId, sender, costWei (string), and allowed — never the signature", async () => {
    const audit = new MemoryAuditSink();
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:aya", cls: "citizen" } });
    const sp = sponsorship();
    await withServer({ audit, verifier, sponsorship: sp }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      const body = await res.json();

      const event = audit.events.find((e) => e.action === "sponsor" && e.allowed);
      assert.ok(event, "expected an allowed sponsor audit event");
      assert.equal(event?.meta?.chainId, 100);
      assert.equal(event?.meta?.sender, address);
      assert.equal(event?.meta?.costWei, MAX_VOUCHER_WEI.toString());
      assert.equal(event?.meta?.allowed, true);

      const serialized = JSON.stringify(audit.events);
      assert.ok(!serialized.includes(body.signature), "the audit log must never carry the voucher signature");
    });
  });

  it("a throwing event sink does not fail a successful sponsor request (the voucher and its budget reservation must not be lost to a metering failure)", async () => {
    const verifier = new StaticTokenVerifier({ tok: { subject: "citizen:zora", cls: "citizen" } });
    const sp = sponsorship();
    const throwingEvents: EventSink = {
      async record() {
        throw new Error("simulated event-sink failure (e.g. disk full)");
      },
    };
    await withServer({ verifier, sponsorship: sp, events: throwingEvents }, async ({ url }) => {
      const address = await createAccount(url, "tok");
      const res = await fetch(`${url}/v1/sponsor`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ chainId: 100, userOperation: userOpCosting(address, MAX_VOUCHER_WEI) }),
      });
      assert.equal(
        res.status,
        200,
        "a throwing event sink must not turn an already-signed, already-budget-reserved sponsorship into a 500",
      );
      const body = await res.json();
      assert.ok(body.signature, "the caller must still receive the voucher it was granted");
    });
  });
});

