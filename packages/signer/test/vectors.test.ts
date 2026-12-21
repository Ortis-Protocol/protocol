/**
 * Cross-language contract test: the golden vector at
 * `contracts/test/fixtures/voucher-vector.json` is a complete worked
 * example produced and verified by the Solidity side
 * (`NetizenVerifyingPaymaster`, 25/25 green). This file proves the
 * TypeScript signer in `../src/vouchers.ts` reproduces every step of that
 * example byte-for-byte: `hashStableFields`, the EIP-712 digest, the
 * signature (using the vector's own private key), and both
 * `paymasterData` and the full `paymasterAndData`. If any of these
 * assertions fail, the TS signer and the Solidity paymaster have drifted
 * apart and vouchers signed by one will not verify on the other.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hashTypedData } from "viem";
import {
  encodePaymasterAndData,
  hashStableFields,
  SPONSORSHIP_PRIMARY_TYPE,
  SPONSORSHIP_VOUCHER_TYPES,
  VoucherSigner,
  verifySponsorshipVoucher,
  type SponsorshipVoucher,
  type UserOperationV07,
} from "../src/vouchers.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectorPath = join(here, "../../../contracts/test/fixtures/voucher-vector.json");
const vector = JSON.parse(readFileSync(vectorPath, "utf8")) as {
  domain: { name: string; version: string; chainId: string; verifyingContract: `0x${string}` };
  userOp: {
    sender: `0x${string}`;
    nonce: string;
    initCode: `0x${string}`;
    callData: `0x${string}`;
    accountGasLimits: `0x${string}`;
    preVerificationGas: string;
    gasFees: `0x${string}`;
    paymasterVerificationGasLimit: string;
    paymasterPostOpGasLimit: string;
  };
  voucher: {
    validAfter: string;
    validUntil: string;
    voucherNonce: `0x${string}`;
    subjectHash: `0x${string}`;
    maxCostWei: string;
  };
  hashStableFields: `0x${string}`;
  eip712Digest: `0x${string}`;
  signerPrivateKey: `0x${string}`;
  signerAddress: `0x${string}`;
  signature: `0x${string}`;
  paymasterData: `0x${string}`;
  paymasterAndData: `0x${string}`;
};

function vectorOp(): UserOperationV07 {
  const op = vector.userOp;
  return {
    sender: op.sender,
    nonce: BigInt(op.nonce),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: BigInt(op.preVerificationGas),
    gasFees: op.gasFees,
    paymasterVerificationGasLimit: BigInt(op.paymasterVerificationGasLimit),
    paymasterPostOpGasLimit: BigInt(op.paymasterPostOpGasLimit),
  };
}

function vectorVoucher(userOpHash: `0x${string}`): SponsorshipVoucher {
  return {
    userOpHash,
    subjectHash: vector.voucher.subjectHash,
    maxCostWei: BigInt(vector.voucher.maxCostWei),
    validAfter: Number(vector.voucher.validAfter),
    validUntil: Number(vector.voucher.validUntil),
    nonce: vector.voucher.voucherNonce,
  };
}

const ctx = {
  chainId: Number(vector.domain.chainId),
  paymaster: vector.domain.verifyingContract,
};

describe("golden vector (contracts/test/fixtures/voucher-vector.json)", () => {
  it("hashStableFields reproduces the vector's hashStableFields", () => {
    const hash = hashStableFields(vectorOp());
    assert.equal(hash, vector.hashStableFields);
  });

  it("the EIP-712 digest matches the vector's eip712Digest", () => {
    const userOpHash = hashStableFields(vectorOp());
    const voucher = vectorVoucher(userOpHash);

    const digest = hashTypedData({
      domain: {
        name: vector.domain.name,
        version: vector.domain.version,
        chainId: ctx.chainId,
        verifyingContract: ctx.paymaster,
      },
      types: SPONSORSHIP_VOUCHER_TYPES,
      primaryType: SPONSORSHIP_PRIMARY_TYPE,
      message: {
        userOpHash: voucher.userOpHash,
        subjectHash: voucher.subjectHash,
        maxCostWei: voucher.maxCostWei,
        validAfter: voucher.validAfter,
        validUntil: voucher.validUntil,
        nonce: voucher.nonce,
      },
    });

    assert.equal(digest, vector.eip712Digest);
  });

  it("signing with the vector's private key reproduces the vector's signature", async () => {
    const userOpHash = hashStableFields(vectorOp());
    const voucher = vectorVoucher(userOpHash);

    const signer = new VoucherSigner({ privateKey: vector.signerPrivateKey });
    assert.equal(signer.address.toLowerCase(), vector.signerAddress.toLowerCase());

    const signature = await signer.sign(voucher, ctx);
    assert.equal(signature, vector.signature);
  });

  it("the vector's signature verifies against the vector's signer address under the vector's ctx", async () => {
    const userOpHash = hashStableFields(vectorOp());
    const voucher = vectorVoucher(userOpHash);

    const ok = await verifySponsorshipVoucher(voucher, vector.signature, vector.signerAddress, ctx);
    assert.ok(ok, "the vector's own signature must verify under the vector's own domain");
  });

  it("encodePaymasterAndData reproduces the vector's paymasterData and paymasterAndData byte-for-byte", () => {
    const userOpHash = hashStableFields(vectorOp());
    const voucher = vectorVoucher(userOpHash);

    const paymasterAndData = encodePaymasterAndData({
      paymaster: ctx.paymaster,
      paymasterVerificationGasLimit: BigInt(vector.userOp.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(vector.userOp.paymasterPostOpGasLimit),
      voucher,
      signature: vector.signature,
    });

    assert.equal(paymasterAndData, vector.paymasterAndData.toLowerCase(), "paymasterAndData mismatch");

    // header = 20-byte paymaster + 16-byte paymasterVerificationGasLimit + 16-byte paymasterPostOpGasLimit
    const headerHexLen = 2 * (20 + 16 + 16);
    const paymasterData = `0x${paymasterAndData.slice(2 + headerHexLen)}`;
    assert.equal(paymasterData, vector.paymasterData.toLowerCase(), "paymasterData mismatch");
    assert.equal(paymasterData.length, 2 + 640, "paymasterData must be exactly 320 bytes");
  });
});
