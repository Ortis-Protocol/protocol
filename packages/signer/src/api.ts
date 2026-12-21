import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NOSTR_KEY_DERIVATION_MESSAGE, deriveNostrIdentity } from "@ortis-protocol/nostr";
import type { TokenVerifier, VerifiedToken } from "./auth.js";
import type { AuditSink } from "./audit.js";
import type { BudgetLedger } from "./budget.js";
import { NullEventSink, type EventSink, type UsageEvent } from "./events.js";
import { kernelInitCode, userOpHashV07, type PackedUserOperationV07 } from "./kernel.js";
import { aggregateUsage, operatorHtml, verifyOperatorToken } from "./operator.js";
import type { PolicyDecision, PolicyEngine } from "./policy.js";
import type { Vault } from "./vault.js";
import {
  encodePaymasterAndData,
  hashStableFields,
  hashSubject,
  requiredPrefund,
  type SponsorshipVoucher,
  type UserOperationV07,
  type VoucherSigner,
} from "./vouchers.js";

/**
 * The signer's HTTP surface: create an account, read your own address, sign
 * silently, and — the one endpoint that ever returns a key — export, gated on
 * a step-up-authorized token. Every outcome, allowed or denied, goes to the
 * audit sink before the response is sent, so the log and the response can
 * never disagree about what happened.
 *
 * Plain `node:http`, matching `packages/indexer/src/api.ts`'s style — no
 * framework, because this service has exactly six routes.
 */

export interface SignerServerOpts {
  vault: Vault;
  policy: PolicyEngine;
  audit: AuditSink;
  /**
   * Countable usage events (Task 7) — a separate concern from `audit` above.
   * `audit` is the compliance record: hash-only, records allowed AND denied
   * attempts, answers "was this action permitted". `events` answers "how
   * many wallets exist, how many people were active" — it counts ONLY
   * successful actions, so the two sinks must never be merged or reused for
   * each other. Defaults to `NullEventSink` (drops everything) when absent,
   * same shape as `sponsorship` being optional below.
   */
  events?: EventSink;
  verifier: TokenVerifier;
  /**
   * Sponsorship (Task 3): the fail-closed per-chain gas budget plus the key
   * that signs sponsorship vouchers. Present only when the node has
   * `SIGNER_BUDGETS` configured (cli.ts) — absent, `POST /v1/sponsor`
   * answers `404 NOT_FOUND`, the same as any other route this deployment
   * doesn't serve, rather than pretending to sponsor with no budget behind
   * it.
   */
  sponsorship?: {
    ledger: BudgetLedger;
    signer: VoucherSigner;
    /** Per-request ceiling in wei (`SIGNER_MAX_VOUCHER_WEI`): a userOp whose
     * `requiredPrefund` exceeds this is refused before the ledger is ever
     * touched, regardless of how much daily budget remains. The amount
     * actually reserved against the chain's daily cap is the userOp's real
     * `requiredPrefund`, not this flat ceiling (vouchers v2). */
    maxVoucherWei: bigint;
    /** `chainId -> NetizenVerifyingPaymaster address` — the EIP-712 domain's
     * `verifyingContract` (vouchers v2), one deployment per chain. Parsed
     * from `SIGNER_PAYMASTERS` by `cli-env.ts`'s `parsePaymasters`. A chain
     * present in `ledger`'s budgets but absent from this map answers
     * `/v1/sponsor` with `404 NOT_FOUND` — deploying/configuring the
     * paymaster on a chain is a separate step from budgeting it, and
     * signing a voucher no on-chain contract can redeem would be worse than
     * refusing. A chain absent from BOTH (no budget at all) is instead
     * refused by the ledger itself (`403 BUDGET_EXHAUSTED`, "chain not
     * budgeted") before this map is even consulted — see the handler below
     * and `BudgetLedger.hasChain`. */
    paymasters: Map<number, `0x${string}`>;
    /** Applied to a userOp's `paymasterVerificationGasLimit` when the client
     * omits it, and echoed back in the response (`SIGNER_PAYMASTER_VERIFICATION_GAS`,
     * default 80000). See `paymasterPostOpGasLimit` below for why the echo
     * matters. */
    paymasterVerificationGasLimit: bigint;
    /** Applied to a userOp's `paymasterPostOpGasLimit` when the client omits
     * it, and echoed back in the response (`SIGNER_PAYMASTER_POSTOP_GAS`,
     * default 50000). Both gas-limit fields are covered by
     * `hashStableFields` and therefore by the EIP-712 signature over the
     * voucher — a client that rebuilds its userOp with different values than
     * it was quoted silently invalidates the signature it just received, so
     * the response always states exactly which values were used. */
    paymasterPostOpGasLimit: bigint;
  };
  /**
   * The operator surface (Phase G slice 1): `GET /operator` (dashboard
   * HTML) + `GET /v1/operator/metrics|config`, guarded by a dedicated
   * bearer token (`SIGNER_OPERATOR_TOKEN`) that is NOT an OIDC identity —
   * operating the node and being a member are different roles. Absent ⇒
   * the whole surface answers 404, fail-closed, same pattern as
   * `sponsorship` above.
   */
  operator?: {
    token: string;
    /** Reads the usage-event record (the FileEventSink JSONL in
     * production; an in-memory array in tests). */
    readEvents(): Promise<UsageEvent[]>;
    /** Daily gas caps for the config view (JSON-safe strings), passed
     * through from `SIGNER_BUDGETS` by cli.ts. */
    budgets?: Array<{ chainId: number; dailyCapWei: string }>;
  };
}

