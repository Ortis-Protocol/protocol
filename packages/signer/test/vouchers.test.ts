import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { concatHex, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  encodePaymasterAndData,
  hashStableFields,
  hashSubject,
  requiredPrefund,
  SPONSORSHIP_DOMAIN_NAME,
  SPONSORSHIP_DOMAIN_VERSION,
  SPONSORSHIP_PRIMARY_TYPE,
  SPONSORSHIP_VOUCHER_TYPES,
  VoucherSigner,
  verifySponsorshipVoucher,
  type SponsorshipVoucher,
  type UserOperationV07,
} from "../src/vouchers.js";

const nonce32 = () => `0x${randomBytes(32).toString("hex")}` as `0x${string}`;

/** Packs two values into one bytes32 the way EntryPoint v0.7 packs
 * `accountGasLimits` (verificationGasLimit hi128 / callGasLimit lo128) and
 * `gasFees` (maxPriorityFeePerGas hi128 / maxFeePerGas lo128). */
function packHiLo(hi: bigint, lo: bigint): `0x${string}` {
  return concatHex([numberToHex(hi, { size: 16 }), numberToHex(lo, { size: 16 })]);
}

function sampleOp(overrides: Partial<UserOperationV07> = {}): UserOperationV07 {
  return {
    sender: "0x1111111111111111111111111111111111111111",
    nonce: 5n,
    initCode: "0x",
    callData: "0xabcdef",
    accountGasLimits: packHiLo(100_000n, 200_000n),
    preVerificationGas: 21_000n,
    gasFees: packHiLo(1_000_000_000n, 2_000_000_000n),
    paymasterVerificationGasLimit: 80_000n,
    paymasterPostOpGasLimit: 40_000n,
    ...overrides,
  };
}

const PAYMASTER_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const PAYMASTER_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const CTX_A = { chainId: 100, paymaster: PAYMASTER_A };

function sampleVoucher(overrides: Partial<SponsorshipVoucher> = {}): SponsorshipVoucher {
  return {
    userOpHash: hashStableFields(sampleOp()),
    subjectHash: hashSubject("citizen:alice"),
    maxCostWei: 1_000_000_000_000_000n,
    validAfter: 1_700_000_000,
    validUntil: 1_700_003_600,
    nonce: nonce32(),
    ...overrides,
  };
}

describe("hashStableFields", () => {
  it("is deterministic for the same userOp", () => {
    const op = sampleOp();
    assert.equal(hashStableFields(op), hashStableFields(sampleOp()));
  });

  const opTamperCases: Array<[string, Partial<UserOperationV07>]> = [
    ["sender", { sender: "0x2222222222222222222222222222222222222222" }],
    ["nonce", { nonce: 6n }],
    ["initCode", { initCode: "0x1234" }],
    ["callData", { callData: "0xdeadbeef" }],
    ["accountGasLimits (verificationGasLimit half)", { accountGasLimits: packHiLo(999_999n, 200_000n) }],
    ["accountGasLimits (callGasLimit half)", { accountGasLimits: packHiLo(100_000n, 999_999n) }],
    ["preVerificationGas", { preVerificationGas: 22_000n }],
    ["gasFees (maxPriorityFeePerGas half)", { gasFees: packHiLo(1_500_000_000n, 2_000_000_000n) }],
    ["gasFees (maxFeePerGas half)", { gasFees: packHiLo(1_000_000_000n, 3_000_000_000n) }],
    ["paymasterVerificationGasLimit", { paymasterVerificationGasLimit: 90_000n }],
    ["paymasterPostOpGasLimit", { paymasterPostOpGasLimit: 50_000n }],
  ];

  for (const [field, override] of opTamperCases) {
    it(`changes when ${field} changes`, () => {
      const base = hashStableFields(sampleOp());
      const tampered = hashStableFields(sampleOp(override));
      assert.notEqual(tampered, base, `hashStableFields must cover ${field}`);
    });
  }
});

