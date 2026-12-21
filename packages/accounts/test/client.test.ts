import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { concatHex, decodeAbiParameters, numberToHex, slice, verifyMessage } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { npubDecode } from "@ortis-protocol/nostr";
import type { NetizenManifest } from "@ortis-protocol/protocol";
import {
  BudgetLedger,
  MemoryAuditSink,
  MemoryBudgetStore,
  MemoryKeyStore,
  PolicyEngine,
  StaticTokenVerifier,
  Vault,
  VoucherSigner,
  createSignerServer,
  encodePaymasterAndData,
  hashStableFields,
  hashSubject,
  verifySponsorshipVoucher,
  type SignerServerOpts,
  type UserOperationV07,
} from "@ortis-protocol/signer";
import {
  BudgetExhaustedError,
  createNetizenAccount,
  createNodeAccountClient,
  NeedsStepUpError,
  RateLimitedError,
} from "../src/index.js";

/**
 * Same fixture the protocol package's own tests use, resolved relative to the
 * monorepo layout (matches `packages/cli/test/render.test.ts`) rather than
 * through package resolution, since we only want the JSON, not a subpath
 * import contract.
 */
const roebel = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../protocol/examples/roebel.netizen.json", import.meta.url)), "utf8"),
) as NetizenManifest;

/**
 * Boots a real `createSignerServer` on an ephemeral port for the duration of
 * one test — no mocking of the HTTP layer the SDK talks to. Mirrors
 * `packages/signer/test/api.test.ts`'s `withServer` helper.
 */