/**
 * Machine-readable partner to every non-2xx response's human `error` string.
 * A caller (starting with `@ortis-protocol/accounts`) can branch on `code`
 * instead of re-parsing prose. `"BUDGET_EXHAUSTED"` is returned by
 * `POST /v1/sponsor` (below) for both an exhausted daily cap and a chainId
 * absent from the configured budgets — from a caller's perspective both mean
 * "this chain will not be sponsored right now."
 */
export type ErrorCode =
  | "UNAUTHORIZED"
  | "STEP_UP_REQUIRED"
  | "RATE_LIMITED"
  | "FORBIDDEN_POLICY"
  | "PAYLOAD_TOO_LARGE"
  | "NOT_FOUND"
  | "INTERNAL"
  | "BUDGET_EXHAUSTED";

/** Maps a policy denial to its `ErrorCode`, without the API layer ever having
 * to sniff `decision.reason`'s human sentence itself — the policy engine
 * already knows what kind of denial this was. */
function policyErrorCode(decision: PolicyDecision): ErrorCode {
  return decision.kind === "rate-limit" ? "RATE_LIMITED" : "FORBIDDEN_POLICY";
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

// A signed message (or any other body this API expects) has no legitimate
// reason to be anywhere near this large. Without a cap, `readJsonBody`'s
// unbounded `for await` buffers the whole request in memory before it ever
// looks at a single byte — a multi-GB POST OOMs the process that holds every
// member's keys, not just the request that sent it.
const MAX_BODY_BYTES = 64 * 1024;

/** Thrown by `readJsonBody` when the body exceeds `MAX_BODY_BYTES`, distinct
 * from "not valid JSON" so the caller can answer 413, not 400. */
class PayloadTooLargeError extends Error {}

/** Reads the whole request body and parses it as JSON. `null` on anything
 * that isn't valid JSON (including an empty body) — callers treat that the
 * same as a missing field, never as a crash. Throws `PayloadTooLargeError`
 * (caught by the top-level handler, answered as 413) once the body crosses
 * `MAX_BODY_BYTES`, before the oversized data is ever handed to `JSON.parse`. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return undefined;
  const token = header.slice("Bearer ".length).trim();
  return token || undefined;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/;

/** Accepts a bigint-valued userOp field as a JS number, a decimal string, or
 * a `0x`-prefixed hex string (per the wire contract) — `undefined` on
 * anything else, including negative numbers and non-integers.
 *
 * Gas fields should be sent as decimal or hex STRINGS, not JS numbers: a
 * number above `Number.MAX_SAFE_INTEGER` (2^53-1) already loses precision
 * inside `JSON.parse`, before the value ever reaches this function — by the
 * time `typeof v === "number"` is checked below, the damage is done and no
 * amount of careful parsing here can recover the original value. Gas
 * limits on any real chain today are nowhere near that large, but a string
 * has no such ceiling. */
// M-4: every field this parses ultimately gets ABI-encoded as `uint256`
// (`hashStableFields`'s STABLE_FIELDS_ABI) — a value above this reaches
// viem's `encodeAbiParameters` and throws there instead of here, which the
// handler's generic top-level catch turns into a 500 INTERNAL. A malformed
// request must fail as a clean 400, not look like a server crash.
const UINT256_MAX = 2n ** 256n - 1n;

function parseBigIntField(v: unknown): bigint | undefined {
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v < 0) return undefined;
    return BigInt(v);
  }
  if (typeof v === "string") {
    let parsed: bigint | undefined;
    if (/^0x[0-9a-fA-F]+$/.test(v)) parsed = BigInt(v);
    else if (/^[0-9]+$/.test(v)) parsed = BigInt(v);
    if (parsed === undefined) return undefined;
    return parsed <= UINT256_MAX ? parsed : undefined;
  }
  return undefined;
}

