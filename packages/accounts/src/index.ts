/**
 * `@ortis-protocol/accounts` — the app-facing SDK over the node's own signer.
 *
 * One entry point, `createNodeAccountClient`, reads a node's manifest and
 * hands back a `NodeAccount`: an address, silent signing, wallet-derived
 * Nostr identity, and an explicit (step-up-gated) export. Which provider is
 * behind that surface is the manifest's `identity.authBridge.provider` — the
 * caller never branches on it.
 *
 * See docs/superpowers/plans/2026-07-31-netizen-signer-and-accounts-core.md.
 */
import type { NetizenManifest } from "@ortis-protocol/protocol";
import { createNetizenAccount } from "./netizen.js";
import type { NodeAccount } from "./adapter.js";

export type { AccountConfig, ChainRailConfig, NodeAccount, SponsorshipResult } from "./adapter.js";
export { BudgetExhaustedError, NeedsStepUpError, RateLimitedError } from "./adapter.js";
export { createNetizenAccount } from "./netizen.js";
export type { CreateNetizenAccountOpts } from "./netizen.js";
export { encodeExecute, packHiLo, stubPaymasterAndData, toRpcUserOperation, unpackHiLo } from "./userop.js";
export type { Call, PackedUserOperation } from "./userop.js";
export { BundlerClient } from "./bundler.js";
export type { GasEstimate, UserOperationReceipt } from "./bundler.js";
export { ChainReader } from "./chain.js";
export type { ChainReaderOpts, VerifiedReadPolicy } from "./chain.js";
// Re-exported so a caller can build a `UserOperationV07` for
// `sponsorUserOperation` without adding its own direct dependency on
// `@ortis-protocol/signer` — type-only, so nothing about this package's
// runtime footprint changes.
export type { UserOperationV07 } from "@ortis-protocol/signer";

/**
 * Builds a `NodeAccount` for whichever provider a node's manifest declares.
 *
 * - `"netizen"` — the node signs for its own members. Requires
 *   `identity.authBridge.signer.url` and delegates to `createNetizenAccount`.
 * - `"thirdweb"` — not yet wired up here; the app keeps using its existing
 *   thirdweb stack until the migration tranche lands. Throws rather than
 *   silently returning something that behaves differently than expected.
 */
export async function createNodeAccountClient(
  manifest: NetizenManifest,
  opts: { token: string },
): Promise<NodeAccount> {
  const authBridge = manifest.identity?.authBridge;
  if (!authBridge) {
    throw new Error("manifest has no identity.authBridge — nothing to build an account client from");
  }

  if (authBridge.provider === "thirdweb") {
    throw new Error("thirdweb adapter lands with the app migration tranche — use the app's existing thirdweb stack");
  }

  // authBridge.provider === "netizen"
  const signerUrl = authBridge.signer?.url;
  if (!signerUrl) {
    throw new Error('authBridge.signer.url is required when provider is "netizen"');
  }

  return createNetizenAccount({ signerUrl, token: opts.token });
}
