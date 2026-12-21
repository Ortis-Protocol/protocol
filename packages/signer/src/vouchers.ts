/**
 * Sponsorship vouchers v2: an EIP-712 signed promise from a sponsor (a
 * Netizen node, an org, a grant) that reads "I will cover up to
 * `maxCostWei` of gas for the userOperation hashing to `userOpHash`,
 * tagged `subjectHash`, between `validAfter` and `validUntil`." No PII
 * travels with the voucher — the subject line is hashed (see
 * `hashSubject`) before it ever leaves the caller.
 *
 * v1 → v2, why: v1 bound only an `account`, so a single voucher could pay
 * for ANY operation that account later submitted inside the validity
 * window — the node was signing a blank check, not the specific
 * ERC-4337 UserOperation it was underwriting. v2 binds the userOp
 * itself. It cannot bind EntryPoint's own `userOpHash`: that hash covers
 * the full `paymasterAndData`, which contains this very signature, so
 * signing it would be circular. Instead — following eth-infinitism's own
 * `VerifyingPaymaster` pattern — `hashStableFields` hashes everything
 * about the userOp that is stable once the voucher is attached: every
 * field EXCEPT the account's own `signature` and the signature tail of
 * `paymasterAndData` (which does not exist yet when this hash is taken).
 * `hashStableFields` here MUST byte-for-byte match
 * `NetizenVerifyingPaymaster.hashStableFields` in
 * `contracts/src/NetizenVerifyingPaymaster.sol` — the two are pinned
 * together by the golden vector at
 * `contracts/test/fixtures/voucher-vector.json` (see
 * `test/vectors.test.ts`). There is no v1-to-v2 migration and no
 * dual-accept window: no v1 voucher was ever redeemable on-chain (the
 * paymaster contract didn't exist yet), so v1's shape is deleted rather
 * than kept alongside v2.
 *
 * Signing and verifying here must match exactly what the paymaster
 * contract recovers: same domain (name, version "2", chainId, AND now
 * `verifyingContract` — the paymaster's own address, so a voucher signed
 * for one paymaster deployment can never verify against another), same
 * struct, same field order — `SPONSORSHIP_VOUCHER_TYPES`/
 * `SPONSORSHIP_PRIMARY_TYPE` are exported so a pinning test
 * (test/vouchers.test.ts) and `contracts/src/NetizenVerifyingPaymaster.sol`
 * can both be checked against this exact shape instead of trusting a
 * description.
 *
 * PAYMASTER CONTRACT REQUIREMENTS (see `contracts/src/NetizenVerifyingPaymaster.sol`
 * and `contracts/README.md` for the full account):
 *
 * (a) The paymaster MUST mark each voucher's `nonce` as used on-chain,
 *     during validation (not `postOp` — EntryPoint validates every
 *     userOp in a bundle before executing any of them, so a
 *     postOp-only consume would let one voucher pay for two userOps
 *     landing in the same bundle) and reject reuse.
 * (b) That nonce mapping must be keyed by `sender` —
 *     `mapping(address => mapping(bytes32 => bool))`, not a flat
 *     `mapping(bytes32 => bool)`.
 * (c) DEPLOYMENT PRECONDITION: the paymaster contract MUST be staked
 *     with the EntryPoint before use. Writing `usedVoucherNonces` during
 *     validation (not `postOp`) is only legal under ERC-7562 because the
 *     paymaster is a STAKED entity — an unstaked paymaster referencing
 *     that nested mapping gets every userOp dropped by ERC-7562 bundlers.
 * (d) `validUntil == 0` is rejected (the contract reverts on it): the
 *     EntryPoint treats 0 as "valid forever," not "invalid," so a signer
 *     that ever emits 0 there would be silently granting infinite
 *     validity. `VoucherSigner.sign` and `encodePaymasterAndData` both
 *     guard against this here in TypeScript too, so a bug on this side
 *     surfaces as an immediate, readable error rather than an opaque
 *     on-chain revert (or worse, if it ever shipped, a bundler-visible
 *     window with no expiry).
 */
