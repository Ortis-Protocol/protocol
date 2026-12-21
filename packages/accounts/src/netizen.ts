/**
 * The "netizen" provider adapter: a thin fetch wrapper around the node
 * signer's HTTP surface (`@ortis-protocol/signer`'s `createSignerServer`).
 *
 * No state beyond `address` and the caller's `token` — everything else
 * (which endpoint, which HTTP verb) lives in these closures, not on the
 * returned object.
 */
import { NOSTR_KEY_DERIVATION_MESSAGE, deriveNostrIdentity } from "@ortis-protocol/nostr";
import type { UserOperationV07 } from "@ortis-protocol/signer";
import {
  BudgetExhaustedError,
  NeedsStepUpError,
  RateLimitedError,
  type AccountConfig,
  type ChainRailConfig,
  type NodeAccount,
  type SponsorshipResult,
} from "./adapter.js";
import { BundlerClient, type UserOperationReceipt } from "./bundler.js";
import { ChainReader } from "./chain.js";
import {
  DUMMY_SIGNATURE,
  encodeExecute,
  packHiLo,
  stubPaymasterAndData,
  toRpcUserOperation,
  type Call,
  type PackedUserOperation,
} from "./userop.js";

export interface CreateNetizenAccountOpts {
  /** Base URL of the node's signer service (`identity.authBridge.signer.url`). */
  signerUrl: string;
  /** Bearer token identifying the caller to the signer. */
  token: string;
  /** Per-chain rails (RPC + bundler + optional paymaster) for the gasless
   * pipeline. A chain absent here makes `sendUserOperation`/`isDeployed`
   * throw for that chainId; signing and sponsorship (which only need the
   * signer) work without it. */
  chains?: Record<number, ChainRailConfig>;
  /** Override for tests / non-global-fetch runtimes. Defaults to the ambient `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * The shape `@ortis-protocol/signer`'s `createSignerServer` puts on every
 * non-2xx body: `{ error, code }`. Read structurally here rather than by
 * importing `ErrorCode` from `@ortis-protocol/signer` — that package is a
 * devDependency of this one (test-only), not something a published
 * `@ortis-protocol/accounts` should require its consumers to install.
 */
interface ErrorBody {
  error?: unknown;
  code?: unknown;
}

interface ParsedError {
  /** The signer's machine code, e.g. `"STEP_UP_REQUIRED"` — `undefined` if
   * the body wasn't JSON, or predates this field. */
  code?: string;
  /** The signer's human-readable reason, or `HTTP <status>` as a fallback. */
  message: string;
}

async function parseErrorBody(res: Response): Promise<ParsedError> {
  try {
    const body = (await res.json()) as ErrorBody;
    const message = typeof body.error === "string" && body.error.length > 0 ? body.error : `HTTP ${res.status}`;
    const code = typeof body.code === "string" ? body.code : undefined;
    return { code, message };
  } catch {
    // Body wasn't JSON (or was empty) — fall through to the status code.
    return { message: `HTTP ${res.status}` };
  }
}

/**
 * Turns a non-ok signer response into the error a caller should see:
 * `STEP_UP_REQUIRED` -> `NeedsStepUpError`, `RATE_LIMITED` -> `RateLimitedError`,
 * anything else -> a plain `Error` whose message carries both the code (when
 * present) and the signer's own reason, so nothing gets swallowed silently.
 */
function errorFor(action: string, parsed: ParsedError): Error {
  if (parsed.code === "STEP_UP_REQUIRED") return new NeedsStepUpError(parsed.message);
  if (parsed.code === "RATE_LIMITED") return new RateLimitedError(parsed.message);
  if (parsed.code === "BUDGET_EXHAUSTED") return new BudgetExhaustedError(parsed.message);
  const codePrefix = parsed.code ? `${parsed.code}: ` : "";
  return new Error(`failed to ${action}: ${codePrefix}${parsed.message}`);
}

/** `UserOperationV07`'s bigint fields as decimal strings — JSON has no
 * bigint, and the signer's wire contract accepts a decimal or `0x`-prefixed
 * hex string for every bigint field, never a bare JS number (which can
 * already have lost precision by the time `JSON.stringify` gets to it). */
function serializeUserOperation(op: UserOperationV07): Record<string, string> {
  return {
    sender: op.sender,
    nonce: op.nonce.toString(),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: op.preVerificationGas.toString(),
    gasFees: op.gasFees,
    paymasterVerificationGasLimit: op.paymasterVerificationGasLimit.toString(),
    paymasterPostOpGasLimit: op.paymasterPostOpGasLimit.toString(),
  };
}

/** The signer's `POST /v1/sponsor` response shape — see
 * `packages/signer/src/api.ts`'s handler and its README's "Gas sponsorship"
 * section. Bigint-valued fields travel as decimal strings (JSON-safety),
 * unpacked back to `bigint` in `SponsorshipResult` below. */
interface SponsorResponseBody {
  paymasterAndData: `0x${string}`;
  paymaster: `0x${string}`;
  paymasterVerificationGasLimit: string;
  paymasterPostOpGasLimit: string;
  validAfter: number;
  validUntil: number;
}

/**
 * `POST /v1/accounts` (idempotent — the same subject always gets the same
 * address back, and the same `npub`/`nostrPublicKey`, deterministically
 * re-derived every call) then wraps the rest of the signer's API behind
 * `NodeAccount`.
 */
export async function createNetizenAccount(opts: CreateNetizenAccountOpts): Promise<NodeAccount> {
  const { signerUrl, token } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = signerUrl.replace(/\/+$/, "");

  const call = (path: string, init?: RequestInit): Promise<Response> =>
    fetchImpl(`${base}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...init?.headers,
        authorization: `Bearer ${token}`,
      },
    });

  const createRes = await call("/v1/accounts", { method: "POST" });
  if (!createRes.ok) {
    throw errorFor("create account", await parseErrorBody(createRes));
  }
  // The signer derives the Nostr identity in the same act as creating the wallet (Task 9) —
  // `npub`/`nostrPublicKey` are already here, not a second round trip. The secret key is
  // never part of this response; see `packages/signer/src/api.ts`'s `POST /v1/accounts`
  // handler and `nostrIdentity()` below for the on-demand re-derivation path.
  const body = (await createRes.json()) as {
    address: `0x${string}`;
    created: boolean;
    npub?: string;
    nostrPublicKey?: string;
    smartAccountAddress?: `0x${string}`;
    accountConfig?: AccountConfig;
    initCode?: `0x${string}`;
  };
  const { address, npub, nostrPublicKey, smartAccountAddress, accountConfig, initCode } = body;
  // Signer and consuming app deploy separately (this SDK vs. the node's `@ortis-protocol/signer`
  // process), so a version skew is realistic: a newer SDK talking to a not-yet-updated signer
  // would otherwise get `npub === undefined` silently instead of an error, and every caller of
  // `createNetizenAccount` would have to guard against that individually. Fail loudly here,
  // once, with a message that names the likely cause.
  if (typeof npub !== "string" || !npub || typeof nostrPublicKey !== "string" || !nostrPublicKey) {
    throw new Error(
      "signer's POST /v1/accounts response is missing npub/nostrPublicKey — the node's signer likely " +
        "predates the Nostr-identity response (see @ortis-protocol/signer's POST /v1/accounts handler); " +
        "upgrade the node's signer, or pin this SDK to a version that matches it",
    );
  }
  // Same version-skew rule as npub above: a signer that predates Phase B
  // returns no smart-account fields, and silently degrading to EOA-only
  // would surface later as an EntryPoint rejecting every operation.
  if (!smartAccountAddress || !accountConfig || !initCode) {
    throw new Error(
      "signer's POST /v1/accounts response is missing smartAccountAddress/accountConfig/initCode — the " +
        "node's signer predates the Kernel smart-account tranche (Phase B); upgrade the node's signer, " +
        "or pin this SDK to a version that matches it",
    );
  }

  const signMessage = async (message: string): Promise<`0x${string}`> => {
    const res = await call("/v1/sign/message", {
      method: "POST",
      body: JSON.stringify({ message }),
    });
    if (!res.ok) {
      throw errorFor("sign message", await parseErrorBody(res));
    }
    const body = (await res.json()) as { signature: `0x${string}` };
    return body.signature;
  };

  const nostrIdentity = async (): Promise<{ npub: string; publicKeyHex: string }> => {
    const signature = await signMessage(NOSTR_KEY_DERIVATION_MESSAGE);
    const { publicKey, npub } = deriveNostrIdentity(signature);
    // secretKey is intentionally dropped here — it never leaves this call.
    return { npub, publicKeyHex: publicKey };
  };

  const exportKey = async (): Promise<`0x${string}`> => {
    const res = await call("/v1/export", { method: "POST" });
    if (!res.ok) {
      // Branches on the signer's `code`, not the bare HTTP status — a 403
      // can mean "step up required", "rate limited", or a plain policy
      // denial (kill switch, ...), and only the first of those is
      // `NeedsStepUpError`. `errorFor` picks the right one.
      throw errorFor("export key", await parseErrorBody(res));
    }
    const body = (await res.json()) as { privateKey: `0x${string}` };
    return body.privateKey;
  };

  const sponsorUserOperation = async (chainId: number, op: UserOperationV07): Promise<SponsorshipResult> => {
    const res = await call("/v1/sponsor", {
      method: "POST",
      body: JSON.stringify({ chainId, userOperation: serializeUserOperation(op) }),
    });
    if (!res.ok) {
      // `BUDGET_EXHAUSTED` -> `BudgetExhaustedError`; a sender mismatch
      // (`FORBIDDEN_POLICY`) or a `sponsor`-action rate limit both fall out
      // of `errorFor` the same way every other route's denials do.
      throw errorFor("sponsor userOperation", await parseErrorBody(res));
    }
    const body = (await res.json()) as SponsorResponseBody;
    return {
      paymasterAndData: body.paymasterAndData,
      paymaster: body.paymaster,
      // Unpacked back to bigint here — see `SponsorshipResult`'s doc comment:
      // these MUST be used verbatim when the caller rebuilds its userOp.
      paymasterVerificationGasLimit: BigInt(body.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(body.paymasterPostOpGasLimit),
      validAfter: body.validAfter,
      validUntil: body.validUntil,
    };
  };

  // Per-chain rails, constructed lazily and cached — a client configured
  // for three chains but used on one never opens connections to the others.
  const rails = new Map<number, { reader: ChainReader; bundler: BundlerClient; paymaster?: `0x${string}` }>();
  const railFor = (chainId: number) => {
    const cached = rails.get(chainId);
    if (cached) return cached;
    const cfg = opts.chains?.[chainId];
    if (!cfg) {
      throw new Error(
        `chain ${chainId} is not configured — pass chains[${chainId}] with rpcUrl + bundlerUrl to createNetizenAccount`,
      );
    }
    const rail = {
      reader: new ChainReader({
        rpcUrl: cfg.rpcUrl,
        verifiedRpcUrl: cfg.verifiedRpcUrl,
        verifiedReads: cfg.verifiedReads,
        fetchImpl,
      }),
      bundler: new BundlerClient({ bundlerUrl: cfg.bundlerUrl, fetchImpl }),
      paymaster: cfg.paymaster,
    };
    rails.set(chainId, rail);
    return rail;
  };

  const isDeployed = async (chainId: number): Promise<boolean> => {
    const code = await railFor(chainId).reader.getCode(smartAccountAddress);
    return code !== "0x" && code !== "0x0";
  };

  const serializePackedUserOperation = (op: PackedUserOperation): Record<string, string> => ({
    sender: op.sender,
    nonce: op.nonce.toString(),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: op.preVerificationGas.toString(),
    gasFees: op.gasFees,
    paymasterAndData: op.paymasterAndData,
  });

  const signUserOperation = async (
    chainId: number,
    op: PackedUserOperation,
  ): Promise<{ signature: `0x${string}`; userOpHash: `0x${string}` }> => {
    const res = await call("/v1/sign/userop", {
      method: "POST",
      body: JSON.stringify({ chainId, userOperation: serializePackedUserOperation(op) }),
    });
    if (!res.ok) {
      throw errorFor("sign userOperation", await parseErrorBody(res));
    }
    return (await res.json()) as { signature: `0x${string}`; userOpHash: `0x${string}` };
  };

  const sendUserOperation = async (chainId: number, calls: Call[]): Promise<{ userOpHash: `0x${string}` }> => {
    const rail = railFor(chainId);
    const { entryPoint } = accountConfig;
    const callData = encodeExecute(calls);
    const [nonce, deployed, fees] = await Promise.all([
      rail.reader.getEntryPointNonce(entryPoint, smartAccountAddress),
      isDeployed(chainId),
      rail.reader.suggestGasFees(),
    ]);
    const initCodeForOp = deployed ? ("0x" as const) : initCode;
    const gasFees = packHiLo(fees.maxPriorityFeePerGas, fees.maxFeePerGas);

    // Estimate FIRST, with the full-size paymaster stub when this chain is
    // sponsored — the gas fields are voucher-covered, so re-estimating
    // after sponsorship would invalidate the signature (README rule).
    const estimationOp: PackedUserOperation = {
      sender: smartAccountAddress,
      nonce,
      initCode: initCodeForOp,
      callData,
      accountGasLimits: packHiLo(0n, 0n),
      preVerificationGas: 0n,
      gasFees,
      paymasterAndData: rail.paymaster ? stubPaymasterAndData(rail.paymaster) : "0x",
    };
    const estimate = await rail.bundler.estimateUserOperationGas(
      toRpcUserOperation(estimationOp, DUMMY_SIGNATURE),
      entryPoint,
    );
    const accountGasLimits = packHiLo(estimate.verificationGasLimit, estimate.callGasLimit);

    let paymasterAndData: `0x${string}` = "0x";
    if (rail.paymaster) {
      const sponsored = await sponsorUserOperation(chainId, {
        sender: smartAccountAddress,
        nonce,
        initCode: initCodeForOp,
        callData,
        accountGasLimits,
        preVerificationGas: estimate.preVerificationGas,
        gasFees,
        // The bundler's estimates go in; the signer echoes back whatever it
        // actually used (these fields are signature-covered), and the blob
        // it returns already embeds those final values in its header.
        paymasterVerificationGasLimit: estimate.paymasterVerificationGasLimit ?? 0n,
        paymasterPostOpGasLimit: estimate.paymasterPostOpGasLimit ?? 0n,
      });
      paymasterAndData = sponsored.paymasterAndData;
    }

    const finalOp: PackedUserOperation = {
      sender: smartAccountAddress,
      nonce,
      initCode: initCodeForOp,
      callData,
      accountGasLimits,
      preVerificationGas: estimate.preVerificationGas,
      gasFees,
      paymasterAndData,
    };
    const { signature } = await signUserOperation(chainId, finalOp);
    const userOpHash = await rail.bundler.sendUserOperation(toRpcUserOperation(finalOp, signature), entryPoint);
    return { userOpHash };
  };

  const waitForUserOperationReceipt = (
    chainId: number,
    userOpHash: `0x${string}`,
    waitOpts?: { pollMs?: number; timeoutMs?: number },
  ): Promise<UserOperationReceipt> => railFor(chainId).bundler.waitForUserOperationReceipt(userOpHash, waitOpts);

  return {
    address,
    smartAccountAddress,
    accountConfig,
    initCode,
    npub,
    nostrPublicKey,
    signMessage,
    nostrIdentity,
    exportKey,
    sponsorUserOperation,
    isDeployed,
    signUserOperation,
    sendUserOperation,
    waitForUserOperationReceipt,
  };
}
