# @ortis-protocol/signer

The node's silent-signing service. A member proves who they are once, against
the node's own OIDC issuer, and the signer takes it from there: it holds one
Ethereum admin key per member (citizen, agent, org), envelope-encrypted at
rest, and signs on their behalf without ever handing the key back — unless
they explicitly ask for it.

**Custody disclosure:** the node holds this key; the member can export it any
time. Nothing here hides that fact or makes export harder than a single
verified request — the vault (`src/vault.ts`, Task 2) and the policy/audit
layer (`src/policy.ts` + `src/audit.ts`, Task 3) came first; this package adds
the part a client actually talks to.

The vault's on-disk envelope (`src/vault.ts`) binds each wrapped key to its
subject as GCM additional authenticated data on both encryption layers, and
`exportKey`/`signMessage` re-derive the address from the decrypted key and
check it against the stored record before using it. Together these mean a
store-write attacker (no master key required — a malicious co-admin, a
tampered backup restore) cannot swap key material between two subjects: the
swap fails to decrypt, and a tampered `address` field is caught even when the
ciphertext still decrypts fine.

## The six endpoints

All JSON. Authenticate with `Authorization: Bearer <token>` except `/health`.
Errors are always `{ "error": "<reason>" }` — never a stack trace, never a
vault/crypto detail.

| Route | Method | Result |
|---|---|---|
| `/health` | GET | `200 { ok: true }` — unauthenticated |
| `/v1/accounts` | POST | `200 { address, created, npub, nostrPublicKey }` — idempotent per subject |
| `/v1/accounts/me` | GET | `200 { address }` or `404` if this subject has no account yet |
| `/v1/sign/message` | POST | body `{ message }` → `200 { signature }` |
| `/v1/export` | POST | `200 { privateKey }` — **only** with a step-up token |
| `/v1/sponsor` | POST | body `{ chainId, userOperation }` → `200 { paymasterAndData, paymaster, voucher, signature, signer, ... }` — see below. `404` if `SIGNER_BUDGETS` isn't configured, or if this `chainId` has no paymaster wired up |

`POST /v1/accounts` also derives the member's Nostr identity in the same act
as creating (or re-resolving) their wallet — `npub` (bech32) and
`nostrPublicKey` (hex) come back on **every** call, first-create or idempotent
repeat alike, so a member is never asked to run a second ceremony for what is
one identity. The derivation signs the fixed
`@ortis-protocol/nostr` `NOSTR_KEY_DERIVATION_MESSAGE` with `vault.signMessage`
directly (not the `/v1/sign/message` route, and not counted as a
`message.signed` usage event — see Task 7's event sink — since it's part of
the create action the caller was already authorized for) and is deterministic
(RFC-6979): the same wallet reproduces the same `npub` on every call, so
nothing is stored beyond the wallet key itself and the two identities can
never drift apart. `deriveNostrIdentity` also returns a secret key; it is
dropped inside the handler and never reaches the response, a log line, or the
audit sink — the same rule `@ortis-protocol/accounts`'s `NodeAccount.nostrIdentity()`
already follows for its own on-demand re-derivation.

Status codes: `401` no or unrecognized token, `403` policy denial or missing
step-up (body carries the reason), `404` unknown route or no account yet.

`/v1/export` is the one place a raw key ever leaves the vault, and it only
works when the token itself carries step-up: `stepUp: true` on a
`StaticTokenVerifier` entry, or (for `OidcTokenVerifier`) the claim
`netizen_step_up === true` or `acr === "urn:netizen:step-up"`. A normal signed-
in session cannot export; a fresh re-authentication (however the node's IdP
implements step-up) can.

Every call — allowed or denied — goes to the audit sink before the response is
sent. A signed message is recorded as a sha256 of its content, never the
content itself: the log proves *that* something was signed, not *what* it
said.