async function withSigner(
  tokens: Record<string, { subject: string; cls: "citizen" | "agent" | "org"; stepUp?: boolean }>,
  fn: (signerUrl: string) => Promise<void>,
  opts: { killSwitch?: () => boolean; sponsorship?: SignerServerOpts["sponsorship"] } = {},
): Promise<void> {
  const vault = new Vault({ store: new MemoryKeyStore(), masterKey: randomBytes(32).toString("hex") });
  const policy = new PolicyEngine({ killSwitch: opts.killSwitch });
  const audit = new MemoryAuditSink();
  const verifier = new StaticTokenVerifier(tokens);

  const server: Server = createSignerServer({ vault, policy, audit, verifier, sponsorship: opts.sponsorship });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The Röbel fixture with its `authBridge` swapped to point at an in-process
 * test signer — everything else about the manifest is untouched. */
function netizenManifest(signerUrl: string): NetizenManifest {
  return {
    ...roebel,
    identity: {
      ...roebel.identity!,
      authBridge: {
        ...roebel.identity!.authBridge,
        provider: "netizen",
        signer: { url: signerUrl, enabled: true },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// sponsorUserOperation — Task 4. Same "real in-process signer, no HTTP
// mocking" pattern as (a)-(f) above, extended with a `sponsorship` config so
// `/v1/sponsor` is actually reachable (it 404s on any signer that doesn't
// declare one — see `packages/signer/src/api.ts`).
// ---------------------------------------------------------------------------

const PAYMASTER = "0xcccccccccccccccccccccccccccccccccccccccc" as const;
const MAX_VOUCHER_WEI = 30_000_000_000_000_000n;

/** Builds a `sponsorship` config for chain 100, holding onto the
 * `VoucherSigner` instance so a test can verify against `.address` directly
 * — the exact same rule `packages/signer/test/api.test.ts` follows. */
function sponsorshipConfig(
  overrides: {
    dailyCapWei?: bigint;
    paymasterVerificationGasLimit?: bigint;
    paymasterPostOpGasLimit?: bigint;
  } = {},
): SignerServerOpts["sponsorship"] {
  const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
  const ledger = new BudgetLedger({
    budgets: [{ chainId: 100, dailyCapWei: overrides.dailyCapWei ?? MAX_VOUCHER_WEI * 10n }],
    store: new MemoryBudgetStore(),
  });
  return {
    ledger,
    signer,
    maxVoucherWei: MAX_VOUCHER_WEI,
    paymasters: new Map([[100, PAYMASTER]]),
    paymasterVerificationGasLimit: overrides.paymasterVerificationGasLimit ?? 80_000n,
    paymasterPostOpGasLimit: overrides.paymasterPostOpGasLimit ?? 50_000n,
  };
}

/** Packs two values into one bytes32 the way EntryPoint v0.7 packs
 * `accountGasLimits`/`gasFees` — same helper as
 * `packages/signer/test/api.test.ts`'s. */
function packHiLo(hi: bigint, lo: bigint): `0x${string}` {
  return concatHex([numberToHex(hi, { size: 16 }), numberToHex(lo, { size: 16 })]);
}

/** A userOp whose `requiredPrefund` is exactly `costWei`: everything folded
 * into `callGasLimit` at `maxFeePerGas = 1` wei/gas, so
 * `(0 + costWei + 0 + 0 + 0) * 1 == costWei` — deterministic, easy to reason
 * about for the budget tests below. */
function opCosting(sender: `0x${string}`, costWei: bigint, gasLimits: { paymasterVerificationGasLimit: bigint; paymasterPostOpGasLimit: bigint } = { paymasterVerificationGasLimit: 0n, paymasterPostOpGasLimit: 0n }): UserOperationV07 {
  return {
    sender,
    nonce: 0n,
    initCode: "0x",
    callData: "0x",
    accountGasLimits: packHiLo(0n, costWei),
    preVerificationGas: 0n,
    gasFees: packHiLo(0n, 1n),
    ...gasLimits,
  };
}

/** Decodes `paymasterAndData` back into its header (paymaster + the two gas
 * limits) and its ABI-encoded tail (the voucher's non-hash fields +
 * signature) — the exact inverse of `encodePaymasterAndData`
 * (`packages/signer/src/vouchers.ts`). `userOpHash` is deliberately absent
 * from the encoded bytes (the paymaster contract recomputes it from the
 * actual userOp rather than trusting a value in calldata), so a caller
 * reconstructing the full voucher for `verifySponsorshipVoucher` supplies it
 * separately via `hashStableFields(op)`. */
function decodePaymasterAndData(data: `0x${string}`) {
  const paymaster = slice(data, 0, 20) as `0x${string}`;
  const paymasterVerificationGasLimit = BigInt(slice(data, 20, 36));
  const paymasterPostOpGasLimit = BigInt(slice(data, 36, 52));
  const [validAfter, validUntil, nonce, subjectHash, maxCostWei, signature] = decodeAbiParameters(
    [
      { type: "uint48" },
      { type: "uint48" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "bytes" },
    ] as const,
    slice(data, 52),
  );
  return {
    paymaster,
    paymasterVerificationGasLimit,
    paymasterPostOpGasLimit,
    validAfter,
    validUntil,
    nonce,
    subjectHash,
    maxCostWei,
    signature,
  };
}

test("(g) sponsorUserOperation: the embedded voucher verifies against the node's signer, and paymasterAndData matches encodePaymasterAndData's own output", async () => {
  const sp = sponsorshipConfig();
  await withSigner(
    { "tok-sam": { subject: "citizen:sam", cls: "citizen" } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "tok-sam" });
      const op = opCosting(account.smartAccountAddress, MAX_VOUCHER_WEI);

      const result = await account.sponsorUserOperation(100, op);
      assert.equal(result.paymaster, PAYMASTER);
      assert.ok(result.validAfter < result.validUntil);

      const decoded = decodePaymasterAndData(result.paymasterAndData);
      assert.equal(decoded.subjectHash, hashSubject("citizen:sam"));
      assert.equal(decoded.maxCostWei, MAX_VOUCHER_WEI, "the reserved cost must be the userOp's real requiredPrefund");

      const voucher = {
        userOpHash: hashStableFields(op),
        subjectHash: decoded.subjectHash,
        maxCostWei: decoded.maxCostWei,
        validAfter: decoded.validAfter,
        validUntil: decoded.validUntil,
        nonce: decoded.nonce,
      };
      const ok = await verifySponsorshipVoucher(voucher, decoded.signature, sp!.signer.address, {
        chainId: 100,
        paymaster: PAYMASTER,
      });
      assert.ok(ok, "the voucher packed inside paymasterAndData must verify against the node's own sponsorship signer");

      const expected = encodePaymasterAndData({
        paymaster: PAYMASTER,
        paymasterVerificationGasLimit: decoded.paymasterVerificationGasLimit,
        paymasterPostOpGasLimit: decoded.paymasterPostOpGasLimit,
        voucher,
        signature: decoded.signature,
      });
      assert.equal(
        result.paymasterAndData,
        expected,
        "sponsorUserOperation's bytes must equal what encodePaymasterAndData would build from the same voucher/signature",
      );
    },
    { sponsorship: sp },
  );
});

test("(h) sponsorUserOperation surfaces exactly the gas limits the signer used, so a caller rebuilds the userOp with what was actually signed", async () => {
  // The node's configured defaults are deliberately DIFFERENT from what the
  // client sends, so an assertion that the response merely matches "some"
  // gas limit could not pass by accident — it must be the caller's own
  // values, echoed back untouched (per packages/signer's README: "a value
  // the client DID send is used as-is, never overridden").
  const sp = sponsorshipConfig({ paymasterVerificationGasLimit: 80_000n, paymasterPostOpGasLimit: 50_000n });
  await withSigner(
    { "tok-priya": { subject: "citizen:priya", cls: "citizen" } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "tok-priya" });
      const op = opCosting(account.smartAccountAddress, 1_000n, {
        paymasterVerificationGasLimit: 12_345n,
        paymasterPostOpGasLimit: 6_789n,
      });

      const result = await account.sponsorUserOperation(100, op);
      assert.equal(result.paymasterVerificationGasLimit, 12_345n);
      assert.equal(result.paymasterPostOpGasLimit, 6_789n);

      // The gas limits are covered by the voucher's signature — rebuilding
      // the op with exactly the echoed values must hash to what was signed.
      const rebuilt: UserOperationV07 = {
        ...op,
        paymasterVerificationGasLimit: result.paymasterVerificationGasLimit,
        paymasterPostOpGasLimit: result.paymasterPostOpGasLimit,
      };
      const decoded = decodePaymasterAndData(result.paymasterAndData);
      const voucher = {
        userOpHash: hashStableFields(rebuilt),
        subjectHash: decoded.subjectHash,
        maxCostWei: decoded.maxCostWei,
        validAfter: decoded.validAfter,
        validUntil: decoded.validUntil,
        nonce: decoded.nonce,
      };
      const ok = await verifySponsorshipVoucher(voucher, decoded.signature, sp!.signer.address, {
        chainId: 100,
        paymaster: PAYMASTER,
      });
      assert.ok(ok, "the rebuilt userOp (using the echoed gas limits) must hash to what the voucher actually signed");
    },
    { sponsorship: sp },
  );
});

test("(i) sponsorUserOperation on a chain whose daily budget is exhausted throws BudgetExhaustedError", async () => {
  const sp = sponsorshipConfig({ dailyCapWei: 0n });
  await withSigner(
    { "tok-exhausted": { subject: "citizen:exhausted", cls: "citizen" } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "tok-exhausted" });
      const op = opCosting(account.smartAccountAddress, 1n); // any nonzero cost exceeds a 0 daily cap
      await assert.rejects(() => account.sponsorUserOperation(100, op), BudgetExhaustedError);
    },
    { sponsorship: sp },
  );
});