/** `parseUserOperation`'s result: `paymasterVerificationGasLimit` and
 * `paymasterPostOpGasLimit` are OPTIONAL here (unlike `UserOperationV07`,
 * where signing/hashing needs concrete values) — a client may omit either
 * and let the node's configured defaults apply. The handler resolves both
 * to a concrete `bigint` (client-supplied or default) before it ever calls
 * `hashStableFields`/`requiredPrefund`, and echoes whichever it used back in
 * the response. `undefined` here means "the client didn't send this field
 * at all"; a field that WAS sent but doesn't parse (e.g. `"not-a-number"`)
 * still fails `parseUserOperation` as a whole — see below. */
type ParsedUserOperation = Omit<UserOperationV07, "paymasterVerificationGasLimit" | "paymasterPostOpGasLimit"> & {
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
};

/** Validates and normalizes the `userOperation` field of a `/v1/sponsor`
 * request body — `undefined` on any missing or malformed field, so the
 * caller can answer a flat 400 without describing exactly which field was
 * wrong (this is request validation, not a place to leak schema details an
 * attacker can use to probe the parser). The two paymaster gas-limit fields
 * are the one exception: OMITTING them is valid (the handler applies
 * configured defaults), but sending one that fails to parse is still a 400,
 * same as any other malformed field — "absent" and "garbage" are not the
 * same input. */
function parseUserOperation(raw: unknown): ParsedUserOperation | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const body = raw as Record<string, unknown>;

  const sender = typeof body.sender === "string" && ADDRESS_RE.test(body.sender) ? body.sender : undefined;
  const initCode = typeof body.initCode === "string" && HEX_BYTES_RE.test(body.initCode) ? body.initCode : undefined;
  const callData = typeof body.callData === "string" && HEX_BYTES_RE.test(body.callData) ? body.callData : undefined;
  const accountGasLimits =
    typeof body.accountGasLimits === "string" && BYTES32_RE.test(body.accountGasLimits)
      ? body.accountGasLimits
      : undefined;
  const gasFees = typeof body.gasFees === "string" && BYTES32_RE.test(body.gasFees) ? body.gasFees : undefined;
  const nonce = parseBigIntField(body.nonce);
  const preVerificationGas = parseBigIntField(body.preVerificationGas);

  if (
    sender === undefined ||
    initCode === undefined ||
    callData === undefined ||
    accountGasLimits === undefined ||
    gasFees === undefined ||
    nonce === undefined ||
    preVerificationGas === undefined
  ) {
    return undefined;
  }

  // Omitted (`=== undefined` in the raw body) is fine — the handler applies
  // a default. Present but unparseable is not: `parseBigIntField` also
  // returns `undefined` for garbage input, so that case is only
  // distinguishable by checking the raw field's presence first.
  let paymasterVerificationGasLimit: bigint | undefined;
  if (body.paymasterVerificationGasLimit !== undefined) {
    paymasterVerificationGasLimit = parseBigIntField(body.paymasterVerificationGasLimit);
    if (paymasterVerificationGasLimit === undefined) return undefined;
  }
  let paymasterPostOpGasLimit: bigint | undefined;
  if (body.paymasterPostOpGasLimit !== undefined) {
    paymasterPostOpGasLimit = parseBigIntField(body.paymasterPostOpGasLimit);
    if (paymasterPostOpGasLimit === undefined) return undefined;
  }

  return {
    sender: sender as `0x${string}`,
    nonce,
    initCode: initCode as `0x${string}`,
    callData: callData as `0x${string}`,
    accountGasLimits: accountGasLimits as `0x${string}`,
    preVerificationGas,
    gasFees: gasFees as `0x${string}`,
    paymasterVerificationGasLimit,
    paymasterPostOpGasLimit,
  };
}