Request bodies are capped at 64 KiB (`api.ts`'s `readJsonBody`) — a
`413 { error }` before the body is ever handed to `JSON.parse`, so an
oversized POST cannot OOM the process that holds every member's keys.

## Kill switch and audit sink (`cli.ts`)

**Kill switch** is a FILE, not an env var: `SIGNER_KILL_SWITCH_PATH`, default
`KILL_SWITCH` next to `SIGNER_STATE_PATH` (same volume as the key store). The
policy engine checks whether it exists fresh on every `policy.check()` call —
create it to deny every action (`reason: "kill switch"`) on a node that is
already running, delete it to resume. No restart either way. An env var was
rejected on purpose: it is baked in at container start, so pulling one would
need a redeploy, which is exactly the delay an incident does not have.

**Audit sink** is `FileAuditSink` in production — an append-only JSONL file at
`SIGNER_AUDIT_PATH`, default alongside `SIGNER_STATE_PATH`. Durable across
restarts, unlike `MemoryAuditSink` (which is a test double only: in-RAM,
unbounded, gone on restart — never wired up by `cli.ts`). A Postgres-backed
sink is a later task, same as the key store.

| Env var | Required | Meaning |
|---|---|---|
| `SIGNER_KILL_SWITCH_PATH` | no | default: `KILL_SWITCH` next to `SIGNER_STATE_PATH` |
| `SIGNER_AUDIT_PATH` | no | default: `signer-audit.jsonl` next to `SIGNER_STATE_PATH` |

## Gas sponsorship — `/v1/sponsor` (`src/budget.ts` + `src/vouchers.ts`, Tasks 2-3)

**C-1 is closed (Phase B, 2026-08-15): the account layer exists.** Every
member has a **ZeroDev Kernel v3.1 counterfactual smart account**
(`src/kernel.ts`), derived offline from the vault EOA and pinned against the
LIVE Gnosis factory and EntryPoint by the golden vector
(`test/fixtures/kernel-account-vector.json`). `userOperation.sender` is now
checked against `vault.getSmartAccountAddress(subject)` — the vault EOA is
NOT a valid sender and is refused. `POST /v1/sign/userop` signs the
EntryPoint v0.7 hash (recomputed server-side, never client-supplied) with
the vault key, which Kernel's ECDSAValidator accepts as EIP-191; account
routes return `smartAccountAddress`, `accountConfig`, and the ready-made
deploy `initCode`. The whole path — counterfactual deploy, validation,
SDK-encoded execute, sponsored `handleOps` — is proven end to end in
`contracts/test/KernelAccountE2E.t.sol`.

**What remains before real money is OPERATIONAL, not code:** deploy + stake
+ fund `NetizenVerifyingPaymaster` per chain (`contracts/script/`, owner =
a Safe/Timelock, staking is an ERC-7562 requirement), put its address in
`SIGNER_PAYMASTERS`/the manifest, point `authBridge.rpc` at real endpoints,
fund the Alto executor keys, and run the node. Also still open (code, later
tranches): reservation release/settlement, the Postgres key store, master-
key rotation tooling, and genesis guardian recovery (the manifest's
`recovery` field fails the render loudly until then).

A member's client builds a real ERC-4337 v0.7 `UserOperation`, asks the
signer to sponsor it, and gets back `paymasterAndData` ready to drop straight
into that userOp. The signer checks membership, rate limits, and the chain's
gas budget, then signs an EIP-712 **sponsorship voucher** (vouchers v2,
`src/vouchers.ts`) bound to that exact userOp's stable fields — not to the
account in general. Onchain, `NetizenVerifyingPaymaster`
(`contracts/src/NetizenVerifyingPaymaster.sol`) recovers this node's
sponsorship signer, consumes the voucher's nonce so it can never be replayed,
and pays. There is no v1-shaped `{chainId, account}` request any more: a
voucher that doesn't see the userOp it's paying for is a blank check, which
is exactly what v1 was and why it was replaced.

The endpoint is **opt-in per node, and per chain**: it only exists at all
when `SIGNER_BUDGETS` is configured, and within that it only sponsors a given
`chainId` when `SIGNER_PAYMASTERS` also carries a paymaster address for that
chain. Either gap answers `404 NOT_FOUND` — same as any route this deployment
doesn't serve — rather than signing a voucher no on-chain contract could ever
redeem.

Request: `POST /v1/sponsor` with `Authorization: Bearer <token>` and body

```json
{
  "chainId": 100,
  "userOperation": {
    "sender": "0x...",
    "nonce": "0",
    "initCode": "0x",
    "callData": "0x...",
    "accountGasLimits": "0x...",
    "preVerificationGas": "21000",
    "gasFees": "0x...",
    "paymasterVerificationGasLimit": "80000",
    "paymasterPostOpGasLimit": "50000"
  }
}
```

`accountGasLimits` and `gasFees` are the packed `bytes32` EntryPoint v0.7
uses (verificationGasLimit/callGasLimit and maxPriorityFeePerGas/maxFeePerGas,
each hi128/lo128). Every bigint-valued field accepts a decimal string, a
`0x`-prefixed hex string, or (for values that fit) a JS number — **prefer a
string**: a JS `number` above `Number.MAX_SAFE_INTEGER` has already lost
precision by the time `JSON.parse` hands it to the server, no matter how
carefully the server-side parsing is written.

`userOperation.paymasterVerificationGasLimit` and `.paymasterPostOpGasLimit`
are the one pair of fields that may be **omitted**. See "Gas-limit defaults"
below — this is not optional for the client to understand, it changes what
the returned signature covers.

`userOperation.sender` is **never taken on faith**. Same rule as every other
authenticated route (`/v1/accounts/me`, `/v1/sign/message`, `/v1/export`):
it MUST equal `vault.getAddress(subject)` for the authenticated caller
(case-insensitive) — a mismatch is `403 FORBIDDEN_POLICY`. Without this
check, any authenticated member could request a sponsorship voucher for an
arbitrary third party's userOp.

Response `200`:

```json
{
  "paymasterAndData": "0x...",
  "paymaster": "0x...",
  "paymasterVerificationGasLimit": "80000",
  "paymasterPostOpGasLimit": "50000",
  "voucher": {
    "userOpHash": "0x...",
    "subjectHash": "0x...",
    "maxCostWei": "30000000000000000",
    "validAfter": 1753900000,
    "validUntil": 1753900660,
    "nonce": "0x..."
  },
  "signature": "0x...",
  "signer": "0x...",
  "validAfter": 1753900000,
  "validUntil": 1753900660
}
```

`paymasterAndData` is the full, ready-to-submit bytes
(`encodePaymasterAndData`, `src/vouchers.ts`) — the 52-byte EntryPoint v0.7
header followed by the 320-byte `paymasterData` tail the contract reads by
fixed offset. A client that isn't assembling `paymasterAndData` itself can
ignore `paymaster`/`voucher`/`signature` and use that field alone.
`voucher.userOpHash` is `hashStableFields(userOperation)` (vouchers v2) — it
is **not** EntryPoint's own `userOpHash`, which covers `paymasterAndData`
itself and so can't be what gets signed here without being circular.
`maxCostWei` is a decimal **string** — bigints don't survive
`JSON.stringify`. `subjectHash` is `keccak256(subject)`
(`hashSubject`, `src/vouchers.ts`): no member identifier ever appears in the
voucher itself, on the wire, or on-chain.

### Gas-limit defaults are covered by the signature — read this before wiring a client

`userOperation.paymasterVerificationGasLimit` and `.paymasterPostOpGasLimit`
may be omitted. When either is, the signer applies its own configured
default (`SIGNER_PAYMASTER_VERIFICATION_GAS` / `SIGNER_PAYMASTER_POSTOP_GAS`
below) and returns **the value it actually used** as
`paymasterVerificationGasLimit`/`paymasterPostOpGasLimit` at the top level of
the response.

This is not a courtesy field. `hashStableFields` — the thing the EIP-712
signature is over — covers both gas-limit values. If a client rebuilds its
userOp using different numbers than what was quoted (its own default, a
stale cached value, anything other than what this response says), the
signature the node just handed it no longer verifies, and `paymasterAndData`
will be rejected onchain. **A client MUST use the response's
`paymasterVerificationGasLimit`/`paymasterPostOpGasLimit` verbatim when it
assembles the final userOp**, whether or not it sent its own values in the
request.

A value the client DID send is used as-is (never overridden) and echoed back
unchanged, so the response's shape doesn't depend on whether the client
supplied the fields or not — it always states what was signed.

### `preVerificationGas` must be sized for `paymasterAndData` BEFORE you sponsor

`preVerificationGas` is itself one of `hashStableFields`'s covered fields —
same as every gas field above, it cannot change after the voucher is signed.
But a bundler's real `preVerificationGas` requirement scales with calldata
size, and attaching `paymasterAndData` (372 bytes: the 52-byte EntryPoint
v0.7 header plus the 320-byte voucher tail) raises that requirement above
what an unsponsored estimate would produce. A client that estimates gas
first with an EMPTY `paymasterAndData`, then calls `/v1/sponsor`, then bumps
`preVerificationGas` to what the bundler now says it actually needs has just
invalidated the signature it was handed — the voucher was signed over the
smaller, wrong number.

The ordering a client MUST follow instead:

1. **Estimate `preVerificationGas` with a STUB `paymasterAndData` already
   372 bytes long** — any well-formed bytes of the correct length; the
   estimator only needs the length to size calldata cost correctly, a valid
   signature is not required at this step. This makes the estimate already
   account for the sponsorship that hasn't happened yet.
2. **Call `/v1/sponsor`** with that estimate's `preVerificationGas` (and
   every other final gas value) in `userOperation`.
