import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeAbiParameters, slice, toFunctionSelector } from "viem";
import {
  DUMMY_SIGNATURE,
  encodeExecute,
  packHiLo,
  stubPaymasterAndData,
  toRpcUserOperation,
  unpackHiLo,
  type PackedUserOperation,
} from "../src/userop.js";

const TO = "0x1111111111111111111111111111111111111111" as const;
const EXECUTE_SELECTOR = toFunctionSelector("execute(bytes32,bytes)");

describe("encodeExecute", () => {
  it("single call: mode is bytes32(0), payload is packed target‖value‖data", () => {
    const data = encodeExecute([{ to: TO, value: 7n, data: "0xdeadbeef" }]);
    assert.equal(slice(data, 0, 4), EXECUTE_SELECTOR);
    const [mode, payload] = decodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes" }],
      `0x${data.slice(10)}`,
    );
    assert.equal(mode, `0x${"00".repeat(32)}`);
    // Kernel ExecLib single encoding: 20B target ‖ 32B value ‖ raw calldata.
    assert.equal(payload, `0x${TO.slice(2).toLowerCase()}${"00".repeat(31)}07deadbeef`);
  });

  it("single call defaults value to 0 and data to empty", () => {
    const data = encodeExecute([{ to: TO }]);
    const [, payload] = decodeAbiParameters([{ type: "bytes32" }, { type: "bytes" }], `0x${data.slice(10)}`);
    assert.equal(payload, `0x${TO.slice(2).toLowerCase()}${"00".repeat(32)}`);
  });

  it("batch: mode's first byte is 0x01, payload abi-decodes to Execution[]", () => {
    const data = encodeExecute([
      { to: TO, value: 1n, data: "0xaa" },
      { to: "0x2222222222222222222222222222222222222222", value: 0n, data: "0x" },
    ]);
    assert.equal(slice(data, 0, 4), EXECUTE_SELECTOR);
    const [mode, payload] = decodeAbiParameters([{ type: "bytes32" }, { type: "bytes" }], `0x${data.slice(10)}`);
    assert.equal(slice(mode as `0x${string}`, 0, 1), "0x01");
    const [executions] = decodeAbiParameters(
      [
        {
          type: "tuple[]",
          components: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }],
        },
      ],
      payload as `0x${string}`,
    ) as unknown as [[string, bigint, string][]];
    assert.equal(executions.length, 2);
    assert.equal(executions[0]![1], 1n);
  });

  it("rejects an empty call list", () => {
    assert.throws(() => encodeExecute([]), /at least one call/);
  });
});

describe("gas packing", () => {
  it("packHiLo/unpackHiLo round-trip", () => {
    const packed = packHiLo(300_000n, 150_000n);
    assert.equal(packed.length, 66);
    assert.deepEqual(unpackHiLo(packed), { hi: 300_000n, lo: 150_000n });
  });
});

describe("stubPaymasterAndData", () => {
  const stub = stubPaymasterAndData("0x3333333333333333333333333333333333333333");

  it("is exactly 372 bytes — the length the README's estimation rule pins", () => {
    assert.equal((stub.length - 2) / 2, 372);
  });

  it("starts with the paymaster address", () => {
    assert.equal(slice(stub, 0, 20), "0x3333333333333333333333333333333333333333");
  });

  it("carries a nonzero validUntil (zero deliberately reverts on-chain)", () => {
    // Tail layout mirrors encodePaymasterAndData: abi.encode(validAfter,
    // validUntil, nonce, subjectHash, maxCostWei, bytes signature).
    const tail = slice(stub, 52);
    const [, validUntil] = decodeAbiParameters(
      [{ type: "uint48" }, { type: "uint48" }],
      slice(tail, 0, 64),
    );
    assert.notEqual(validUntil, 0n);
  });
});

describe("toRpcUserOperation", () => {
  const base: PackedUserOperation = {
    sender: TO,
    nonce: 5n,
    initCode: "0x",
    callData: "0xabcdef",
    accountGasLimits: packHiLo(100_000n, 200_000n),
    preVerificationGas: 21_000n,
    gasFees: packHiLo(1_000_000_000n, 3_000_000_000n),
    paymasterAndData: "0x",
  };

  it("unpacks gas fields to hex quantities and omits empty factory/paymaster", () => {
    const rpc = toRpcUserOperation(base, DUMMY_SIGNATURE);
    assert.equal(rpc.sender, TO);
    assert.equal(rpc.nonce, "0x5");
    assert.equal(rpc.verificationGasLimit, "0x186a0");
    assert.equal(rpc.callGasLimit, "0x30d40");
    assert.equal(rpc.preVerificationGas, "0x5208");
    assert.equal(rpc.maxPriorityFeePerGas, "0x3b9aca00");
    assert.equal(rpc.maxFeePerGas, "0xb2d05e00");
    assert.equal(rpc.signature, DUMMY_SIGNATURE);
    assert.ok(!("factory" in rpc));
    assert.ok(!("paymaster" in rpc));
  });

  it("splits initCode into factory + factoryData", () => {
    const rpc = toRpcUserOperation(
      { ...base, initCode: "0x4444444444444444444444444444444444444444beef" },
      DUMMY_SIGNATURE,
    );
    assert.equal(rpc.factory, "0x4444444444444444444444444444444444444444");
    assert.equal(rpc.factoryData, "0xbeef");
  });

  it("splits paymasterAndData into paymaster, limits, and data", () => {
    const pad = stubPaymasterAndData("0x3333333333333333333333333333333333333333");
    const rpc = toRpcUserOperation({ ...base, paymasterAndData: pad }, DUMMY_SIGNATURE);
    assert.equal(rpc.paymaster, "0x3333333333333333333333333333333333333333");
    assert.equal(typeof rpc.paymasterVerificationGasLimit, "string");
    assert.equal(typeof rpc.paymasterPostOpGasLimit, "string");
    assert.equal(rpc.paymasterData, slice(pad, 52));
  });
});
