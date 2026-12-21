import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { describe, it } from "node:test";
import { concatHex, numberToHex, recoverMessageAddress } from "viem";
import { createSignerServer, type SignerServerOpts } from "../src/api.js";
import { StaticTokenVerifier } from "../src/auth.js";
import { MemoryAuditSink } from "../src/audit.js";
import { MemoryEventSink } from "../src/events.js";
import { KERNEL_DEFAULTS, kernelInitCode, userOpHashV07, type PackedUserOperationV07 } from "../src/kernel.js";
import { PolicyEngine } from "../src/policy.js";
import { MemoryKeyStore, Vault } from "../src/vault.js";

const TOKEN = "citizen-token";
const SUBJECT = "citizen:alice";

async function withServer(
  overrides: Partial<SignerServerOpts>,
  fn: (ctx: { url: string; vault: Vault; audit: MemoryAuditSink; events: MemoryEventSink }) => Promise<void>,
): Promise<void> {
  const vault =
    overrides.vault ?? new Vault({ store: new MemoryKeyStore(), masterKey: randomBytes(32).toString("hex") });
  const audit = new MemoryAuditSink();
  const events = new MemoryEventSink();
  const server: Server = createSignerServer({
    vault,
    policy: overrides.policy ?? new PolicyEngine({}),
    audit,
    events,
    verifier: overrides.verifier ?? new StaticTokenVerifier({ [TOKEN]: { subject: SUBJECT, cls: "citizen" } }),
    sponsorship: overrides.sponsorship,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn({ url: `http://127.0.0.1:${port}`, vault, audit, events });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const packHiLo = (hi: bigint, lo: bigint): `0x${string}` =>
  concatHex([numberToHex(hi, { size: 16 }), numberToHex(lo, { size: 16 })]);

function packedOp(sender: `0x${string}`, overrides: Partial<PackedUserOperationV07> = {}): PackedUserOperationV07 {
  return {
    sender,
    nonce: 0n,
    initCode: "0x",
    callData: "0xdeadbeef",
    accountGasLimits: packHiLo(300_000n, 150_000n),
    preVerificationGas: 60_000n,
    gasFees: packHiLo(1_000_000_000n, 2_000_000_000n),
    paymasterAndData: concatHex(["0x2222222222222222222222222222222222222222", `0x${"11".repeat(32)}`]),
    ...overrides,
  };
}

function wireOp(op: PackedUserOperationV07): Record<string, unknown> {
  return {
    sender: op.sender,
    nonce: op.nonce.toString(),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: op.preVerificationGas.toString(),
    gasFees: op.gasFees,
    paymasterAndData: op.paymasterAndData,
  };
}

const post = (url: string, path: string, body: unknown, token = TOKEN) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe("smart-account fields on account routes", () => {
  it("POST /v1/accounts returns smartAccountAddress and accountConfig", async () => {
    await withServer({}, async ({ url, vault }) => {
      const res = await post(url, "/v1/accounts", {});
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        address: `0x${string}`;
        smartAccountAddress: `0x${string}`;
        accountConfig: { factory: string; entryPoint: string };
      };
      assert.equal(body.smartAccountAddress, await vault.getSmartAccountAddress(SUBJECT));
      assert.notEqual(body.smartAccountAddress, body.address);
      assert.equal(body.accountConfig.factory, KERNEL_DEFAULTS.factory);
      assert.equal(body.accountConfig.entryPoint, KERNEL_DEFAULTS.entryPoint);
    });
  });

  it("account routes return the ready-made deploy initCode", async () => {
    await withServer({}, async ({ url, vault }) => {
      const created = await post(url, "/v1/accounts", {});
      const createdBody = (await created.json()) as { initCode: `0x${string}` };
      const eoa = (await vault.getAddress(SUBJECT))!;
      // The signer, not the SDK, encodes the factory call — one source of
      // truth for bytes that determine the account's address.
      assert.equal(createdBody.initCode, kernelInitCode(eoa, vault.accountConfig));

      const me = await fetch(`${url}/v1/accounts/me`, { headers: { authorization: `Bearer ${TOKEN}` } });
      const meBody = (await me.json()) as { initCode: `0x${string}` };
      assert.equal(meBody.initCode, createdBody.initCode);
    });
  });

  it("GET /v1/accounts/me returns both addresses", async () => {
    await withServer({}, async ({ url, vault }) => {
      await post(url, "/v1/accounts", {});
      const res = await fetch(`${url}/v1/accounts/me`, { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { address: string; smartAccountAddress: string };
      assert.equal(body.smartAccountAddress, await vault.getSmartAccountAddress(SUBJECT));
      assert.equal(body.address, await vault.getAddress(SUBJECT));
    });
  });
});

describe("POST /v1/sign/userop", () => {
  it("requires auth", async () => {
    await withServer({}, async ({ url }) => {
      const res = await post(url, "/v1/sign/userop", {}, "wrong-token");
      assert.equal(res.status, 401);
    });
  });

  it("rejects a missing or malformed body as 400", async () => {
    await withServer({}, async ({ url }) => {
      await post(url, "/v1/accounts", {});
      const noChain = await post(url, "/v1/sign/userop", { userOperation: {} });
      assert.equal(noChain.status, 400);
      const badOp = await post(url, "/v1/sign/userop", { chainId: 100, userOperation: { sender: "nope" } });
      assert.equal(badOp.status, 400);
    });
  });

  it("refuses to sign for a sender that is not the subject's smart account", async () => {
    await withServer({}, async ({ url, vault }) => {
      await post(url, "/v1/accounts", {});
      // The subject's own EOA is exactly the wrong sender — the on-chain
      // actor is the smart account, and signing for anything else would
      // authorize someone else's operation.
      const eoa = (await vault.getAddress(SUBJECT))!;
      const res = await post(url, "/v1/sign/userop", { chainId: 100, userOperation: wireOp(packedOp(eoa)) });
      assert.equal(res.status, 403);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, "FORBIDDEN_POLICY");
    });
  });

  it("signs the recomputed EntryPoint hash for the subject's own smart account", async () => {
    await withServer({}, async ({ url, vault, events }) => {
      await post(url, "/v1/accounts", {});
      const eoa = (await vault.getAddress(SUBJECT))!;
      const sender = (await vault.getSmartAccountAddress(SUBJECT))!;
      const op = packedOp(sender);
      const res = await post(url, "/v1/sign/userop", { chainId: 100, userOperation: wireOp(op) });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { signature: `0x${string}`; userOpHash: `0x${string}` };

      const expectedHash = userOpHashV07(op, KERNEL_DEFAULTS.entryPoint, 100);
      assert.equal(body.userOpHash, expectedHash);
      // EIP-191 over the raw hash — what Kernel's ECDSAValidator recovers.
      const recovered = await recoverMessageAddress({ message: { raw: expectedHash }, signature: body.signature });
      assert.equal(recovered, eoa);

      const signed = events.events.filter((e) => e.kind === "userop.signed");
      assert.equal(signed.length, 1);
      assert.equal(signed[0]?.subject, SUBJECT);
      assert.equal(signed[0]?.chainId, 100);
    });
  });

  it("404s for a subject with no account yet", async () => {
    await withServer({}, async ({ url }) => {
      const res = await post(url, "/v1/sign/userop", {
        chainId: 100,
        userOperation: wireOp(packedOp("0x3333333333333333333333333333333333333333")),
      });
      assert.equal(res.status, 404);
    });
  });

  it("is policy-gated under the sign action", async () => {
    const policy = new PolicyEngine({ maxPerMinute: { citizen: 1 } });
    await withServer({ policy }, async ({ url, vault }) => {
      await post(url, "/v1/accounts", {});
      const sender = (await vault.getSmartAccountAddress(SUBJECT))!;
      const first = await post(url, "/v1/sign/userop", { chainId: 100, userOperation: wireOp(packedOp(sender)) });
      assert.equal(first.status, 200);
      const second = await post(url, "/v1/sign/userop", { chainId: 100, userOperation: wireOp(packedOp(sender)) });
      assert.equal(second.status, 403);
      const body = (await second.json()) as { code: string };
      assert.equal(body.code, "RATE_LIMITED");
    });
  });
});
