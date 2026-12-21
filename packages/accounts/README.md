# @ortis-protocol/accounts

The app-facing SDK over a node's signer. One entry point,
`createNodeAccountClient(manifest, { token })`, reads a node's manifest and
hands back a `NodeAccount`: an address, silent signing, wallet-derived Nostr
identity, sponsored (gasless) userOps, and an explicit export. A caller
never talks HTTP to the signer directly and never branches on which
provider is behind the surface.

**Custody disclosure:** the node holds this key for you; you can take it out
any time. `exportKey()` is the whole export path, and it works exactly the
way `@ortis-protocol/signer`'s `/v1/export` does underneath: gated on a
step-up-authorized token, never hidden or made harder than a single verified
request. A normal signed-in session cannot export; a fresh re-authentication
can.

## The gasless pipeline (Phase B)

Every member has a **Kernel v3.1 smart account** — one address, identical on
every supported chain, derived and reported by the signer. Sending a gasless
transaction is one call:

```ts
import { createNodeAccountClient } from "@ortis-protocol/accounts";

const account = await createNodeAccountClient(manifest, { token });
// account.address            — the vault EOA (identity anchor, Nostr root)
// account.smartAccountAddress — the onchain actor, same on every chain

const { userOpHash } = await account.sendUserOperation(100, [
  { to: recipient, value: 1_000_000_000_000_000n },
]);
await account.waitForUserOperationReceipt(100, userOpHash);
```

Under the hood, in order: encode the calls as Kernel `execute` calldata →
read the EntryPoint nonce → include the signer-provided deploy `initCode`
on the first operation → estimate gas at the bundler **with the 372-byte
paymaster stub** (the voucher covers the gas fields, so estimation must
precede sponsorship) → `/v1/sponsor` → rebuild with the echoed gas limits
**verbatim** → `/v1/sign/userop` (the signer recomputes the hash and signs)
→ `eth_sendUserOperation`. On a chain with no configured paymaster the op
goes out unsponsored and the account pays its own gas.

Per-chain rails come from `chains` in the client opts (`rpcUrl`,
`bundlerUrl`, optional `paymaster`) — the node's manifest declares all
three.

## Surface

```ts
export interface NodeAccount {
  address: `0x${string}`;
  smartAccountAddress: `0x${string}`;
  accountConfig: AccountConfig; // factory/implementation/validator/entryPoint/salt
  initCode: `0x${string}`;      // signer-encoded deploy bytes for the first op
  npub: string;
  nostrPublicKey: string;
  isDeployed(chainId: number): Promise<boolean>;
  signMessage(message: string): Promise<`0x${string}`>;
  nostrIdentity(): Promise<{ npub: string; publicKeyHex: string }>;
  exportKey(): Promise<`0x${string}`>;
  sponsorUserOperation(chainId: number, op: UserOperationV07): Promise<SponsorshipResult>;
  signUserOperation(chainId: number, op: PackedUserOperation): Promise<{ signature: `0x${string}`; userOpHash: `0x${string}` }>;
  sendUserOperation(chainId: number, calls: Call[]): Promise<{ userOpHash: `0x${string}` }>;
  waitForUserOperationReceipt(chainId: number, userOpHash: `0x${string}`, opts?): Promise<UserOperationReceipt>;
}
```

- `npub` / `nostrPublicKey`: the member's Nostr identity, already present the
  moment `createNodeAccountClient` resolves — one act, not two. The signer
  derives it in the same `POST /v1/accounts` call that creates (or
  re-resolves) the wallet, so there is no separate "now set up Nostr" step. It
  is the bech32 (`npub`) and hex (`nostrPublicKey`) encoding of the exact same
  identity `nostrIdentity()` below re-derives on demand.
- `signMessage`: the node signs on your behalf. The private key never
  crosses into your process; only the signature does.
- `nostrIdentity`: re-derives the same Nostr identity already available as
  `npub`/`nostrPublicKey` above, from a signature over
  `NOSTR_KEY_DERIVATION_MESSAGE` (`@ortis-protocol/nostr`'s
  `deriveNostrIdentity`). Useful when a caller holds an account it did not
  just create (loaded from storage, a different session) rather than the
  object `createNodeAccountClient` just handed back. Wallet signatures are
  deterministic (RFC 6979), so the same account reproduces the same `npub` on
  every call, every device, after every reinstall, with no extra state to
  keep in sync. The derived secret key never leaves that one derivation step;
  it is never part of this return value, logged, or persisted anywhere in
  this package.
- `exportKey`: the raw private key, straight from the signer. If the
  caller's token isn't step-up-authorized, the signer's `403` surfaces here
  as `NeedsStepUpError`, not a bare HTTP error to sniff out.
- `sponsorUserOperation`: asks the node to pay `op`'s gas on `chainId`. Wraps
  the signer's `POST /v1/sponsor` (`@ortis-protocol/signer`'s vouchers v2) —
  see "Gas sponsorship" below.

## Gas sponsorship