3. **Submit the response's `paymasterAndData` as-is, without re-estimating
   anything.** Re-estimating after sponsorship is the one mistake that
   silently breaks a first integration: it can produce a different
   `preVerificationGas` than the one the signature covers, and the voucher
   the node just returned will fail to verify.

This is the same problem ERC-7677 solves with `pm_getPaymasterStubData` —
there is no equivalent stub-data helper in this package yet, so building the
372-byte stub for step 1 is the caller's responsibility today.

**Order of checks**, each with its own status/code:

1. `SIGNER_BUDGETS` not configured on this node at all → `404 NOT_FOUND`.
2. No/unrecognized token → `401 UNAUTHORIZED`.
3. Policy denial for the `"sponsor"` action — kill switch or a per-subject
   rate limit above (default citizen 20/min, agent 60/min, org 20/min,
   `PolicyEngineOpts.sponsorMaxPerMinute` to override) → `403`,
   `FORBIDDEN_POLICY` or `RATE_LIMITED`.
4. Malformed body (`chainId` not a number) → `400`.
5. This `chainId` has a budget entry but no `SIGNER_PAYMASTERS` address →
   `404 NOT_FOUND`. (A `chainId` with no budget entry at all skips this and
   is instead refused at step 7 below, `403 BUDGET_EXHAUSTED` — an unbudgeted
   chain is "not sponsored," not "misconfigured.")
