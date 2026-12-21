/**
 * ZeroDev Kernel v3.1 account derivation — the offline half of the
 * smart-account layer. Everything here is a pure function: given the vault
 * EOA (the account's root ECDSA owner) and a per-node config, derive the
 * counterfactual account address, the factory initCode that deploys it,
 * and the EntryPoint v0.7 userOpHash the vault signs.
 *
 * Why offline: the signer is a signing/policy oracle with zero outbound
 * network. The derivation must therefore reproduce, byte for byte, what
 * the DEPLOYED contracts compute:
 *
 * - `KernelFactory.createAccount(bytes data, bytes32 salt)` deploys a
 *   Solady minimal ERC-1967 proxy of the Kernel implementation at
 *   CREATE2 salt `keccak256(data ‖ salt)`, then calls the account with
 *   `data` — so `data` IS the `initialize` calldata, and the initialize
 *   arguments are part of the address. That is deliberate (bake-off
 *   decision C3): whatever is configured at genesis — root validator,
 *   future recovery config — is pinned into the address and reproducible
 *   on chains the account has never touched.
 * - The root validator is Kernel's ECDSAValidator with the vault EOA as
 *   owner. ValidationId = `0x01 ‖ validator` (bytes21, VALIDATOR type);
 *   validatorData = the raw 20-byte owner (ECDSAValidator.onInstall reads
 *   `_data[0:20]`); hook = address(0), which Kernel normalizes to the
 *   no-hook sentinel address(1) at install.
 * - The proxy initcode below is Solady LibClone `initCodeERC1967` at the
 *   exact commit Kernel v3.1 pins (`9deb9ed3`), 95 bytes. The golden
 *   vector test (`test/kernel.test.ts` + fixture) checks the resulting
 *   address against the LIVE Gnosis factory's `getAddress`, so a Solady
 *   version drift cannot slip through silently.
 *
 * All addresses default to the bake-off pins, verified bytecode-identical
 * on Gnosis (100) and Base (8453) on 2026-07-31 — one config, one address,
 * every chain. They stay overridable per node via `SIGNER_ACCOUNT_*` env
 * (see cli-env.ts) because a sovereign node must be able to point at its
 * own deployments.
 */
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  slice,
  zeroAddress,
} from "viem";

export interface KernelAccountConfig {
  /** KernelFactory (v3.1) — `createAccount(bytes,bytes32)`. */
  factory: `0x${string}`;
  /** Kernel v3.1 implementation the factory proxies to. */
  implementation: `0x${string}`;
  /** ECDSAValidator — the root validator holding the vault EOA as owner. */
  validator: `0x${string}`;
  /** EntryPoint v0.7. */
  entryPoint: `0x${string}`;
  /** Second factory salt input; initData already uniquifies per owner. */
  salt: `0x${string}`;
}

/** Bake-off pins (2026-07-31), identical on Gnosis + Base. */
export const KERNEL_DEFAULTS: KernelAccountConfig = {
  factory: "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419",
  implementation: "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D",
  validator: "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57",
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  salt: `0x${"00".repeat(32)}`,
};

/** EntryPoint v0.7's PackedUserOperation minus `signature` — the shape the
 * account signs over. Distinct from vouchers.ts's `UserOperationV07`, which
 * is the PRE-sponsorship shape (no `paymasterAndData` yet): the voucher
 * hash deliberately cannot cover `paymasterAndData`, the account signature
 * deliberately must. */
export interface PackedUserOperationV07 {
  sender: `0x${string}`;
  nonce: bigint;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  accountGasLimits: `0x${string}`;
  preVerificationGas: bigint;
  gasFees: `0x${string}`;
  paymasterAndData: `0x${string}`;
}

const KERNEL_INITIALIZE_ABI = [
  {
    type: "function",
    name: "initialize",
    stateMutability: "nonpayable",
    inputs: [
      { type: "bytes21", name: "_rootValidator" },
      { type: "address", name: "hook" },
      { type: "bytes", name: "validatorData" },
      { type: "bytes", name: "hookData" },
      { type: "bytes[]", name: "initConfig" },
    ],
    outputs: [],
  },
] as const;