/** Validates the `userOperation` field of a `/v1/sign/userop` request — the
 * PACKED EntryPoint v0.7 shape, `paymasterAndData` included (the account
 * signs the finished op, sponsorship and all). Same flat-400 philosophy as
 * `parseUserOperation` above; `signature` is deliberately not accepted —
 * producing it is this route's whole job. */
function parsePackedUserOperation(raw: unknown): PackedUserOperationV07 | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const body = raw as Record<string, unknown>;

  const sender = typeof body.sender === "string" && ADDRESS_RE.test(body.sender) ? body.sender : undefined;
  const initCode = typeof body.initCode === "string" && HEX_BYTES_RE.test(body.initCode) ? body.initCode : undefined;
  const callData = typeof body.callData === "string" && HEX_BYTES_RE.test(body.callData) ? body.callData : undefined;
  const paymasterAndData =
    typeof body.paymasterAndData === "string" && HEX_BYTES_RE.test(body.paymasterAndData)
      ? body.paymasterAndData
      : undefined;
  const accountGasLimits =
    typeof body.accountGasLimits === "string" && BYTES32_RE.test(body.accountGasLimits)
      ? body.accountGasLimits
      : undefined;
  const gasFees = typeof body.gasFees === "string" && BYTES32_RE.test(body.gasFees) ? body.gasFees : undefined;
  const nonce = parseBigIntField(body.nonce);
  const preVerificationGas = parseBigIntField(body.preVerificationGas);

  if (
    sender === undefined ||
    initCode === undefined ||
    callData === undefined ||
    paymasterAndData === undefined ||
    accountGasLimits === undefined ||
    gasFees === undefined ||
    nonce === undefined ||
    preVerificationGas === undefined
  ) {
    return undefined;
  }

  return {
    sender: sender as `0x${string}`,
    nonce,
    initCode: initCode as `0x${string}`,
    callData: callData as `0x${string}`,
    accountGasLimits: accountGasLimits as `0x${string}`,
    preVerificationGas,
    gasFees: gasFees as `0x${string}`,
    paymasterAndData: paymasterAndData as `0x${string}`,
  };
}