import {
  concatHex,
  encodeAbiParameters,
  keccak256,
  numberToHex,
  slice,
  stringToBytes,
  verifyTypedData,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const SPONSORSHIP_DOMAIN_NAME = "NetizenSponsorship";
export const SPONSORSHIP_DOMAIN_VERSION = "2";

/** EIP-712 struct name + field order/types. Pinned by
 * test/vouchers.test.ts AND by `SPONSORSHIP_VOUCHER_TYPEHASH` in
 * `contracts/src/NetizenVerifyingPaymaster.sol` — do not reorder,
 * rename, or retype a field without a coordinated domain-version bump
 * and a matching Solidity change. */
export const SPONSORSHIP_PRIMARY_TYPE = "SponsorshipVoucher" as const;
export const SPONSORSHIP_VOUCHER_TYPES = {
  SponsorshipVoucher: [
    { name: "userOpHash", type: "bytes32" },
    { name: "subjectHash", type: "bytes32" },
    { name: "maxCostWei", type: "uint256" },
    { name: "validAfter", type: "uint48" },
    { name: "validUntil", type: "uint48" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The subset of an ERC-4337 EntryPoint v0.7 `PackedUserOperation` that
 * `hashStableFields` covers. Deliberately excludes `signature` (the
 * account's own signature, not yet known/relevant to sponsorship) and
 * `paymasterAndData` in full (it is what we are ABOUT to build — hashing
 * it here would be circular); `paymasterVerificationGasLimit` and
 * `paymasterPostOpGasLimit` are carried pre-unpacked as plain `bigint`s
 * rather than as the packed bytes32 tail of `paymasterAndData`, since
 * that tail doesn't exist yet at voucher-signing time either. */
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

export interface SponsorshipVoucher {
  /** `hashStableFields(op)` output — NOT EntryPoint's own `userOpHash`.
   * See the module header for why. */
  userOpHash: `0x${string}`;
  subjectHash: `0x${string}`; // keccak256(subject) — no PII onchain
  maxCostWei: bigint;
  validAfter: number; // unix seconds
  validUntil: number; // unix seconds; must be nonzero, see module header (d)
  nonce: `0x${string}`; // random 32 bytes — the paymaster's replay guard
}

const STABLE_FIELDS_ABI = [
  { type: "address" }, // sender
  { type: "uint256" }, // nonce
  { type: "bytes32" }, // keccak256(initCode)
  { type: "bytes32" }, // keccak256(callData)
  { type: "bytes32" }, // accountGasLimits (packed verificationGasLimit/callGasLimit)
  { type: "uint256" }, // preVerificationGas
  { type: "bytes32" }, // gasFees (packed maxPriorityFeePerGas/maxFeePerGas)
  { type: "uint256" }, // paymasterVerificationGasLimit
  { type: "uint256" }, // paymasterPostOpGasLimit
] as const;

/** Reproduces `NetizenVerifyingPaymaster.hashStableFields` byte-for-byte —
 * pinned against `contracts/test/fixtures/voucher-vector.json` in
 * test/vectors.test.ts. This IS the userOp-binding: any change to a
 * covered field changes this hash, which changes the EIP-712 digest,
 * which invalidates every signature over the old value. */
export function hashStableFields(op: UserOperationV07): `0x${string}` {
  return keccak256(
    encodeAbiParameters(STABLE_FIELDS_ABI, [
      op.sender,
      op.nonce,
      keccak256(op.initCode),
      keccak256(op.callData),
      op.accountGasLimits,
      op.preVerificationGas,
      op.gasFees,
      op.paymasterVerificationGasLimit,
      op.paymasterPostOpGasLimit,
    ]),
  );
}

/** The high 128 bits of a packed bytes32 (e.g. `bytes16(packed)` in
 * Solidity) — for `accountGasLimits` this is `verificationGasLimit`, for
 * `gasFees` this is `maxPriorityFeePerGas`. Verified against
 * `UserOperationLib.unpackHigh128` in
 * `contracts/lib/account-abstraction/contracts/core/UserOperationLib.sol`. */
function unpackHigh128(packed: `0x${string}`): bigint {
  return BigInt(slice(packed, 0, 16));
}

/** The low 128 bits of a packed bytes32 (e.g. `uint128(uint256(packed))`
 * in Solidity) — for `accountGasLimits` this is `callGasLimit`, for
 * `gasFees` this is `maxFeePerGas`. Verified against
 * `UserOperationLib.unpackLow128`. */
function unpackLow128(packed: `0x${string}`): bigint {
  return BigInt(slice(packed, 16, 32));
}

/** EntryPoint v0.7's max-cost formula: the total gas this userOp could
 * possibly burn (across the account's own execution AND the paymaster's
 * validation/postOp), times the most the sender has agreed to pay per
 * unit of gas. This is the number a sponsor's budget must reserve — NOT
 * a flat per-voucher ceiling — before it signs. */
export function requiredPrefund(op: UserOperationV07): bigint {
  const verificationGasLimit = unpackHigh128(op.accountGasLimits);
  const callGasLimit = unpackLow128(op.accountGasLimits);
  const maxFeePerGas = unpackLow128(op.gasFees);

  const totalGas =
    verificationGasLimit +
    callGasLimit +
    op.paymasterVerificationGasLimit +
    op.paymasterPostOpGasLimit +
    op.preVerificationGas;

  return totalGas * maxFeePerGas;
}

/** `validUntil == 0` means "the voucher never expires" from EntryPoint's
 * point of view (it rewrites 0 to max validity), and the paymaster
 * contract reverts on it deliberately rather than silently granting
 * infinite validity to what is almost certainly a signer-side bug. Fail
 * the same way here, before the voucher ever leaves the process. */
function assertValidUntilNonzero(validUntil: number): void {
  if (validUntil === 0) {
    throw new Error(
      "SponsorshipVoucher.validUntil must be nonzero — 0 means \"never expires\" to EntryPoint, and " +
        "NetizenVerifyingPaymaster reverts on it. This is a signer bug: fix the caller, do not sign this voucher.",
    );
  }
}

/** Shared by `sign` and `verifySponsorshipVoucher` so the two can never
 * drift apart — a signature only round-trips if both sides built the
 * identical domain/types/message. `ctx.paymaster` is the deployed
 * `NetizenVerifyingPaymaster` address on `ctx.chainId`: putting it in
 * `verifyingContract` means a voucher signed for one paymaster
 * deployment (or one chain) can never verify against another. */
function typedData(v: SponsorshipVoucher, ctx: { chainId: number; paymaster: `0x${string}` }) {
  return {
    domain: {
      name: SPONSORSHIP_DOMAIN_NAME,
      version: SPONSORSHIP_DOMAIN_VERSION,
      chainId: ctx.chainId,
      verifyingContract: ctx.paymaster,
    },
    types: SPONSORSHIP_VOUCHER_TYPES,
    primaryType: SPONSORSHIP_PRIMARY_TYPE,
    message: {
      userOpHash: v.userOpHash,
      subjectHash: v.subjectHash,
      maxCostWei: v.maxCostWei,
      // `uint48` in `SPONSORSHIP_VOUCHER_TYPES` resolves to TS `number` (not
      // `bigint`) — it fits safely in a JS number, and viem's typed-data
      // message type requires exactly that for a `uint48` field.
      validAfter: v.validAfter,
      validUntil: v.validUntil,
      nonce: v.nonce,
    },
  } as const;
}

/** Holds one signing key and signs sponsorship vouchers with it. Deliberately
 * standalone rather than a `Vault` method — a sponsor key is a single
 * node-operated signer making a bounded-cost promise, not one of many
 * subject keys behind envelope encryption. */
export class VoucherSigner {
  readonly address: `0x${string}`;
  private readonly account: ReturnType<typeof privateKeyToAccount>;

  constructor(opts: { privateKey: `0x${string}` }) {
    this.account = privateKeyToAccount(opts.privateKey);
    this.address = this.account.address;
  }

  /** EIP-712 signature over `v`, per `typedData()` above, scoped to the
   * paymaster deployment named in `ctx`. */
  async sign(v: SponsorshipVoucher, ctx: { chainId: number; paymaster: `0x${string}` }): Promise<`0x${string}`> {
    assertValidUntilNonzero(v.validUntil);
    return this.account.signTypedData(typedData(v, ctx));
  }
}

/** Recovers the signer from `signature` over `v` (scoped to `ctx`) and
 * checks it against `expectedSigner` — the same check
 * `NetizenVerifyingPaymaster._validatePaymasterUserOp` does on-chain,
 * reproduced here so callers (and tests) don't hand-assemble the typed
 * data themselves. Any change to `v` after signing — any field,
 * including a different `ctx.paymaster` — changes the hash EIP-712
 * covers, so this returns false rather than throwing. */
export async function verifySponsorshipVoucher(
  v: SponsorshipVoucher,
  signature: `0x${string}`,
  expectedSigner: `0x${string}`,
  ctx: { chainId: number; paymaster: `0x${string}` },
): Promise<boolean> {
  return verifyTypedData({
    address: expectedSigner,
    signature,
    ...typedData(v, ctx),
  });
}

/** Builds the full, ready-to-submit `paymasterAndData` bytes: the fixed
 * 52-byte EntryPoint v0.7 header (`paymaster` ++ `paymasterVerificationGasLimit`
 * ++ `paymasterPostOpGasLimit`, 20+16+16 bytes) followed by the 320-byte
 * `paymasterData` tail that
 * `NetizenVerifyingPaymaster._decodeVoucher` reads by fixed-offset
 * `calldataload` (never `abi.decode` — see that function's doc comment
 * for why). Byte-for-byte pinned against
 * `contracts/test/fixtures/voucher-vector.json` in test/vectors.test.ts. */
export function encodePaymasterAndData(args: {
  paymaster: `0x${string}`;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  voucher: SponsorshipVoucher;
  signature: `0x${string}`;
}): `0x${string}` {
  assertValidUntilNonzero(args.voucher.validUntil);

  const paymasterData = encodeAbiParameters(
    [
      { type: "uint48" }, // validAfter
      { type: "uint48" }, // validUntil
      { type: "bytes32" }, // voucherNonce
      { type: "bytes32" }, // subjectHash
      { type: "uint256" }, // maxCostWei
      { type: "bytes" }, // signature (65 bytes)
    ],
    [
      // `uint48` resolves to TS `number` for `encodeAbiParameters`, same
      // reasoning as `typedData()`'s message above.
      args.voucher.validAfter,
      args.voucher.validUntil,
      args.voucher.nonce,
      args.voucher.subjectHash,
      args.voucher.maxCostWei,
      args.signature,
    ],
  );

  const paymasterAndData = concatHex([
    args.paymaster,
    numberToHex(args.paymasterVerificationGasLimit, { size: 16 }),
    numberToHex(args.paymasterPostOpGasLimit, { size: 16 }),
    paymasterData,
  ]);

  // Normalize casing (a checksummed `paymaster` address would otherwise
  // produce mixed-case bytes here) so this is byte-for-byte comparable
  // against the golden vector, which is all-lowercase.
  return paymasterAndData.toLowerCase() as `0x${string}`;
}

/** keccak256 of the subject string's UTF-8 bytes — the only trace of
 * `subject` a voucher (or the paymaster contract) ever sees. Unchanged
 * from v1. */
export function hashSubject(subject: string): `0x${string}` {
  return keccak256(stringToBytes(subject));
}