const CREATE_ACCOUNT_ABI = [
  {
    type: "function",
    name: "createAccount",
    stateMutability: "payable",
    inputs: [
      { type: "bytes", name: "data" },
      { type: "bytes32", name: "salt" },
    ],
    outputs: [{ type: "address" }],
  },
] as const;

/** Solady LibClone ERC-1967 minimal-proxy initcode pieces (commit
 * 9deb9ed3, the one Kernel v3.1 pins). Layout:
 * `603d3d8160223d3973 ‖ implementation ‖ 600951…6000f3` — 95 bytes. */
const ERC1967_PREFIX = "0x603d3d8160223d3973" as const;
const ERC1967_SUFFIX =
  "0x60095155f3363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3" as const;

function erc1967Initcode(implementation: `0x${string}`): `0x${string}` {
  return concatHex([ERC1967_PREFIX, implementation, ERC1967_SUFFIX]);
}

/** `initialize(...)` calldata for a fresh account owned (via
 * ECDSAValidator) by `owner`. This byte string is part of the account's
 * address — never change its construction for existing configs. */
export function kernelInitializeCalldata(
  owner: `0x${string}`,
  config: KernelAccountConfig = KERNEL_DEFAULTS,
): `0x${string}` {
  const rootValidator = `0x01${config.validator.slice(2)}` as `0x${string}`;
  return encodeFunctionData({
    abi: KERNEL_INITIALIZE_ABI,
    functionName: "initialize",
    args: [rootValidator, zeroAddress, owner, "0x", []],
  });
}

/** The counterfactual account address — `KernelFactory.getAddress`
 * reproduced offline: CREATE2 over the ERC-1967 proxy initcode with salt
 * `keccak256(initializeCalldata ‖ config.salt)`. */
export function kernelAddress(
  owner: `0x${string}`,
  config: KernelAccountConfig = KERNEL_DEFAULTS,
): `0x${string}` {
  const initData = kernelInitializeCalldata(owner, config);
  const actualSalt = keccak256(concatHex([initData, config.salt]));
  const initcodeHash = keccak256(erc1967Initcode(config.implementation));
  const digest = keccak256(concatHex(["0xff", config.factory, actualSalt, initcodeHash]));
  return getAddress(slice(digest, 12, 32));
}

/** ERC-4337 `initCode` for the account's first userOperation:
 * `factory ‖ createAccount(initializeCalldata, salt)`. */
export function kernelInitCode(
  owner: `0x${string}`,
  config: KernelAccountConfig = KERNEL_DEFAULTS,
): `0x${string}` {
  const initData = kernelInitializeCalldata(owner, config);
  return concatHex([
    config.factory,
    encodeFunctionData({
      abi: CREATE_ACCOUNT_ABI,
      functionName: "createAccount",
      args: [initData, config.salt],
    }),
  ]);
}

/** EntryPoint v0.7's `getUserOpHash` reproduced offline. Unlike the
 * voucher's `hashStableFields`, this DOES cover `paymasterAndData` — the
 * account signs the finished op, sponsorship included — and binds the
 * EntryPoint address and chain id. The signer must always recompute this
 * hash itself from the full userOperation; it never signs a digest a
 * client supplied (a raw-digest route would be a blind signing oracle). */
export function userOpHashV07(
  op: PackedUserOperationV07,
  entryPoint: `0x${string}`,
  chainId: number | bigint,
): `0x${string}` {
  const inner = keccak256(
    encodeAbiParameters(
      [
        { type: "address" }, // sender
        { type: "uint256" }, // nonce
        { type: "bytes32" }, // keccak256(initCode)
        { type: "bytes32" }, // keccak256(callData)
        { type: "bytes32" }, // accountGasLimits
        { type: "uint256" }, // preVerificationGas
        { type: "bytes32" }, // gasFees
        { type: "bytes32" }, // keccak256(paymasterAndData)
      ],
      [
        op.sender,
        op.nonce,
        keccak256(op.initCode),
        keccak256(op.callData),
        op.accountGasLimits,
        op.preVerificationGas,
        op.gasFees,
        keccak256(op.paymasterAndData),
      ],
    ),
  );
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }],
      [inner, entryPoint, BigInt(chainId)],
    ),
  );
}