6. `userOperation` missing or malformed → `400`. (A present-but-unparseable
   `paymasterVerificationGasLimit`/`paymasterPostOpGasLimit` is malformed
   too — *omitted* triggers the default above, *garbage* is still a `400`.)
7. `userOperation.sender` resolution: no account for this subject yet →
   `404 NOT_FOUND`. `sender` does not match (case-insensitive) →
   `403 FORBIDDEN_POLICY`.
8. `requiredPrefund(userOp)` (computed AFTER gas-limit defaults are applied)
   exceeds `SIGNER_MAX_VOUCHER_WEI` → `403 BUDGET_EXHAUSTED` (the per-request
   ceiling, checked before the ledger is touched).
9. `BudgetLedger.tryReserve` → `403 BUDGET_EXHAUSTED` for an exhausted daily
   cap, an exhausted **per-subject** share of that cap, or (as noted at step
   5) a `chainId` with no budget entry at all.

Every outcome goes to the audit sink, same as every other route — meta
carries `{ chainId, sender, costWei, allowed }`. It never carries the
voucher signature.

### The budget is a PESSIMISTIC reservation, not a settlement ledger

`BudgetLedger.tryReserve(chainId, costWei, subject)` books `costWei` — the
userOp's real `requiredPrefund`, EntryPoint's own max-cost formula, not a
flat per-voucher constant — against that chain's UTC-day spend the moment it
allows the call, before the voucher has been used for anything.
`SIGNER_MAX_VOUCHER_WEI` still applies as a per-request ceiling on top of
this (deny before the ledger is even touched), but the amount actually
reserved is always the computed prefund. A voucher that goes unredeemed, or
that the paymaster settles for less than `maxCostWei`, still counts as fully
spent against the day's budget. This is deliberate: a fail-closed cap has to
bound what the node is willing to **promise**, and it can only see the
promise, not the eventual settlement.