describe("requiredPrefund", () => {
  it("matches EntryPoint v0.7's max-cost formula for a hand-computed example", () => {
    // verificationGasLimit=50_000, callGasLimit=150_000,
    // maxPriorityFeePerGas=1_500_000_000, maxFeePerGas=3_000_000_000,
    // paymasterVerificationGasLimit=60_000, paymasterPostOpGasLimit=20_000,
    // preVerificationGas=30_000.
    // totalGas = 50_000+150_000+60_000+20_000+30_000 = 310_000
    // requiredPrefund = 310_000 * 3_000_000_000 = 930_000_000_000_000
    const op = sampleOp({
      accountGasLimits: packHiLo(50_000n, 150_000n),
      gasFees: packHiLo(1_500_000_000n, 3_000_000_000n),
      paymasterVerificationGasLimit: 60_000n,
      paymasterPostOpGasLimit: 20_000n,
      preVerificationGas: 30_000n,
    });

    assert.equal(requiredPrefund(op), 930_000_000_000_000n);
  });

  it("uses callGasLimit and maxFeePerGas from the LOW half of their packed fields, not the high half", () => {
    // Swap hi/lo relative to the case above: if the halves were unpacked
    // backwards this would silently produce the same total by coincidence
    // only when hi==lo, so pick distinct values that make the swap detectable.
    const opLowSmall = sampleOp({
      accountGasLimits: packHiLo(150_000n, 50_000n), // verificationGasLimit=150_000, callGasLimit=50_000
      gasFees: packHiLo(3_000_000_000n, 1_500_000_000n), // maxPriorityFeePerGas=3e9, maxFeePerGas=1.5e9
      paymasterVerificationGasLimit: 60_000n,
      paymasterPostOpGasLimit: 20_000n,
      preVerificationGas: 30_000n,
    });

    // totalGas is unchanged (150_000+50_000 == 50_000+150_000 == 200_000, +60_000+20_000+30_000 = 310_000)
    // but maxFeePerGas is now the LOW half (1_500_000_000), not the high half (3_000_000_000).
    assert.equal(requiredPrefund(opLowSmall), 310_000n * 1_500_000_000n);
  });

  it("is 0 when maxFeePerGas unpacks to 0 — reserves nothing, self-defeating rather than exploitable", () => {
    // A userOp offering 0 wei/gas can't land on any real chain, so this
    // isn't a way to get free sponsorship; it's pinned here because a
    // caller reading `costWei` alone (not the full userOp) could otherwise
    // mistake "reserved 0" for "reservation was skipped."
    const op = sampleOp({ gasFees: packHiLo(1_000_000_000n, 0n) });
    assert.equal(requiredPrefund(op), 0n);
  });
});

describe("VoucherSigner / verifySponsorshipVoucher", () => {
  it("round-trips: a signed voucher verifies against the signer's own address under the same ctx", async () => {
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const voucher = sampleVoucher();
    const signature = await signer.sign(voucher, CTX_A);
    const ok = await verifySponsorshipVoucher(voucher, signature, signer.address, CTX_A);
    assert.ok(ok, "a fresh signature must verify against the signer's address");
  });

  it("rejects a signature checked against an unrelated address", async () => {
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const other = privateKeyToAccount(generatePrivateKey());
    const voucher = sampleVoucher();
    const signature = await signer.sign(voucher, CTX_A);
    const ok = await verifySponsorshipVoucher(voucher, signature, other.address, CTX_A);
    assert.equal(ok, false, "signature must not verify against a different expectedSigner");
  });

  it("rejects verification when the paymaster address differs — proves verifyingContract is in the domain", async () => {
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const voucher = sampleVoucher();
    const signature = await signer.sign(voucher, CTX_A);

    const ok = await verifySponsorshipVoucher(voucher, signature, signer.address, {
      chainId: CTX_A.chainId,
      paymaster: PAYMASTER_B,
    });
    assert.equal(
      ok,
      false,
      "a voucher signed for one paymaster deployment must not verify against another",
    );
  });

  it("rejects verification when chainId differs", async () => {
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const voucher = sampleVoucher();
    const signature = await signer.sign(voucher, CTX_A);

    const ok = await verifySponsorshipVoucher(voucher, signature, signer.address, {
      chainId: CTX_A.chainId + 1,
      paymaster: CTX_A.paymaster,
    });
    assert.equal(ok, false, "a voucher signed for one chain must not verify on another");
  });

  const voucherTamperCases: Array<[string, Partial<SponsorshipVoucher>]> = [
    ["userOpHash", { userOpHash: hashStableFields(sampleOp({ callData: "0x00" })) }],
    ["subjectHash", { subjectHash: hashSubject("citizen:mallory") }],
    ["maxCostWei", { maxCostWei: 2_000_000_000_000_000n }],
    ["validAfter", { validAfter: 1_700_000_001 }],
    ["validUntil", { validUntil: 1_700_003_601 }],
    ["nonce", { nonce: nonce32() }],
  ];

  for (const [field, override] of voucherTamperCases) {
    it(`flips verify to false when ${field} is tampered after signing`, async () => {
      const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
      const voucher = sampleVoucher();
      const signature = await signer.sign(voucher, CTX_A);
      const tampered = { ...voucher, ...override };
      const ok = await verifySponsorshipVoucher(tampered, signature, signer.address, CTX_A);
      assert.equal(ok, false, `tampering ${field} post-signing must invalidate the signature`);
    });
  }

  it("rejects (does not sign) a voucher whose covered userOp field changed after userOpHash was computed", async () => {
    // This proves the userOp binding end-to-end: sign over hashStableFields(op),
    // then show that a voucher carrying the hash of a DIFFERENT op (one
    // field flipped) fails to verify against the original signature.
    const op = sampleOp();
    const voucher = sampleVoucher({ userOpHash: hashStableFields(op) });
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const signature = await signer.sign(voucher, CTX_A);

    const tamperedOp = sampleOp({ callData: "0xffffffff" });
    const tamperedVoucher = { ...voucher, userOpHash: hashStableFields(tamperedOp) };
    const ok = await verifySponsorshipVoucher(tamperedVoucher, signature, signer.address, CTX_A);
    assert.equal(ok, false, "a userOp field change must invalidate the voucher signature");
  });

  it("sign() throws when validUntil is 0 (EntryPoint treats 0 as infinite validity)", async () => {
    const signer = new VoucherSigner({ privateKey: generatePrivateKey() });
    const voucher = sampleVoucher({ validUntil: 0 });
    await assert.rejects(
      () => signer.sign(voucher, CTX_A),
      /validUntil must be nonzero/,
      "sign() must refuse to sign a voucher with validUntil === 0",
    );
  });

  it("hashSubject is stable and produces a 32-byte (0x + 64 hex char) hash", () => {
    const a = hashSubject("citizen:alice");
    const b = hashSubject("citizen:alice");
    const c = hashSubject("citizen:bob");
    assert.equal(a, b, "hashSubject must be deterministic for the same input");
    assert.notEqual(a, c, "different subjects must hash differently");
    assert.match(a, /^0x[0-9a-f]{64}$/, "hashSubject must return a 32-byte 0x-prefixed hex hash");
  });

  it("pins the EIP-712 v2 struct name and field order for the paymaster contract", () => {
    const pinned = JSON.stringify({
      primaryType: SPONSORSHIP_PRIMARY_TYPE,
      types: SPONSORSHIP_VOUCHER_TYPES,
    });

    // This literal IS the contract: NetizenVerifyingPaymaster's
    // SPONSORSHIP_VOUCHER_TYPEHASH must encode this exact struct name,
    // field order, and field types. Any change here — even just
    // reordering fields — is an EIP-712 signing-domain change and must be
    // a deliberate, reviewed edit to this test, not an accidental side
    // effect of refactoring vouchers.ts.
    const expected = JSON.stringify({
      primaryType: "SponsorshipVoucher",
      types: {
        SponsorshipVoucher: [
          { name: "userOpHash", type: "bytes32" },
          { name: "subjectHash", type: "bytes32" },
          { name: "maxCostWei", type: "uint256" },
          { name: "validAfter", type: "uint48" },
          { name: "validUntil", type: "uint48" },
          { name: "nonce", type: "bytes32" },
        ],
      },
    });

    assert.equal(pinned, expected, "EIP-712 struct name/field order drifted — this breaks the paymaster");
  });

  it("domain name/version constants match what on-chain verification expects (v2)", () => {
    assert.equal(SPONSORSHIP_DOMAIN_NAME, "NetizenSponsorship");
    assert.equal(SPONSORSHIP_DOMAIN_VERSION, "2");
  });
});

