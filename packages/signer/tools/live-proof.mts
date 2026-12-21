/**
 * THE LIVE PROOF: a member's first gasless userOperation on Gnosis mainnet,
 * against the REAL EntryPoint v0.7 and the REAL NetizenVerifyingPaymaster
 * deployed minutes ago — no test EntryPoint, no prank, no bundler shim
 * (the burner EOA self-bundles via handleOps; the SDK's bundler rail is the
 * site stage). Flow = exactly the production path:
 *
 *   real signer HTTP server (vault + policy + sponsorship)
 *     → POST /v1/accounts       (Kernel account derived)
 *     → POST /v1/sponsor        (voucher + paymasterAndData, budget reserved)
 *     → POST /v1/sign/userop    (EP hash recomputed server-side, EIP-191)
 *     → EntryPoint.handleOps    (live chain; paymaster pays)
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, parseGwei, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { gnosis } from "viem/chains";
import { createSignerServer } from "../src/api.js";
import { StaticTokenVerifier } from "../src/auth.js";
import { MemoryAuditSink } from "../src/audit.js";
import { BudgetLedger, MemoryBudgetStore } from "../src/budget.js";
import { PolicyEngine } from "../src/policy.js";
import { FileKeyStore, Vault } from "../src/vault.js";
import { VoucherSigner } from "../src/vouchers.js";
import { encodeExecute, packHiLo } from "../../accounts/src/userop.js";

// Secrets are passed by FILE PATH, never inlined: DEMO_ENV_PATH holds the
// node-side secrets (SIGNER_MASTER_KEY, SIGNER_SPONSOR_KEY, DEMO_TOKEN_MAX),
// DEPLOYER_ENV_PATH a funded submitter key under DEPLOYER_PRIVATE_KEY.
// Nothing sensitive is ever printed.
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name} — see this file's header`);
  return value;
};

const RPC = process.env.GNOSIS_RPC_URL ?? "https://rpc.gnosischain.com";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;
const PAYMASTER = (process.env.PAYMASTER ??
  "0x11ed03Db610c88b010FfE38B13142D3657f2E84f") as `0x${string}`;
const DEMO_ENV = readFileSync(need("DEMO_ENV_PATH"), "utf8");
const envOf = (name: string) => DEMO_ENV.match(new RegExp(`^${name}=(.+)$`, "m"))![1];
const GOV_ENV = readFileSync(need("DEPLOYER_ENV_PATH"), "utf8");
const rawDeployer = GOV_ENV.match(/^DEPLOYER_PRIVATE_KEY=["']?([0-9a-fA-Fx]+)["']?\s*$/m)![1];
const deployer = privateKeyToAccount((rawDeployer.startsWith("0x") ? rawDeployer : `0x${rawDeployer}`) as `0x${string}`);

// ---- the real signer, production wiring, in-process ----
const vault = new Vault({
  store: new FileKeyStore(process.env.SIGNER_STATE_PATH ?? "./live-proof-state.json"),
  masterKey: envOf("SIGNER_MASTER_KEY"),
});
const server = createSignerServer({
  vault,
  policy: new PolicyEngine({}),
  audit: new MemoryAuditSink(),
  verifier: new StaticTokenVerifier({ [envOf("DEMO_TOKEN_MAX")]: { subject: "usr_live_proof", cls: "citizen" } }),
  sponsorship: {
    ledger: new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 200_000_000_000_000_000n }], // 0.2 xDAI/day
      store: new MemoryBudgetStore(),
    }),
    signer: new VoucherSigner({ privateKey: envOf("SIGNER_SPONSOR_KEY") as `0x${string}` }),
    maxVoucherWei: 30_000_000_000_000_000n,
    paymasters: new Map([[100, PAYMASTER]]),
    paymasterVerificationGasLimit: 300_000n,
    paymasterPostOpGasLimit: 60_000n,
  },
});
await new Promise<void>((r) => server.listen(18789, "127.0.0.1", () => r()));
const api = (path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:18789${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${envOf("DEMO_TOKEN_MAX")}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => {
    const json = await res.json();
    if (!res.ok) throw new Error(`${path} -> ${res.status}: ${JSON.stringify(json)}`);
    return json as any;
  });

// ---- 1. the member's account ----
const account = await api("/v1/accounts");
console.log(`member EOA:            ${account.address}`);
console.log(`member smart account:  ${account.smartAccountAddress}`);

const publicClient = createPublicClient({ chain: gnosis, transport: http(RPC) });
const codeBefore = await publicClient.getCode({ address: account.smartAccountAddress }).catch(() => undefined);
console.log(`deployed before: ${!!codeBefore && codeBefore !== "0x"}`);

// ---- 2. build the op (SDK encoders; value 0 — gas is the whole point) ----
const callData = encodeExecute([{ to: deployer.address, value: 0n, data: "0x" }]);
const nonce = 0n; // fresh account, root lane
const op = {
  sender: account.smartAccountAddress as `0x${string}`,
  nonce,
  initCode: (!!codeBefore && codeBefore !== "0x" ? "0x" : account.initCode) as `0x${string}`,
  callData,
  accountGasLimits: packHiLo(2_000_000n, 300_000n),
  preVerificationGas: 60_000n,
  gasFees: packHiLo(parseGwei("1"), parseGwei("2")),
};

// ---- 3. sponsorship (voucher + paymasterAndData) ----
const sponsored = await api("/v1/sponsor", {
  chainId: 100,
  userOperation: {
    sender: op.sender,
    nonce: op.nonce.toString(),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: op.preVerificationGas.toString(),
    gasFees: op.gasFees,
    paymasterVerificationGasLimit: "300000",
    paymasterPostOpGasLimit: "60000",
  },
});
console.log(`sponsored: voucher maxCostWei=${formatEther(BigInt(sponsored.voucher.maxCostWei))} xDAI`);

// ---- 4. the signer signs the finished op ----
const packed = { ...op, paymasterAndData: sponsored.paymasterAndData as `0x${string}` };
const signed = await api("/v1/sign/userop", {
  chainId: 100,
  userOperation: {
    sender: packed.sender,
    nonce: packed.nonce.toString(),
    initCode: packed.initCode,
    callData: packed.callData,
    accountGasLimits: packed.accountGasLimits,
    preVerificationGas: packed.preVerificationGas.toString(),
    gasFees: packed.gasFees,
    paymasterAndData: packed.paymasterAndData,
  },
});
console.log(`signed: userOpHash=${signed.userOpHash}`);

// ---- 5. handleOps on the LIVE EntryPoint (burner self-bundles) ----
const ENTRYPOINT_ABI = [
  {
    type: "function",
    name: "handleOps",
    stateMutability: "nonpayable",
    inputs: [
      {
        type: "tuple[]",
        name: "ops",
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
      { type: "address", name: "beneficiary" },
    ],
    outputs: [],
  },
  {
    type: "event",
    name: "UserOperationEvent",
    inputs: [
      { type: "bytes32", name: "userOpHash", indexed: true },
      { type: "address", name: "sender", indexed: true },
      { type: "address", name: "paymaster", indexed: true },
      { type: "uint256", name: "nonce" },
      { type: "bool", name: "success" },
      { type: "uint256", name: "actualGasCost" },
      { type: "uint256", name: "actualGasUsed" },
    ],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

const depositBefore = await publicClient.readContract({
  address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "balanceOf", args: [PAYMASTER],
});
const wallet = createWalletClient({ account: deployer, chain: gnosis, transport: http(RPC) });
const txHash = await wallet.writeContract({
  address: ENTRYPOINT,
  abi: ENTRYPOINT_ABI,
  functionName: "handleOps",
  args: [
    [{ ...packed, signature: signed.signature as `0x${string}` }],
    deployer.address,
  ],
});
const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
console.log(`handleOps tx: ${txHash} (${receipt.status}, block ${receipt.blockNumber})`);

for (const log of receipt.logs) {
  try {
    const ev = decodeEventLog({ abi: ENTRYPOINT_ABI, data: log.data, topics: log.topics });
    if (ev.eventName === "UserOperationEvent") {
      console.log(`UserOperationEvent: success=${ev.args.success} actualGasCost=${formatEther(ev.args.actualGasCost)} xDAI paymaster=${ev.args.paymaster}`);
    }
  } catch { /* other contracts' logs */ }
}
const codeAfter = await publicClient.getCode({ address: account.smartAccountAddress });
const depositAfter = await publicClient.readContract({
  address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "balanceOf", args: [PAYMASTER],
});
console.log(`account deployed now: ${!!codeAfter && codeAfter !== "0x"} (code ${((codeAfter?.length ?? 2) - 2) / 2} bytes)`);
console.log(`paymaster deposit: ${formatEther(depositBefore)} -> ${formatEther(depositAfter)} xDAI (paid ${formatEther(depositBefore - depositAfter)})`);
server.close();
