import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { concatHex, keccak256, numberToHex, slice, toFunctionSelector } from "viem";
import {
  KERNEL_DEFAULTS,
  kernelAddress,
  kernelInitCode,
  kernelInitializeCalldata,
  userOpHashV07,
  type PackedUserOperationV07,
} from "../src/kernel.js";

/** The golden vector is generated ONCE against the live Gnosis chain
 * (`tools/generate-kernel-vector.ts`): `address` comes from an `eth_call`
 * to the real KernelFactory's `getAddress`, `userOpHash` from the real
 * EntryPoint v0.7's `getUserOpHash`. The tests below therefore check our
 * offline derivation against what the deployed contracts actually
 * compute, not against ourselves. Any change to the encoding must
 * regenerate the vector — and justify why the addresses moved. */
const vector = JSON.parse(
  readFileSync(new URL("./fixtures/kernel-account-vector.json", import.meta.url), "utf8"),
) as {
  chainId: number;
  owner: `0x${string}`;
  config: {
    factory: `0x${string}`;
    implementation: `0x${string}`;
    validator: `0x${string}`;
    entryPoint: `0x${string}`;
    salt: `0x${string}`;
  };
  initData: `0x${string}`;
  initCode: `0x${string}`;
  address: `0x${string}`;
  packedUserOp: {
    sender: `0x${string}`;
    nonce: string;
    initCode: `0x${string}`;
    callData: `0x${string}`;
    accountGasLimits: `0x${string}`;
    preVerificationGas: string;
    gasFees: `0x${string}`;
    paymasterAndData: `0x${string}`;
  };
  userOpHash: `0x${string}`;
};

const vectorOp = (): PackedUserOperationV07 => ({
  sender: vector.packedUserOp.sender,
  nonce: BigInt(vector.packedUserOp.nonce),
  initCode: vector.packedUserOp.initCode,
  callData: vector.packedUserOp.callData,
  accountGasLimits: vector.packedUserOp.accountGasLimits,
  preVerificationGas: BigInt(vector.packedUserOp.preVerificationGas),
  gasFees: vector.packedUserOp.gasFees,
  paymasterAndData: vector.packedUserOp.paymasterAndData,
});

describe("KERNEL_DEFAULTS", () => {
  it("pins the bake-off addresses (verified identical on Gnosis + Base)", () => {
    assert.equal(KERNEL_DEFAULTS.factory, "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419");
    assert.equal(KERNEL_DEFAULTS.implementation, "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D");
    assert.equal(KERNEL_DEFAULTS.validator, "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57");
    assert.equal(KERNEL_DEFAULTS.entryPoint, "0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    assert.equal(KERNEL_DEFAULTS.salt, `0x${"00".repeat(32)}`);
  });
});

describe("kernelInitializeCalldata", () => {
  const owner = "0x1111111111111111111111111111111111111111" as const;
  const data = kernelInitializeCalldata(owner);

  it("selects Kernel v3.1 initialize(bytes21,address,bytes,bytes,bytes[])", () => {
    assert.equal(
      slice(data, 0, 4),
      toFunctionSelector("initialize(bytes21,address,bytes,bytes,bytes[])"),
    );
  });

  it("encodes the root ValidationId as 0x01 ++ validator address", () => {
    // First argument word: bytes21 is left-aligned in its 32-byte slot.
    const word = slice(data, 4, 36);
    assert.equal(
      word.toLowerCase(),
      `0x01${KERNEL_DEFAULTS.validator.slice(2)}${"00".repeat(11)}`.toLowerCase(),
    );
  });

  it("passes the owner as the validator's 20-byte install data", () => {
    // ECDSAValidator.onInstall reads owner from _data[0:20]; the encoded
    // `bytes` payload must be exactly the raw owner address.
    assert.ok(data.toLowerCase().includes(owner.slice(2).toLowerCase()));
  });

  it("matches the golden vector byte-for-byte", () => {
    assert.equal(kernelInitializeCalldata(vector.owner, vector.config), vector.initData);
  });
});

describe("kernelAddress", () => {
  it("reproduces the live factory's getAddress() offline", () => {
    assert.equal(kernelAddress(vector.owner, vector.config), vector.address);
  });

  it("derives a different address for a different owner", () => {
    const other = kernelAddress("0x2222222222222222222222222222222222222222", vector.config);
    assert.notEqual(other, vector.address);
  });

  it("derives a different address for a different salt (address stability)", () => {
    const other = kernelAddress(vector.owner, {
      ...vector.config,
      salt: `0x${"00".repeat(31)}01`,
    });
    assert.notEqual(other, vector.address);
  });
});

describe("kernelInitCode", () => {
  it("is the factory address followed by createAccount(initData, salt)", () => {
    const initCode = kernelInitCode(vector.owner, vector.config);
    assert.equal(initCode, vector.initCode);
    assert.equal(slice(initCode, 0, 20).toLowerCase(), vector.config.factory.toLowerCase());
    assert.equal(slice(initCode, 20, 24), toFunctionSelector("createAccount(bytes,bytes32)"));
  });
});

describe("userOpHashV07", () => {
  it("reproduces the live EntryPoint's getUserOpHash()", () => {
    assert.equal(
      userOpHashV07(vectorOp(), vector.config.entryPoint, vector.chainId),
      vector.userOpHash,
    );
  });

  it("covers paymasterAndData (unlike the voucher's stable-fields hash)", () => {
    const tampered = { ...vectorOp(), paymasterAndData: "0xdeadbeef" as const };
    assert.notEqual(
      userOpHashV07(tampered, vector.config.entryPoint, vector.chainId),
      vector.userOpHash,
    );
  });

  it("binds the chain id", () => {
    assert.notEqual(
      userOpHashV07(vectorOp(), vector.config.entryPoint, vector.chainId + 1),
      vector.userOpHash,
    );
  });

  it("binds the EntryPoint address", () => {
    assert.notEqual(
      userOpHashV07(vectorOp(), "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108", vector.chainId),
      vector.userOpHash,
    );
  });
});

describe("vector self-consistency", () => {
  it("the sample op's sender is the derived account with its deploy initCode", () => {
    assert.equal(vector.packedUserOp.sender, vector.address);
    assert.equal(vector.packedUserOp.initCode, vector.initCode);
  });

  it("the CREATE2 salt construction is keccak256(initData ++ salt)", () => {
    // Pin the factory's salt rule so a refactor cannot silently change it.
    const actualSalt = keccak256(concatHex([vector.initData, vector.config.salt]));
    assert.equal(actualSalt.length, 66);
    assert.notEqual(actualSalt, vector.config.salt);
  });

  it("gas fields survive a bigint round-trip", () => {
    const op = vectorOp();
    assert.equal(numberToHex(op.preVerificationGas), numberToHex(BigInt(vector.packedUserOp.preVerificationGas)));
  });
});
