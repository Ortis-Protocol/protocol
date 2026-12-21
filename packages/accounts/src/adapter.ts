import type { UserOperationV07 } from "@ortis-protocol/signer";
import type { UserOperationReceipt } from "./bundler.js";
import type { Call, PackedUserOperation } from "./userop.js";

/** The node's Kernel derivation constants, reported by the signer. Public
 * chain facts (factory, implementation, validator, EntryPoint, salt) — a
 * client needs them to know which EntryPoint to submit to, and they pin
 * which bytes derived the member's address. */
export interface AccountConfig {
  factory: `0x${string}`;
  implementation: `0x${string}`;
  validator: `0x${string}`;
  entryPoint: `0x${string}`;
  salt: `0x${string}`;
}

/** Per-chain rails for the gasless pipeline: the chain RPC for reads, the
 * bundler URL for submission, and (when the node sponsors gas there) the
 * paymaster whose 372-byte stub goes into estimation. Sourced from the
 * node's manifest (`authBridge.rpc`, the rendered Alto vhost,
 * `authBridge.paymaster`). */
export interface ChainRailConfig {
  rpcUrl: string;
  bundlerUrl: string;
  paymaster?: `0x${string}`;
  /** Optional Myotis (verifying light client) RPC for this chain's reads —
   * proof-served state instead of a trusted provider (Phase B spec §9). */
  verifiedRpcUrl?: string;
  /** `fail-closed` refuses to fall back to `rpcUrl` on a verified-read
   * failure (sovereignty guarantee); `fallback` (default) degrades and
   * reports. Only meaningful with `verifiedRpcUrl`. */
  verifiedReads?: "fail-closed" | "fallback";
}

/**
 * `sponsorUserOperation()`'s result — everything a caller needs to attach a
 * sponsored userOp to a bundler submission. `paymasterVerificationGasLimit`
 * and `paymasterPostOpGasLimit` are not a courtesy echo: they are covered by
 * the EIP-712 signature packed inside `paymasterAndData`
 * (`@ortis-protocol/signer`'s `hashStableFields`), so the caller MUST rebuild
 * its userOp using exactly these two values — whether or not it sent its own
 * — before submitting. A different value than what was quoted here silently
 * invalidates the signature the node just handed back.
 */
export interface SponsorshipResult {
  paymasterAndData: `0x${string}`;
  paymaster: `0x${string}`;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  validAfter: number;
  validUntil: number;
}

/**
 * The app-facing account surface every provider adapter implements. Whatever
 * is signing underneath — the node's own signer today, a thirdweb smart
 * account in the app-migration tranche later — a caller only ever sees this
 * shape: an address, a way to sign, a way to derive the Nostr identity, and
 * an explicit export.
 *
 * No hidden state beyond what a concrete adapter needs to reach its backend
 * (address + the caller's token); nothing here is a session, a cache, or a
 * chain client.
 */
export interface NodeAccount {
  /** The vault EOA — the identity anchor (Nostr derivation, root owner of
   * the smart account). NOT the on-chain actor: funds and transactions live
   * at `smartAccountAddress`. */
  address: `0x${string}`;

  /** The member's Kernel v3.1 counterfactual account — one address,
   * identical on every supported chain, the ERC-4337 sender for every
   * operation this SDK sends. */
  smartAccountAddress: `0x${string}`;

  /** The node's Kernel derivation constants (public chain facts). */
  accountConfig: AccountConfig;

  /** Ready-made `factory ‖ createAccount(...)` bytes for the account's
   * first userOperation — encoded by the signer, the single source of truth
   * for bytes that determine the address. */
  initCode: `0x${string}`;

  /** The member's Nostr public key in bech32 form, derived from the same key as `address`.
   *  Present from account creation — no second ceremony, and no second identity. */
  npub: string;
  /** The same key, hex-encoded — what most Nostr libraries take. */
  nostrPublicKey: string;

  /** Whether the smart account has code on `chainId` yet. Requires that
   * chain's rails to be configured (`chains` in the client opts). */
  isDeployed(chainId: number): Promise<boolean>;

  /**
   * Asks the signer to sign a finished (sponsorship included) packed
   * userOperation. The signer recomputes the EntryPoint v0.7 hash itself
   * and refuses any sender that is not this account — the returned
   * signature is EIP-191 over that recomputed hash, which Kernel's
   * ECDSAValidator accepts.
   */
  signUserOperation(
    chainId: number,
    op: PackedUserOperation,
  ): Promise<{ signature: `0x${string}`; userOpHash: `0x${string}` }>;

  /**
   * The whole gasless pipeline in one call: encode the calls as Kernel
   * `execute` calldata, read the EntryPoint nonce, include deploy initCode
   * on the first operation, estimate gas (with the 372-byte paymaster stub
   * when the chain has a configured paymaster), obtain sponsorship, rebuild
   * with the sponsor's echoed gas limits VERBATIM, sign via the node, and
   * submit to the bundler. Returns the bundler's userOpHash — pair with
   * `waitForUserOperationReceipt` for finality.
   *
   * On a chain with no configured paymaster the op goes out unsponsored
   * (`paymasterAndData: 0x`) and the account itself must hold gas money.
   */
  sendUserOperation(chainId: number, calls: Call[]): Promise<{ userOpHash: `0x${string}` }>;