export function createSignerServer(opts: SignerServerOpts): Server {
  const { vault, policy, audit, verifier, sponsorship, operator } = opts;
  const events: EventSink = opts.events ?? new NullEventSink();

  return createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      const json = JSON.stringify(body);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(json);
    };

    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";

      // Unauthenticated on purpose: a liveness probe should never need a token.
      if (method === "GET" && url.pathname === "/health") {
        return send(200, { ok: true });
      }

      // ---- Operator surface: its own bearer token, NOT the OIDC path
      // below. 404-closed when unconfigured; the HTML shell carries no
      // data or secrets (the page authenticates client-side against the
      // JSON endpoints), so serving it needs no token.
      if (url.pathname === "/operator" || url.pathname.startsWith("/v1/operator/")) {
        if (!operator) {
          return send(404, { error: "not found", code: "NOT_FOUND" });
        }
        if (method === "GET" && url.pathname === "/operator") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(operatorHtml());
          return;
        }
        if (!verifyOperatorToken(req.headers.authorization, operator.token)) {
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        if (method === "GET" && url.pathname === "/v1/operator/metrics") {
          const daysRaw = Number(url.searchParams.get("days") ?? 30);
          const days = Number.isFinite(daysRaw) ? daysRaw : 30;
          return send(200, aggregateUsage(await operator.readEvents(), { days }));
        }
        if (method === "GET" && url.pathname === "/v1/operator/config") {
          // Infrastructure addresses only — chain constants an operator
          // needs, never a member's address and never a secret value.
          return send(200, {
            accountConfig: vault.accountConfig,
            sponsorship: sponsorship
              ? {
                  paymasters: Object.fromEntries(sponsorship.paymasters),
                  maxVoucherWei: sponsorship.maxVoucherWei.toString(),
                  paymasterVerificationGasLimit: sponsorship.paymasterVerificationGasLimit.toString(),
                  paymasterPostOpGasLimit: sponsorship.paymasterPostOpGasLimit.toString(),
                  budgets: operator.budgets ?? [],
                }
              : null,
          });
        }
        return send(404, { error: "not found", code: "NOT_FOUND" });
      }

      const route = `${method} ${url.pathname}`;
      const token = bearerToken(req);
      const verified: VerifiedToken | null = token ? await verifier.verify(token) : null;

      // One place records every outcome on the routes below, so no branch can
      // forget to — the audit sink is the compliance record, not a nice-to-have.
      const record = (action: string, allowed: boolean, reason?: string, meta?: Record<string, unknown>) =>
        audit.record({
          at: new Date().toISOString(),
          subject: verified?.subject ?? "anonymous",
          action,
          allowed,
          ...(reason ? { reason } : {}),
          meta: { route, ...meta },
        });

      // Usage metering is bookkeeping, never a gate: by the time any call
      // site below reaches this, the underlying action (account created,
      // message signed, voucher issued and budget reserved) has already
      // succeeded and the client is about to receive it. A throwing event
      // sink (disk full, bad path, permission error) must not turn that
      // into a 500 — worst case for `/v1/sponsor`, it would cost a member a
      // real, already-signed voucher and an already-consumed gas-budget
      // reservation for a request the caller is told failed. Caught and
      // logged here, in the one place every route calls through, so no
      // future call site can forget to guard it. (The audit sink above does
      // not get this treatment — that is a pre-existing, separate concern;
      // see the Task 7 report.)
      const recordEvent = async (e: UsageEvent): Promise<void> => {
        try {
          await events.record(e);
        } catch (error) {
          console.error(`[signer] failed to record usage event (kind=${e.kind}, subject=${e.subject}):`, error);
        }
      };

      if (method === "POST" && url.pathname === "/v1/accounts") {
        if (!verified) {
          await record("accounts.create", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        const decision = policy.check(verified.subject, verified.cls, "create");
        if (!decision.allow) {
          await record("accounts.create", false, decision.reason);
          return send(403, { error: decision.reason ?? "denied", code: policyErrorCode(decision) });
        }
        const result = await vault.createAccount(verified.subject);
        // The member's Nostr identity, derived from the same key that backs their wallet.
        // Deterministic (RFC-6979), so it is recomputed rather than stored — nothing to keep
        // in sync, and nothing extra to lose. The secret key never leaves this scope.
        //
        // Signed directly through `vault.signMessage` rather than the `/v1/sign/message`
        // route/policy path: this derivation is part of the create action the caller was
        // already authorized for, not a separate signing request — routing it through
        // policy would double up the rate-limit check for no reason, and recording it as
        // `message.signed` (below) would double-charge every new member against their
        // rate class and inflate the usage figures the event sink exists to report.
        const nostrSignature = await vault.signMessage(verified.subject, NOSTR_KEY_DERIVATION_MESSAGE);
        const { publicKey, npub } = deriveNostrIdentity(nostrSignature);
        await record("accounts.create", true);
        // Only a NEW account moves the wallets-created counter — a repeat
        // call for a subject that already has one (`created: false`) is
        // idempotent and must not inflate the figure a dashboard reports.
        if (result.created) {
          await recordEvent({ at: new Date().toISOString(), kind: "account.created", subject: verified.subject });
        }
        // `nostrPublicKey` (hex) and `npub` (bech32) only — `deriveNostrIdentity`'s
        // `secretKey` is deliberately dropped right here, same rule as
        // `NodeAccount.nostrIdentity()` in `@ortis-protocol/accounts`. It must never reach a
        // response body, a log line, or an audit record.
        // `accountConfig` and the ready-made `initCode` ride along so a
        // client can deploy-on-first-op and build userOps without a second
        // round trip — all public chain constants, no secrets. The signer,
        // not the SDK, encodes the factory call: these bytes determine the
        // account's ADDRESS, so exactly one implementation must exist.
        return send(200, {
          ...result,
          npub,
          nostrPublicKey: publicKey,
          accountConfig: vault.accountConfig,
          initCode: kernelInitCode(result.address, vault.accountConfig),
        });
      }

      if (method === "GET" && url.pathname === "/v1/accounts/me") {
        if (!verified) {
          await record("accounts.me", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        const address = await vault.getAddress(verified.subject);
        if (!address) {
          await record("accounts.me", false, "no account");
          return send(404, { error: "no account", code: "NOT_FOUND" });
        }
        const smartAccountAddress = await vault.getSmartAccountAddress(verified.subject);
        await record("accounts.me", true);
        return send(200, {
          address,
          smartAccountAddress,
          accountConfig: vault.accountConfig,
          initCode: kernelInitCode(address, vault.accountConfig),
        });
      }

      if (method === "POST" && url.pathname === "/v1/sign/message") {
        if (!verified) {
          await record("sign", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        const decision = policy.check(verified.subject, verified.cls, "sign");
        if (!decision.allow) {
          await record("sign", false, decision.reason);
          return send(403, { error: decision.reason ?? "denied", code: policyErrorCode(decision) });
        }
        const address = await vault.getAddress(verified.subject);
        if (!address) {
          await record("sign", false, "no account");
          return send(404, { error: "no account", code: "NOT_FOUND" });
        }
        const body = await readJsonBody(req);
        const message = typeof body?.message === "string" ? body.message : undefined;
        if (message === undefined) {
          await record("sign", false, "message is required");
          return send(400, { error: "message is required" });
        }
        const signature = await vault.signMessage(verified.subject, message);
        // The audit trail proves *that* a message was signed, never *what* it
        // said — a hash lets an investigation confirm "this exact message"
        // without the log itself becoming something worth stealing.
        await record("sign", true, undefined, { messageSha256: sha256Hex(message) });
        await recordEvent({ at: new Date().toISOString(), kind: "message.signed", subject: verified.subject });
        return send(200, { signature });
      }

      if (method === "POST" && url.pathname === "/v1/sign/userop") {
        if (!verified) {
          await record("sign.userop", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        const decision = policy.check(verified.subject, verified.cls, "sign");
        if (!decision.allow) {
          await record("sign.userop", false, decision.reason);
          return send(403, { error: decision.reason ?? "denied", code: policyErrorCode(decision) });
        }
        const smartAccountAddress = await vault.getSmartAccountAddress(verified.subject);
        if (!smartAccountAddress) {
          await record("sign.userop", false, "no account");
          return send(404, { error: "no account", code: "NOT_FOUND" });
        }
        const body = await readJsonBody(req);
        const chainId =
          typeof body?.chainId === "number" && Number.isInteger(body.chainId) ? body.chainId : undefined;
        if (chainId === undefined) {
          await record("sign.userop", false, "chainId (number) is required");
          return send(400, { error: "chainId (number) is required" });
        }
        const packedOp = parsePackedUserOperation(body?.userOperation);
        if (packedOp === undefined) {
          await record("sign.userop", false, "userOperation is required and must be well-formed");
          return send(400, { error: "userOperation is required and must be well-formed" });
        }
        // The on-chain actor is the subject's smart account, and ONLY it —
        // the vault EOA is not a valid 4337 sender (no code), and any other
        // address would mean signing someone else's operation.
        if (packedOp.sender.toLowerCase() !== smartAccountAddress.toLowerCase()) {
          await record("sign.userop", false, "userOperation.sender does not match the authenticated subject's smart account");
          return send(403, {
            error: "userOperation.sender does not match the authenticated subject's smart account",
            code: "FORBIDDEN_POLICY",
          });
        }
        // The hash is ALWAYS recomputed here from the full userOperation —
        // never accepted from the client. A signer that signs digests it did
        // not derive itself is a blind signing oracle; recomputing binds the
        // signature to a structure this policy check actually saw.
        const userOpHash = userOpHashV07(packedOp, vault.accountConfig.entryPoint, chainId);
        const signature = await vault.signDigest(verified.subject, userOpHash);
        // The userOpHash is public the moment the op is submitted on-chain —
        // recording it verbatim (unlike message contents) links the audit
        // row to the on-chain operation, which is exactly what an
        // investigation needs.
        await record("sign.userop", true, undefined, { chainId, sender: packedOp.sender, userOpHash });
        await recordEvent({ at: new Date().toISOString(), kind: "userop.signed", subject: verified.subject, chainId });
        return send(200, { signature, userOpHash });
      }

      if (method === "POST" && url.pathname === "/v1/export") {
        if (!verified) {
          await record("export", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }
        if (!verified.stepUp) {
          await record("export", false, "step-up required");
          return send(403, { error: "step-up required", code: "STEP_UP_REQUIRED" });
        }
        const decision = policy.check(verified.subject, verified.cls, "export");
        if (!decision.allow) {
          await record("export", false, decision.reason);
          return send(403, { error: decision.reason ?? "denied", code: policyErrorCode(decision) });
        }
        const address = await vault.getAddress(verified.subject);
        if (!address) {
          await record("export", false, "no account");
          return send(404, { error: "no account", code: "NOT_FOUND" });
        }
        const privateKey = await vault.exportKey(verified.subject);
        await record("export", true);
        return send(200, { privateKey });
      }

      if (method === "POST" && url.pathname === "/v1/sponsor") {
        // No SIGNER_BUDGETS configured on this node at all: behave exactly
        // like any other route this deployment doesn't serve, rather than
        // authenticating/policy-checking/signing a voucher with no budget
        // behind it. (A budgeted chain with no configured paymaster is a
        // narrower, chainId-specific case of the same 404 — checked further
        // down, once `chainId` is known.)
        if (!sponsorship) {
          return send(404, { error: "not found", code: "NOT_FOUND" });
        }

        if (!verified) {
          await record("sponsor", false, "unauthorized");
          return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
        }

        const decision = policy.check(verified.subject, verified.cls, "sponsor");
        if (!decision.allow) {
          await record("sponsor", false, decision.reason);
          return send(403, { error: decision.reason ?? "denied", code: policyErrorCode(decision) });
        }

        const body = await readJsonBody(req);
        const chainId =
          typeof body?.chainId === "number" && Number.isInteger(body.chainId) ? body.chainId : undefined;
        if (chainId === undefined) {
          await record("sponsor", false, "chainId (number) is required");
          return send(400, { error: "chainId (number) is required" });
        }

        const { ledger, signer, maxVoucherWei, paymasters, paymasterVerificationGasLimit, paymasterPostOpGasLimit } =
          sponsorship;

        // A chain the ledger HAS a budget entry for but that has no
        // configured paymaster address is a config gap, not "not sponsored
        // right now" — answer 404, distinct from `BUDGET_EXHAUSTED`, so an
        // operator/caller can tell "wire up a paymaster" apart from "wait
        // for tomorrow's budget." A chain the ledger has NO budget for at
        // all skips this check entirely and falls through to
        // `ledger.tryReserve` below, which already denies it (`"chain not
        // budgeted"`, `403 BUDGET_EXHAUSTED`) — checking `paymasters` first
        // for an unbudgeted chain would misreport a budget problem as a
        // paymaster problem.
        const paymaster = paymasters.get(chainId);
        if (ledger.hasChain(chainId) && !paymaster) {
          await record("sponsor", false, `no paymaster configured for chain ${chainId}`, { chainId });
          return send(404, { error: `no paymaster configured for chain ${chainId}`, code: "NOT_FOUND" });
        }

        // The userOp IS the request now (vouchers v2) — there is no
        // account-only shape any more. `parseUserOperation` returns
        // `undefined` on any missing/malformed field (the two paymaster gas
        // limits are the exception: omitted is fine, see its doc comment).
        const parsedUserOp = parseUserOperation(body?.userOperation);
        if (parsedUserOp === undefined) {
          await record("sponsor", false, "userOperation is required and must be well-formed");
          return send(400, { error: "userOperation is required and must be well-formed" });
        }

        // Resolve the two paymaster gas limits to concrete values BEFORE
        // this userOp is ever hashed or costed — `hashStableFields` and
        // `requiredPrefund` need real `bigint`s, and whichever value is used
        // here (client-supplied or the node's configured default) is what
        // gets echoed back in the response below, so the client rebuilds its
        // userOp with exactly what was quoted.
        const resolvedPaymasterVerificationGasLimit =
          parsedUserOp.paymasterVerificationGasLimit ?? paymasterVerificationGasLimit;
        const resolvedPaymasterPostOpGasLimit = parsedUserOp.paymasterPostOpGasLimit ?? paymasterPostOpGasLimit;
        const userOp: UserOperationV07 = {
          ...parsedUserOp,
          paymasterVerificationGasLimit: resolvedPaymasterVerificationGasLimit,
          paymasterPostOpGasLimit: resolvedPaymasterPostOpGasLimit,
        };

        // Bound to the authenticated subject's own SMART ACCOUNT — the
        // ERC-4337 sender is the Kernel account, never the vault EOA (an
        // EOA sender has no code and every real EntryPoint rejects it; this
        // was blocker C-1). Without this bind, any authenticated member
        // could request a sponsorship voucher for an arbitrary third-party
        // userOp.
        const ownAddress = await vault.getSmartAccountAddress(verified.subject);
        if (!ownAddress) {
          await record("sponsor", false, "no account");
          return send(404, { error: "no account", code: "NOT_FOUND" });
        }
        if (userOp.sender.toLowerCase() !== ownAddress.toLowerCase()) {
          await record("sponsor", false, "userOperation.sender does not match the authenticated subject's smart account");
          return send(403, {
            error: "userOperation.sender does not match the authenticated subject's smart account",
            code: "FORBIDDEN_POLICY",
          });
        }

        // The real cost this userOp could burn (vouchers v2) — not a flat
        // per-voucher constant, and computed AFTER the gas-limit defaults
        // above are folded in, so the reservation matches what is actually
        // signed. `maxVoucherWei` is still enforced as a per-request
        // ceiling: a userOp this expensive is refused before the ledger is
        // ever touched, regardless of remaining daily budget.
        const costWei = requiredPrefund(userOp);
        const auditMeta = (allowed: boolean) => ({ chainId, sender: userOp.sender, costWei: costWei.toString(), allowed });
        if (costWei > maxVoucherWei) {
          await record("sponsor", false, "requiredPrefund exceeds the per-request ceiling", auditMeta(false));
          return send(403, { error: "requiredPrefund exceeds the per-request ceiling", code: "BUDGET_EXHAUSTED" });
        }

        // Pessimistic reservation: booked the moment the call is allowed,
        // before the voucher is ever spent on-chain. See budget.ts's module
        // comment — settlement reconciliation is a later tranche. Passing
        // `subject` also enforces the per-subject daily share (I1 fix) —
        // without it, one subject could reserve a chain's entire daily cap
        // alone.
        const reservation = await ledger.tryReserve(chainId, costWei, verified.subject);
        if (!reservation.ok) {
          await record("sponsor", false, reservation.reason, auditMeta(false));
          return send(403, { error: reservation.reason ?? "budget exhausted", code: "BUDGET_EXHAUSTED" });
        }

        // `paymaster` is guaranteed defined here: either the chain wasn't
        // budgeted (and `tryReserve` above already returned) or it was
        // budgeted AND the "no paymaster for a budgeted chain" check earlier
        // already returned when `paymaster` was undefined.
        const nowSec = Math.floor(Date.now() / 1000);
        const voucher: SponsorshipVoucher = {
          userOpHash: hashStableFields(userOp),
          subjectHash: hashSubject(verified.subject),
          maxCostWei: costWei,
          validAfter: nowSec - 60,
          validUntil: nowSec + 600,
          nonce: `0x${randomBytes(32).toString("hex")}` as `0x${string}`,
        };
        const signature = await signer.sign(voucher, { chainId, paymaster: paymaster! });
        const paymasterAndData = encodePaymasterAndData({
          paymaster: paymaster!,
          paymasterVerificationGasLimit: userOp.paymasterVerificationGasLimit,
          paymasterPostOpGasLimit: userOp.paymasterPostOpGasLimit,
          voucher,
          signature,
        });

        // Audit the decision, never the signature — same principle as
        // "sign" recording a message's sha256, not its content.
        await record("sponsor", true, undefined, auditMeta(true));
        await recordEvent({
          at: new Date().toISOString(),
          kind: "userop.sponsored",
          subject: verified.subject,
          chainId,
        });

        return send(200, {
          paymasterAndData,
          paymaster,
          // Echoed back so the client rebuilds its userOp with exactly what
          // was quoted — see `SignerServerOpts.sponsorship.paymasterPostOpGasLimit`'s
          // doc comment for why a mismatch here silently invalidates the
          // signature. Strings for the same JSON-safety reason as
          // `voucher.maxCostWei` below.
          paymasterVerificationGasLimit: userOp.paymasterVerificationGasLimit.toString(),
          paymasterPostOpGasLimit: userOp.paymasterPostOpGasLimit.toString(),
          voucher: {
            userOpHash: voucher.userOpHash,
            subjectHash: voucher.subjectHash,
            // JSON-safe: bigint doesn't survive JSON.stringify.
            maxCostWei: voucher.maxCostWei.toString(),
            validAfter: voucher.validAfter,
            validUntil: voucher.validUntil,
            nonce: voucher.nonce,
          },
          signature,
          signer: signer.address,
          validAfter: voucher.validAfter,
          validUntil: voucher.validUntil,
        });
      }

      send(404, { error: "not found", code: "NOT_FOUND" });
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return send(413, { error: "payload too large", code: "PAYLOAD_TOO_LARGE" });
      }
      // Never leak vault/crypto internals to a caller — the audit sink (via
      // process logs) is where the detail belongs, not the response body.
      console.error("[signer] request failed:", error);
      send(500, { error: "request failed", code: "INTERNAL" });
    }
  }
}