**Not automated by anything in this package:** crediting back an unredeemed
or partially-spent voucher's reservation, and reconciling
reserved-vs-actually-spent against the paymaster's onchain
`SponsorshipRedeemed`-style event. The contract consumes the voucher's nonce
and emits an event so this is *possible*; nothing here yet reads that event
back into `BudgetLedger`. Until it does, a node that wants headroom should
set `dailyCapWei` above its expected *redeemed* spend, not right at it.

The ledger keys spend by UTC calendar day (`YYYY-MM-DD` from the day the
reservation's clock reports) and by `chainId` — each budgeted chain is
tracked independently, and a day rollover resets a chain's spend to zero on
the next call that touches it (no cron needed). State persists via
`FileBudgetStore` (write-then-rename, same pattern as `vault.ts`'s
`FileKeyStore`) at `SIGNER_BUDGET_STATE_PATH`, so a restart doesn't reset the
day's spend early.

### Per-subject daily share

A chain's `dailyCapWei` alone is a "whoever asks first" budget: one member
(malicious, or just an app retrying a cancelled request) could otherwise
reserve the ENTIRE day's cap in minutes, and the rail is down for everyone
else until UTC rollover. Every reservation is therefore also checked against
the calling subject's own share of that same cap — `tryReserve(chainId,
costWei, subject)` in `budget.ts`. `SIGNER_BUDGETS` entries may set
`perSubjectDailyCapWei` explicitly; when omitted it defaults to
`dailyCapWei / 5` (20%), chosen so at least 5 distinct subjects must
cooperate (or the same subject must return across 5 separate UTC days) to
exhaust a chain's whole budget alone. A node expecting fewer daily sponsees
should set it tighter. Exceeding either cap answers the same
`403 BUDGET_EXHAUSTED`, with the reason naming which one ("daily cap
exceeded" vs. "per-subject daily cap exceeded").

**Reserve-then-abandon is possible, and is a known, bounded, availability-only
gap.** Requesting a voucher reserves `requiredPrefund` immediately; nothing
requires the caller to ever submit it on-chain, and nothing here releases an
unused reservation early. A member can therefore call `/v1/sponsor` for the
most expensive userOp they can construct (bounded by
`SIGNER_MAX_VOUCHER_WEI`), receive a valid voucher, and simply never submit
it — burning that reservation for the rest of the UTC day at zero cost to
themselves. The blast radius is bounded by the same per-subject share
described above: one subject can waste at most their own `dailyCapWei / 5`
(or their configured `perSubjectDailyCapWei`), never another subject's, and
never more than the chain's own `dailyCapWei` in total. This is a capacity /
availability problem, not a fund-loss one — the ledger is fail-closed, so it
can only ever over-deny sponsorship, never over-spend the chain's real gas.
Fixing it properly needs the same reconciliation work as "not automated"
below (releasing a reservation once its voucher's `validUntil` passes
unredeemed, or once the paymaster's `UserOpSponsored` event confirms actual
spend); until that lands, treat `dailyCapWei` as a cap on **promises**, not
on realized spend.

| Env var | Required | Meaning |
|---|---|---|
| `SIGNER_BUDGETS` | no — unset disables `/v1/sponsor` entirely | JSON array: `[{"chainId":100,"dailyCapWei":"2000000000000000000","perSubjectDailyCapWei":"400000000000000000"}]` (wei, as strings; `perSubjectDailyCapWei` optional, defaults to `dailyCapWei / 5`) |
| `SIGNER_SPONSOR_KEY` | **yes, once `SIGNER_BUDGETS` is set** | `0x`-prefixed 32-byte private key that signs vouchers; the signer refuses to start rather than boot a budget it can't sign for |
| `SIGNER_MAX_VOUCHER_WEI` | no | default `30000000000000000` (0.03 native token) — per-request ceiling on `requiredPrefund`, checked before the ledger |
| `SIGNER_BUDGET_STATE_PATH` | no | default `signer-budgets.json` next to `SIGNER_STATE_PATH` |
| `SIGNER_PAYMASTERS` | no — a chain absent here 404s its sponsorship even if budgeted | JSON: `{"100":"0x...paymaster address..."}`, keyed by chainId **string**, one `NetizenVerifyingPaymaster` deployment per chain (`authBridge.paymaster` in the manifest, rendered onto this env var by `netizen render`). A chain present in `SIGNER_BUDGETS` but missing here logs a warning once at signer startup, so an operator sees the gap before a user hits the 404. |
| `SIGNER_PAYMASTER_VERIFICATION_GAS` | no | default `80000` — applied to `paymasterVerificationGasLimit` when a request omits it; see "Gas-limit defaults" above |
| `SIGNER_PAYMASTER_POSTOP_GAS` | no | default `50000` — applied to `paymasterPostOpGasLimit` when a request omits it; same as above |

### Paymaster contract requirements (`contracts/src/NetizenVerifyingPaymaster.sol`)

The voucher (`src/vouchers.ts`) and the offchain budget (above) only stay
consistent with each other because the on-chain paymaster honors three
rules. All three are also pinned as a doc comment directly above
`typedData()` in `vouchers.ts`, next to the struct they bind — see
`contracts/README.md` for the full account, including the license this
contract ships under.

1. **The paymaster marks each voucher's `nonce` as used, during validation
   (not `postOp`), and rejects reuse.** `BudgetLedger.tryReserve` books
   `maxCostWei` exactly ONCE per issued voucher; without nonce consumption a
   single voucher could sponsor unbounded UserOperations for the rest of its
   `validUntil` window.
2. **The nonce mapping is keyed by `sender`** —
   `mapping(address sender => mapping(bytes32 nonce => bool))` — because that
   is what makes writing it during validation legal under ERC-7562 for a
   *staked* paymaster (see the next point); a flat `mapping(bytes32 => bool)`
   is not sender-associated storage and gets the userOp dropped by
   ERC-7562-conformant bundlers.
3. **DEPLOYMENT PRECONDITION — the paymaster MUST be staked with the
   EntryPoint before use.** Writing `usedVoucherNonces` during validation is
   only legal under ERC-7562 because the paymaster carries stake
   (`addStake`, inherited from `BasePaymaster`); an unstaked paymaster
   referencing that mapping has every userOp using it dropped from the
   mempool. This is an operational step (fund + call `addStake` once per
   deployment), not something this package or the manifest render path does
   for you.

Two more facts about the voucher that shape the contract, worth restating
here even though they are not "requirements" the paymaster must enforce:

- `validAfter`/`validUntil` are packed as `uint48` (both in the EIP-712
  struct and in EntryPoint's own `validationData`). A 600-second window is
  nowhere near 2^48, but `validUntil === 0` is rejected on both the
  TypeScript side (`assertValidUntilNonzero` in `vouchers.ts`) and on-chain —
  EntryPoint reads 0 as "valid forever," not "invalid."
- `chainId` is present in BOTH the EIP-712 domain and (implicitly, via
  `verifyingContract` being per-chain-per-deployment) the paymaster address
  itself — `SIGNER_PAYMASTERS` above is what lets one signer serve multiple
  chains' paymasters correctly.

### What is still not automated (operational, not code)

- **Deploying, staking, and funding the paymaster** on each chain the node
  wants to sponsor, and adding its address to `SIGNER_PAYMASTERS`.
- **Reservation release / settlement reconciliation** — see "The budget is a
  PESSIMISTIC reservation" above. A voucher that never redeems (or redeems
  for less than `maxCostWei`) permanently occupies its reserved share of the
  day's budget; nothing here credits it back.

## Token verification (`src/auth.ts`)

- `OidcTokenVerifier` — production path. Discovers `jwks_uri` from
  `${issuer}/.well-known/openid-configuration` once, lazily, then verifies
  each token's signature, issuer and expiry with `jose`. Audience is checked
  only when configured. Identity class comes from the `netizen_class` claim,
  defaulting to `"citizen"`.
- `StaticTokenVerifier` — a fixed token → identity map, no network, no expiry.
  Dev and tests only (`SIGNER_DEV_TOKENS` below).

## Running it (`netizen-signer`)

```bash
pnpm --filter @ortis-protocol/signer start
```

| Env var | Required | Meaning |
|---|---|---|
| `SIGNER_MASTER_KEY` | yes | 64-hex-char (32-byte) key wrapping every stored private key |
| `SIGNER_PORT` | no | default `8788` |
| `OIDC_ISSUER` | one of this or `SIGNER_DEV_TOKENS` | the node's IdP issuer URL |
| `OIDC_AUDIENCE` | no | checked only if set |
| `SIGNER_DEV_TOKENS` | one of this or `OIDC_ISSUER` | JSON: `{ "<token>": { "subject": "citizen:x", "cls": "citizen", "stepUp": true } }` — dev/test fallback |
| `SIGNER_STATE_PATH` | no | `FileKeyStore` JSON file path, default `./signer-state.json` |
| `SIGNER_KILL_SWITCH_PATH` | no | see "Kill switch and audit sink" above |
| `SIGNER_AUDIT_PATH` | no | see "Kill switch and audit sink" above |
| `SIGNER_BUDGETS` / `SIGNER_SPONSOR_KEY` / `SIGNER_MAX_VOUCHER_WEI` / `SIGNER_BUDGET_STATE_PATH` / `SIGNER_PAYMASTERS` / `SIGNER_PAYMASTER_VERIFICATION_GAS` / `SIGNER_PAYMASTER_POSTOP_GAS` | no | see "Gas sponsorship" above — `/v1/sponsor` stays 404 until `SIGNER_BUDGETS` is set, and per-chain until `SIGNER_PAYMASTERS` also carries that chain's paymaster |
| `DATABASE_URL` | must be unset | a Postgres-backed store is a later task; setting this refuses to start rather than silently ignore it |

The signer refuses to start with neither `OIDC_ISSUER` nor `SIGNER_DEV_TOKENS`
set — a service that cannot verify who it signs for has no reason to be
listening.

## Non-goals (this tranche)

- This package signs vouchers and assembles `paymasterAndData`; it does not
  submit UserOperations or run a bundler/RPC. The onchain half
  (`NetizenVerifyingPaymaster`) exists (`contracts/`), but deploying it,
  staking it, and funding it per chain is operational — see "What is still
  not automated" under "Gas sponsorship" above.
- No Postgres key store or budget store yet — `FileKeyStore` and
  `FileBudgetStore` are both single-writer JSON files, fine for one node
  process.
- No key rotation / re-wrap tooling for `SIGNER_MASTER_KEY` or
  `SIGNER_SPONSOR_KEY` yet.

## Test

```bash
pnpm --filter @ortis-protocol/signer test
pnpm --filter @ortis-protocol/signer typecheck
```