  /** Polls the bundler until the userOperation's receipt lands. */
  waitForUserOperationReceipt(
    chainId: number,
    userOpHash: `0x${string}`,
    opts?: { pollMs?: number; timeoutMs?: number },
  ): Promise<UserOperationReceipt>;

  /** Silent-signs on the node's side. The private key never crosses into
   * this process — only the signature does. */
  signMessage(message: string): Promise<`0x${string}`>;

  /**
   * Wallet-derived Nostr identity: signs `NOSTR_KEY_DERIVATION_MESSAGE` and
   * derives `{ secretKey, publicKey, npub }` from that signature
   * (`@ortis-protocol/nostr`'s `deriveNostrIdentity`). RFC-6979 makes wallet
   * signatures deterministic, so the same wallet reproduces the same npub on
   * every call, every device, after every reinstall.
   *
   * `npub`/`nostrPublicKey` above already carry this identity from account
   * creation — a caller that just created the account never needs to call
   * this. This method exists for the other case: a caller that holds an
   * already-created account (loaded from storage, a different session) and
   * needs the same value re-derived on demand, deterministically, from the
   * same key.
   *
   * The derived secret key is deliberately NOT part of this return value —
   * it never leaves the derivation step inside the adapter.
   */
  nostrIdentity(): Promise<{ npub: string; publicKeyHex: string }>;

  /**
   * The raw private key, straight from the signer's `/v1/export`. That
   * endpoint is gated on a step-up-authorized token; a 403 for the ordinary
   * (non-step-up) case surfaces here as `NeedsStepUpError`, never as a bare
   * HTTP error a caller has to sniff out.
   */
  exportKey(): Promise<`0x${string}`>;

  /**
   * Asks the node to sponsor `op` on `chainId`: the signer checks
   * membership, rate limits and the chain's gas budget, signs an EIP-712
   * sponsorship voucher bound to `op`'s stable fields (never a blank check
   * on the account in general), and returns `paymasterAndData` ready to
   * drop into the userOp before it goes to a bundler.
   *
   * `op.sender` MUST be this account's own address — the signer never
   * sponsors a third party's userOp for an authenticated caller. A mismatch
   * surfaces here as a plain `Error` carrying `FORBIDDEN_POLICY`, never a
   * silently-issued voucher.
   *
   * See `SponsorshipResult`'s doc comment: the response's two gas-limit
   * fields are covered by the voucher's signature and MUST be used verbatim
   * when the caller rebuilds `op`.
   *
   * Throws `BudgetExhaustedError` on `code: "BUDGET_EXHAUSTED"` — this
   * userOp's cost exceeds the per-request ceiling, or the chain's (or this
   * subject's) daily gas budget is spent for the day. `RateLimitedError` and
   * a plain `Error` still apply here too, same as every other route (a
   * per-subject sponsor rate limit, a kill-switch or policy denial).
   */
  sponsorUserOperation(chainId: number, op: UserOperationV07): Promise<SponsorshipResult>;
}

/**
 * Thrown by `exportKey()` when the signer refused the export because the
 * caller's token was not step-up-authorized. A normal signed-in session
 * cannot export a key; re-authenticating (however the node's IdP implements
 * step-up) can.
 *
 * This is the signer's `code: "STEP_UP_REQUIRED"` only — a 403 for any other
 * reason (rate limit, kill switch, ...) never becomes this error, so callers
 * can't mistake "try again shortly" or "policy says no" for "go
 * re-authenticate".
 */
export class NeedsStepUpError extends Error {
  constructor(message = "step-up required: re-authenticate before exporting this key") {
    super(message);
    this.name = "NeedsStepUpError";
  }
}

/**
 * Thrown when the signer denies a call with `code: "RATE_LIMITED"` — the
 * subject hit a per-minute limit (export's once-per-minute cap, or the
 * per-class sign/create limits). Distinct from `NeedsStepUpError`: nothing
 * about the caller's authorization is wrong here, the right move is to wait
 * and retry, not to re-authenticate.
 */
export class RateLimitedError extends Error {
  constructor(message = "rate limited: try again in a moment") {
    super(message);
    this.name = "RateLimitedError";
  }
}

/**
 * Thrown by `sponsorUserOperation()` when the signer denies the call with
 * `code: "BUDGET_EXHAUSTED"` — this userOp's real cost (`requiredPrefund`)
 * exceeds the per-request ceiling, or the chain's (or this subject's) daily
 * gas budget is already spent for the UTC day. Distinct from
 * `RateLimitedError`: the caller isn't asking too often, the money for
 * today (or for this one operation) simply is not there. The right move is
 * to wait for the next UTC rollover or have the member cover their own gas
 * this time, not to retry immediately.
 */
export class BudgetExhaustedError extends Error {
  constructor(message = "sponsorship budget exhausted: try again after the next UTC day rollover") {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}
