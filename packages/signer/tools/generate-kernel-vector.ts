/**
 * Generates test/fixtures/kernel-account-vector.json — the golden vector
 * pinning our offline Kernel v3.1 derivation to what the DEPLOYED
 * contracts compute. Run once (and again only when the encoding
 * deliberately changes):
 *
 *   npx tsx tools/generate-kernel-vector.ts [rpcUrl]
 *
 * It refuses to write the fixture unless the live chain agrees with the
 * offline derivation: `KernelFactory.getAddress` must equal
 * `kernelAddress`, and `EntryPoint.getUserOpHash` must equal
 * `userOpHashV07`. The committed fixture is therefore evidence, not
 * self-agreement.
 */
import { writeFileSync } from "node:fs";
import {
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  numberToHex,
} from "viem";
import {
  KERNEL_DEFAULTS,
  kernelAddress,
  kernelInitCode,
  kernelInitializeCalldata,
  userOpHashV07,
  type PackedUserOperationV07,
} from "../src/kernel.js";

const RPC_URL = process.argv[2] ?? "https://rpc.gnosischain.com";
const CHAIN_ID = 100;
// A well-known throwaway test key's address (Foundry/Anvil account #0) —
// recognizable as fixture data, never a real member.
const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;

async function ethCall(to: `0x${string}`, data: `0x${string}`): Promise<`0x${string}`> {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
  });
  const body = (await res.json()) as { result?: `0x${string}`; error?: { message: string } };
  if (!body.result) throw new Error(`eth_call to ${to} failed: ${body.error?.message ?? "no result"}`);
  return body.result;
}

const config = KERNEL_DEFAULTS;
const initData = kernelInitializeCalldata(OWNER, config);
const initCode = kernelInitCode(OWNER, config);
const offlineAddress = kernelAddress(OWNER, config);

const getAddressCall = encodeFunctionData({
  abi: [
    {
      type: "function",
      name: "getAddress",
      stateMutability: "view",
      inputs: [
        { type: "bytes", name: "data" },
        { type: "bytes32", name: "salt" },
      ],
      outputs: [{ type: "address" }],
    },
  ] as const,
  functionName: "getAddress",
  args: [initData, config.salt],
});

const packHiLo = (hi: bigint, lo: bigint): `0x${string}` =>
  concatHex([numberToHex(hi, { size: 16 }), numberToHex(lo, { size: 16 })]);

const main = async () => {
  const liveAddressWord = await ethCall(config.factory, getAddressCall);
  const liveAddress = getAddress(decodeAbiParameters([{ type: "address" }], liveAddressWord)[0]);
  if (liveAddress !== offlineAddress) {
    throw new Error(
      `derivation mismatch: live factory says ${liveAddress}, offline derivation says ${offlineAddress}`,
    );
  }

  const op: PackedUserOperationV07 = {
    sender: liveAddress,
    nonce: 0n,
    initCode,
    callData: "0xdeadbeef",
    accountGasLimits: packHiLo(300_000n, 150_000n),
    preVerificationGas: 60_000n,
    gasFees: packHiLo(1_000_000_000n, 2_000_000_000n),
    // Nonzero on purpose: the vector must prove paymasterAndData is covered.
    paymasterAndData: concatHex(["0x2222222222222222222222222222222222222222", `0x${"11".repeat(32)}`]),
  };

  const getUserOpHashCall = encodeFunctionData({
    abi: [
      {
        type: "function",
        name: "getUserOpHash",
        stateMutability: "view",
        inputs: [
          {
            type: "tuple",
            name: "userOp",
            components: [
              { type: "address", name: "sender" },
              { type: "uint256", name: "nonce" },
              { type: "bytes", name: "initCode" },
              { type: "bytes", name: "callData" },
              { type: "bytes32", name: "accountGasLimits" },
              { type: "uint256", name: "preVerificationGas" },
              { type: "bytes32", name: "gasFees" },
              { type: "bytes", name: "paymasterAndData" },
              { type: "bytes", name: "signature" },
            ],
          },
        ],
        outputs: [{ type: "bytes32" }],
      },
    ] as const,
    functionName: "getUserOpHash",
    args: [[op.sender, op.nonce, op.initCode, op.callData, op.accountGasLimits, op.preVerificationGas, op.gasFees, op.paymasterAndData, "0x"]],
  });

  const liveHashWord = await ethCall(config.entryPoint, getUserOpHashCall);
  const liveHash = decodeAbiParameters([{ type: "bytes32" }], liveHashWord)[0];
  const offlineHash = userOpHashV07(op, config.entryPoint, CHAIN_ID);
  if (liveHash !== offlineHash) {
    throw new Error(`userOpHash mismatch: live EntryPoint says ${liveHash}, offline says ${offlineHash}`);
  }

  const vector = {
    description:
      "Kernel v3.1 account derivation golden vector. address = live Gnosis KernelFactory.getAddress; userOpHash = live EntryPoint v0.7 getUserOpHash. Regenerate with tools/generate-kernel-vector.ts and justify any address movement.",
    rpcUrl: RPC_URL,
    chainId: CHAIN_ID,
    owner: OWNER,
    config,
    initData,
    initCode,
    address: liveAddress,
    packedUserOp: {
      sender: op.sender,
      nonce: op.nonce.toString(),
      initCode: op.initCode,
      callData: op.callData,
      accountGasLimits: op.accountGasLimits,
      preVerificationGas: op.preVerificationGas.toString(),
      gasFees: op.gasFees,
      paymasterAndData: op.paymasterAndData,
    },
    userOpHash: liveHash,
  };

  const out = new URL("../test/fixtures/kernel-account-vector.json", import.meta.url);
  writeFileSync(out, `${JSON.stringify(vector, null, 2)}\n`);
  console.log(`address ${liveAddress} (live == offline)`);
  console.log(`userOpHash ${liveHash} (live == offline)`);
  console.log(`wrote ${out.pathname}`);
};

await main();