describe("encodePaymasterAndData", () => {
  it("produces exactly 320 bytes of paymasterData (the contract rejects any other length)", () => {
    const voucher = sampleVoucher();
    const paymasterAndData = encodePaymasterAndData({
      paymaster: PAYMASTER_A,
      paymasterVerificationGasLimit: 80_000n,
      paymasterPostOpGasLimit: 40_000n,
      voucher,
      signature: `0x${"ab".repeat(65)}` as `0x${string}`,
    });

    // header = 20 (paymaster) + 16 (paymasterVerificationGasLimit) + 16 (paymasterPostOpGasLimit) = 52 bytes
    const headerHexLen = 2 * (20 + 16 + 16);
    const paymasterDataHex = paymasterAndData.slice(2 + headerHexLen);
    assert.equal(paymasterDataHex.length / 2, 320, "paymasterData must be exactly 320 bytes");
    assert.equal(paymasterAndData.length, 2 + headerHexLen + 640, "paymasterAndData must be header + 320 bytes");
  });

  it("throws when validUntil is 0", () => {
    const voucher = sampleVoucher({ validUntil: 0 });
    assert.throws(
      () =>
        encodePaymasterAndData({
          paymaster: PAYMASTER_A,
          paymasterVerificationGasLimit: 80_000n,
          paymasterPostOpGasLimit: 40_000n,
          voucher,
          signature: `0x${"ab".repeat(65)}` as `0x${string}`,
        }),
      /validUntil must be nonzero/,
    );
  });

  it("lowercases the output so it is byte-for-byte comparable regardless of input address casing", () => {
    const voucher = sampleVoucher();
    const checksummed = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" as const;
    const paymasterAndData = encodePaymasterAndData({
      paymaster: checksummed,
      paymasterVerificationGasLimit: 80_000n,
      paymasterPostOpGasLimit: 40_000n,
      voucher,
      signature: `0x${"ab".repeat(65)}` as `0x${string}`,
    });
    assert.equal(paymasterAndData, paymasterAndData.toLowerCase());
    assert.ok(paymasterAndData.startsWith(PAYMASTER_A));
  });
});
