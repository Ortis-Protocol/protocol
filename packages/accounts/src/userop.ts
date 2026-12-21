/**
 * UserOperation construction — the pure-encoding half of the SDK's gasless
 * pipeline. Everything here mirrors a byte layout pinned elsewhere:
 *
 * - `encodeExecute` produces Kernel v3.1 `execute(bytes32,bytes)` calldata
 *   (ERC-7579 ExecLib): single call = packed `target(20) ‖ value(32) ‖ data`,
 *   batch = `abi.encode(Execution[])`, mode byte 0 = callType (0x00 single /
 *   0x01 batch). The Foundry E2E (`contracts/test/KernelAccountE2E.t.sol`)
 *   executes calldata built exactly this way through a real Kernel account.
 * - `toRpcUserOperation` converts the packed EntryPoint v0.7 shape to the
 *   UNPACKED ERC-4337 RPC wire form bundlers (Alto) speak: `initCode` splits
 *   into `factory`/`factoryData`, `paymasterAndData` into `paymaster` + two
 *   16-byte gas limits + `paymasterData` — so the values a bundler sees are
 *   always sliced from the exact bytes the account signed, never carried
 *   separately where they could drift.
 * - `stubPaymasterAndData` is the 372-byte structurally-valid placeholder
 *   the signer README's estimation rule requires: gas MUST be estimated
 *   with a full-size stub BEFORE sponsoring, because re-estimating after
 *   would change signature-covered fields and invalidate the voucher. The
 *   stub's `validUntil` is deliberately nonzero (the paymaster reverts on
 *   zero) and its dummy signature is canonical low-s (the high-s `0xff…`
 *   convention is exactly what made `ECDSA.recover` revert during
 *   estimation — the tryRecover lesson).
 */
import { concatHex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, slice } from "viem";

/** EntryPoint v0.7's PackedUserOperation minus `signature` — the shape the
 * signer hashes and signs. Field-compatible with `@ortis-protocol/signer`'s
 * `PackedUserOperationV07` (type-only twin: that package is a server-side
 * devDependency here, never a runtime import). */
export interface PackedUserOperation {
  sender: `0x${string}`;
  nonce: bigint;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  accountGasLimits: `0x${string}`;
  preVerificationGas: bigint;
  gasFees: `0x${string}`;
  paymasterAndData: `0x${string}`;
}

/** One call for the account to make. `value` defaults to 0, `data` to none. */
export interface Call {
  to: `0x${string}`;
  value?: bigint;
  data?: `0x${string}`;
}

const EXECUTE_ABI = [
  {
    type: "function",
    name: "execute",
    stateMutability: "payable",
    inputs: [
      { type: "bytes32", name: "execMode" },
      { type: "bytes", name: "executionCalldata" },
    ],
    outputs: [],
  },
] as const;

/** ERC-7579 ExecMode: byte0 callType, byte1 execType (0x00 = default,
 * revert-on-failure), rest zero. */
const MODE_SINGLE = `0x${"00".repeat(32)}` as const;
const MODE_BATCH = `0x01${"00".repeat(31)}` as const;

/** Canonical low-s dummy signature for gas estimation. 65 bytes. */
export const DUMMY_SIGNATURE = `0x${"01".repeat(64)}1b` as const;