test("(j) sponsorUserOperation for a sender that is not the caller's own account throws, never silently succeeds", async () => {
  const sp = sponsorshipConfig();
  await withSigner(
    { "tok-mallory": { subject: "citizen:mallory", cls: "citizen" } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "tok-mallory" });
      const someoneElsesAccount = "0x1111111111111111111111111111111111111111" as const;
      const op = opCosting(someoneElsesAccount, 0n);
      await assert.rejects(
        () => account.sponsorUserOperation(100, op),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(!(error instanceof BudgetExhaustedError), "a sender mismatch is a policy denial, not a budget one");
          assert.match(error.message, /FORBIDDEN_POLICY/, "message should carry the machine code");
          return true;
        },
      );
    },
    { sponsorship: sp },
  );
});

test("(a) provider \"netizen\": signMessage produces a signature that verifies against the returned address", async () => {
  await withSigner({ "citizen-token": { subject: "citizen:alice", cls: "citizen" } }, async (signerUrl) => {
    const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });
    assert.match(account.address, /^0x[0-9a-fA-F]{40}$/);

    const message = "Netizen accounts SDK smoke test";
    const signature = await account.signMessage(message);
    const ok = await verifyMessage({ address: account.address, message, signature });
    assert.ok(ok, "signature must verify against the account's own address");
  });
});