```ts
import type { SponsorshipResult, UserOperationV07 } from "@ortis-protocol/accounts";

const op: UserOperationV07 = {
  sender: account.address,
  nonce: 0n,
  initCode: "0x",
  callData: "0x...",
  accountGasLimits: "0x...", // packed verificationGasLimit/callGasLimit
  preVerificationGas: 21000n,
  gasFees: "0x...",          // packed maxPriorityFeePerGas/maxFeePerGas
  paymasterVerificationGasLimit: 80000n,
  paymasterPostOpGasLimit: 50000n,
};

const sponsorship = await account.sponsorUserOperation(100, op);
```

`op.sender` MUST be this account's own address — the node never sponsors a
third party's userOp for an authenticated caller. A mismatch throws a plain
`Error` carrying `FORBIDDEN_POLICY`, never a silently-issued voucher.

**The response's gas limits are not a courtesy echo — read this before
wiring a client.** `SponsorshipResult.paymasterVerificationGasLimit` and
`.paymasterPostOpGasLimit` are covered by the EIP-712 signature packed
inside `paymasterAndData` (`@ortis-protocol/signer`'s `hashStableFields`). The
caller MUST rebuild `op` using exactly the response's values — whether or
not `op` supplied its own — before submitting to a bundler:

```ts
const finalOp: UserOperationV07 = {
  ...op,
  paymasterVerificationGasLimit: sponsorship.paymasterVerificationGasLimit,
  paymasterPostOpGasLimit: sponsorship.paymasterPostOpGasLimit,
};
// finalOp.paymasterAndData = sponsorship.paymasterAndData, then submit.
```

A different value than what was quoted silently invalidates the signature
the node just handed back — the voucher was signed over the op that carries
those exact two numbers.

**`op.preVerificationGas` needs the same care, but BEFORE you call
`sponsorUserOperation`, not after.** It is covered by the signature too, and
it must already be sized for the FINAL `paymasterAndData` (372 bytes: the
52-byte header plus the 320-byte voucher tail) — not for an unsponsored
estimate. The required order is: **estimate gas with a stub
`paymasterAndData` of exactly 372 bytes already in place, then call
`sponsorUserOperation`, then submit the result verbatim.** Re-estimating
`preVerificationGas` after sponsorship — even just to "true it up" against
what a bundler reports — silently invalidates the signature you were just
handed, because it changes a field the voucher already committed to. See
`@ortis-protocol/signer`'s README ("`preVerificationGas` must be sized for
`paymasterAndData` BEFORE you sponsor") for the full reasoning; there is no
stub-data helper in this SDK yet, so building that 372-byte placeholder is
the caller's job today.

Errors:

- `BudgetExhaustedError` — `code: "BUDGET_EXHAUSTED"`: this userOp's cost
  exceeds the node's per-request ceiling, or the chain's (or this subject's)
  daily gas budget is spent for the UTC day. Wait for the next rollover, or
  have the member cover their own gas this time.
- `RateLimitedError` — a per-subject `"sponsor"` rate limit, same shape as
  every other rate-limited route.
- A plain `Error` — a kill-switch or other policy denial, or a `sender`
  mismatch (`FORBIDDEN_POLICY`).

`@ortis-protocol/accounts` re-exports `UserOperationV07` (type-only) from
`@ortis-protocol/signer` so a caller can build one without adding its own
direct dependency on that package.

A `NodeAccount` carries no state beyond its `address` and (inside the
concrete adapter) the caller's token: no session object, no cache, no chain
client bolted on.

## Usage

```ts
import { createNodeAccountClient } from "@ortis-protocol/accounts";

const account = await createNodeAccountClient(manifest, { token });

// Both identities in one act: account.npub / account.nostrPublicKey are
// already here — no second call, no second ceremony.
const signature = await account.signMessage("hello");
console.log(account.npub, account.nostrPublicKey);

// nostrIdentity() still exists for re-deriving the same identity from an
// account you didn't just create (e.g. loaded from storage).
const { npub, publicKeyHex } = await account.nostrIdentity();

try {
  const privateKey = await account.exportKey();
} catch (err) {
  if (err instanceof NeedsStepUpError) {
    // send the member through the node's step-up flow, then retry
  }
}
```

`createNodeAccountClient` reads `manifest.identity.authBridge.provider`:

- `"netizen"`: the node signs for its own members. Requires
  `identity.authBridge.signer.url`; delegates to `createNetizenAccount`
  (`src/netizen.ts`), a thin fetch wrapper over the signer's endpoints
  (`POST /v1/accounts`, `POST /v1/sign/message`, `POST /v1/export`,
  `POST /v1/sponsor`).
- `"thirdweb"`: throws rather than pretending to support it:
  `"thirdweb adapter lands with the app migration tranche — use the app's
  existing thirdweb stack"`. The app keeps its existing thirdweb path until
  that tranche.

## What this is not

This package has no UI. Bottom sheets, wallet modals, export confirmation
screens, and the step-up re-authentication flow itself all build on this
core in the SDK-UI tranche. `@ortis-protocol/accounts` only ever answers "give
me an account and let me act as it"; how a member is asked to confirm an
export is a different package's job.

## Test

```bash
pnpm --filter @ortis-protocol/accounts test
pnpm --filter @ortis-protocol/accounts typecheck
```

Tests boot a real `@ortis-protocol/signer` server in-process (`MemoryKeyStore`
and `StaticTokenVerifier`, ephemeral port); nothing about the HTTP layer this
package talks to is mocked.