function toUint256Hex(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}` as `0x${string}`;
}

/** Kernel `execute` calldata for one or more calls. */
export function encodeExecute(calls: Call[]): `0x${string}` {
  if (calls.length === 0) {
    throw new Error("encodeExecute needs at least one call");
  }
  if (calls.length === 1) {
    const call = calls[0]!;
    const payload = concatHex([call.to, toUint256Hex(call.value ?? 0n), call.data ?? "0x"]);
    return encodeFunctionData({ abi: EXECUTE_ABI, functionName: "execute", args: [MODE_SINGLE, payload] });
  }
  const payload = encodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { type: "address", name: "target" },
          { type: "uint256", name: "value" },
          { type: "bytes", name: "callData" },
        ],
      },
    ],
    [calls.map((call) => ({ target: call.to, value: call.value ?? 0n, callData: call.data ?? "0x" }))],
  );
  return encodeFunctionData({ abi: EXECUTE_ABI, functionName: "execute", args: [MODE_BATCH, payload] });
}

/** Packs two 128-bit values into one bytes32 the way EntryPoint v0.7 packs
 * `accountGasLimits` (verificationGasLimit hi / callGasLimit lo) and
 * `gasFees` (maxPriorityFeePerGas hi / maxFeePerGas lo). */
export function packHiLo(hi: bigint, lo: bigint): `0x${string}` {
  return `0x${hi.toString(16).padStart(32, "0")}${lo.toString(16).padStart(32, "0")}` as `0x${string}`;
}

export function unpackHiLo(packed: `0x${string}`): { hi: bigint; lo: bigint } {
  return { hi: BigInt(slice(packed, 0, 16)), lo: BigInt(slice(packed, 16, 32)) };
}

/**
 * The 372-byte estimation stub: 20B paymaster ‖ 16B+16B gas-limit header ‖
 * 320B tail in the exact `NetizenVerifyingPaymaster` layout
 * (`abi.encode(validAfter, validUntil, nonce, subjectHash, maxCostWei,
 * signature)`), with dummy values that fail signature recovery cleanly
 * (`SIG_VALIDATION_FAILED`, tolerated during estimation) instead of
 * reverting the simulation.
 */
export function stubPaymasterAndData(paymaster: `0x${string}`): `0x${string}` {
  const tail = encodeAbiParameters(
    [
      { type: "uint48" }, // validAfter
      { type: "uint48" }, // validUntil — nonzero: zero reverts on-chain
      { type: "bytes32" }, // voucher nonce
      { type: "bytes32" }, // subjectHash
      { type: "uint256" }, // maxCostWei
      { type: "bytes" }, // signature (65 bytes, canonical low-s dummy)
    ],
    [0, 2 ** 48 - 1, `0x${"11".repeat(32)}`, `0x${"11".repeat(32)}`, 1n, DUMMY_SIGNATURE],
  );
  return concatHex([
    paymaster,
    `0x${(80_000n).toString(16).padStart(32, "0")}`,
    `0x${(50_000n).toString(16).padStart(32, "0")}`,
    tail,
  ]);
}

function quantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

/**
 * The unpacked ERC-4337 v0.7 RPC wire form (what `eth_sendUserOperation` /
 * `eth_estimateUserOperationGas` take). Empty `initCode`/`paymasterAndData`
 * omit their fields entirely — bundlers treat `factory: null` and absent
 * differently across versions, and absent is the portable spelling.
 */
export function toRpcUserOperation(op: PackedUserOperation, signature: `0x${string}`): Record<string, string> {
  const { hi: verificationGasLimit, lo: callGasLimit } = unpackHiLo(op.accountGasLimits);
  const { hi: maxPriorityFeePerGas, lo: maxFeePerGas } = unpackHiLo(op.gasFees);
  const rpc: Record<string, string> = {
    sender: op.sender,
    nonce: quantity(op.nonce),
    callData: op.callData,
    callGasLimit: quantity(callGasLimit),
    verificationGasLimit: quantity(verificationGasLimit),
    preVerificationGas: quantity(op.preVerificationGas),
    maxFeePerGas: quantity(maxFeePerGas),
    maxPriorityFeePerGas: quantity(maxPriorityFeePerGas),
    signature,
  };
  if (op.initCode !== "0x") {
    rpc.factory = slice(op.initCode, 0, 20);
    rpc.factoryData = op.initCode.length > 42 ? slice(op.initCode, 20) : "0x";
  }
  if (op.paymasterAndData !== "0x") {
    rpc.paymaster = slice(op.paymasterAndData, 0, 20);
    rpc.paymasterVerificationGasLimit = quantity(BigInt(slice(op.paymasterAndData, 20, 36)));
    rpc.paymasterPostOpGasLimit = quantity(BigInt(slice(op.paymasterAndData, 36, 52)));
    rpc.paymasterData = op.paymasterAndData.length > 106 ? slice(op.paymasterAndData, 52) : "0x";
  }
  return rpc;
}

/** Type-only twin of `@ortis-protocol/signer`'s `UserOperationV07`: the
 * stable fields a sponsorship voucher is signed over. Declared here so the
 * published package carries no type import from the server-side signer;
 * the two are structurally identical and must stay so. */
export interface UserOperationV07 {
  sender: `0x${string}`;
  nonce: bigint;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  accountGasLimits: `0x${string}`;
  preVerificationGas: bigint;
  gasFees: `0x${string}`;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
}