test("(b) nostrIdentity() is stable across calls and both results decode to the same pubkey", async () => {
  await withSigner({ "citizen-token": { subject: "citizen:bob", cls: "citizen" } }, async (signerUrl) => {
    const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });

    const first = await account.nostrIdentity();
    const second = await account.nostrIdentity();

    assert.equal(first.npub, second.npub, "the same wallet must reproduce the same npub every time");
    assert.equal(first.publicKeyHex, second.publicKeyHex);
    assert.equal(npubDecode(first.npub), first.publicKeyHex);
    assert.equal(npubDecode(second.npub), second.publicKeyHex);
  });
});

test("(k) account creation yields the Nostr identity eagerly — npub/nostrPublicKey need no second ceremony, and match the lazy nostrIdentity() re-derivation", async () => {
  await withSigner({ "citizen-token": { subject: "citizen:kalani", cls: "citizen" } }, async (signerUrl) => {
    const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });

    // Present from creation, not behind a second async call.
    assert.match(account.npub, /^npub1[0-9a-z]+$/);
    assert.match(account.nostrPublicKey, /^[0-9a-f]{64}$/);
    assert.equal(npubDecode(account.npub), account.nostrPublicKey);

    // Same key expressed twice: the eager fields from create and the lazy
    // on-demand re-derivation must never disagree.
    const rederived = await account.nostrIdentity();
    assert.equal(rederived.npub, account.npub);
    assert.equal(rederived.publicKeyHex, account.nostrPublicKey);

    // The absolute rule, re-checked at the SDK boundary too: no secret key anywhere on
    // the eagerly-returned account object.
    assert.equal((account as unknown as Record<string, unknown>).secretKey, undefined);
    assert.equal((account as unknown as Record<string, unknown>).nostrSecretKey, undefined);
  });
});

test("(c) exportKey() without step-up throws NeedsStepUpError", async () => {
  await withSigner({ "citizen-token": { subject: "citizen:carol", cls: "citizen" } }, async (signerUrl) => {
    const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });
    await assert.rejects(() => account.exportKey(), NeedsStepUpError);
  });
});

test("(e) exportKey() rate-limited (second export within a minute) throws RateLimitedError, not NeedsStepUpError", async () => {
  await withSigner(
    { "citizen-token": { subject: "citizen:dana", cls: "citizen", stepUp: true } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });
      // First export consumes the once-per-minute allowance and must succeed.
      await account.exportKey();
      await assert.rejects(() => account.exportKey(), RateLimitedError);
    },
  );
});

test("(f) exportKey() denied by the kill switch throws a plain Error carrying the code, never NeedsStepUpError or RateLimitedError", async () => {
  // The kill switch must be OFF while the account is created (account creation
  // is itself policy-gated) and only flipped ON before the export attempt —
  // otherwise this test would just be re-testing "account creation is denied".
  let killSwitchOn = false;
  await withSigner(
    { "citizen-token": { subject: "citizen:erin", cls: "citizen", stepUp: true } },
    async (signerUrl) => {
      const account = await createNodeAccountClient(netizenManifest(signerUrl), { token: "citizen-token" });
      killSwitchOn = true;
      await assert.rejects(
        () => account.exportKey(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(!(error instanceof NeedsStepUpError), "kill-switch denial must not surface as NeedsStepUpError");
          assert.ok(!(error instanceof RateLimitedError), "kill-switch denial must not surface as RateLimitedError");
          assert.match(error.message, /FORBIDDEN_POLICY/, "message should carry the machine code");
          return true;
        },
      );
    },
    { killSwitch: () => killSwitchOn },
  );
});

test("(l) createNetizenAccount fails loudly, naming the likely cause, when the signer response is missing npub/nostrPublicKey (version skew: SDK ahead of a not-yet-updated signer)", async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/v1/accounts")) {
      // Simulates a signer that predates the Nostr-identity response: address only.
      return new Response(
        JSON.stringify({ address: "0x1111111111111111111111111111111111111111", created: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch in this test: ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    createNetizenAccount({ signerUrl: "http://signer.invalid", token: "tok", fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /npub/);
      assert.match(error.message, /nostrPublicKey/);
      assert.match(error.message, /predates the Nostr-identity response/);
      return true;
    },
  );
});

test("(d) provider \"thirdweb\" throws the documented hand-off message", async () => {
  // The Röbel fixture already declares provider "thirdweb" — no signer swap needed.
  await assert.rejects(
    () => createNodeAccountClient(roebel, { token: "irrelevant" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "thirdweb adapter lands with the app migration tranche — use the app's existing thirdweb stack",
      );
      return true;
    },
  );
});
