/**
 * Pure environment-resolution helpers for `cli.ts`, split into their own
 * module so they can be unit-tested without importing `cli.ts` itself —
 * that file calls `main()` unconditionally at load time (and `main()` calls
 * `process.exit` on missing config), so it cannot be `import`ed from a test
 * process without side effects.
 */
import { dirname, join } from "node:path";
import type { ChainBudget } from "./budget.js";
import { KERNEL_DEFAULTS, type KernelAccountConfig } from "./kernel.js";

/** Where the kill switch is checked. `SIGNER_KILL_SWITCH_PATH` if set,
 * otherwise a file named `KILL_SWITCH` next to the key-store state file.
 *
 * A FILE, not an env var, is the mechanism on purpose: env vars are baked in
 * at container start, so pulling one would need a redeploy — exactly the
 * delay an incident does not have. The file's presence is checked fresh on
 * every `policy.check()` call (see `cli.ts`), so an operator can halt
 * signing on a live node with `touch` (or a `docker compose exec` one-liner)
 * and lift it again with `rm`, no restart either way. */
export function resolveKillSwitchPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SIGNER_KILL_SWITCH_PATH) return env.SIGNER_KILL_SWITCH_PATH;
  return besideStatePath(env, "KILL_SWITCH");
}

/** Where the durable audit trail is appended. `SIGNER_AUDIT_PATH` if set,
 * otherwise a file next to the key-store state file — so a freshly rendered
 * node gets a durable audit trail with zero extra configuration, in the same
 * volume the state file already lives in. */
export function resolveAuditPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SIGNER_AUDIT_PATH) return env.SIGNER_AUDIT_PATH;
  return besideStatePath(env, "signer-audit.jsonl");
}

/** Where countable usage events are appended. `SIGNER_EVENTS_PATH` if set, otherwise a file
 * next to the key-store state file — same reasoning as `resolveAuditPath`: a freshly rendered
 * node gets a durable usage record with zero extra configuration, in the volume the state file
 * already lives in. */
export function resolveEventsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SIGNER_EVENTS_PATH) return env.SIGNER_EVENTS_PATH;
  return besideStatePath(env, "signer-events.jsonl");
}

/**
 * `OIDC_AUDIENCE` is required whenever `OIDC_ISSUER` is set. Without it, `OidcTokenVerifier`
 * (auth.ts) passes `audience: undefined` into `jwtVerify`, which then checks only `iss` — so
 * the signer accepts ANY token the keystone signs, including the ID tokens minted for entirely
 * different relying parties (Nextcloud, Matrix). A relying party could then create and sign
 * with any logged-in member's EOA. Returns `undefined` (no check needed) only when
 * `OIDC_ISSUER` itself is unset — that's the `SIGNER_DEV_TOKENS` dev/test path, which must
 * keep working unchanged. Throws (caller decides how to fail — cli.ts exits 2, same shape as
 * the neither-issuer-nor-dev-tokens refusal it already has) rather than silently defaulting to
 * no audience check, which is exactly the bug this closes.
 */
export function resolveAudience(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!env.OIDC_ISSUER) return undefined;
  const audience = env.OIDC_AUDIENCE?.trim();
  if (!audience) {
    throw new Error(
      "refusing to start — OIDC_ISSUER is set but OIDC_AUDIENCE is not; without it the signer verifies " +
        "only the token's issuer and accepts ANY token that issuer signs, including ID tokens minted for " +
        "other relying parties (Nextcloud, Matrix) — set OIDC_AUDIENCE to the signer's own public URL",
    );
  }
  return audience;
}

function besideStatePath(env: NodeJS.ProcessEnv, filename: string): string {
  const statePath = env.SIGNER_STATE_PATH ?? "./signer-state.json";
  return join(dirname(statePath), filename);
}

/** Where per-chain sponsorship budget state persists (`BudgetLedger`'s
 * `FileBudgetStore`). `SIGNER_BUDGET_STATE_PATH` if set, otherwise a file
 * next to the key-store state file — same reasoning as `resolveAuditPath`/
 * `resolveKillSwitchPath` above: a freshly rendered node gets durable budget
 * state with zero extra configuration, in the same volume the state file
 * already lives in. */
export function resolveBudgetStatePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SIGNER_BUDGET_STATE_PATH) return env.SIGNER_BUDGET_STATE_PATH;
  return besideStatePath(env, "signer-budgets.json");
}

/** Default per-voucher cap: 0.03 native token, in wei — used when
 * `SIGNER_MAX_VOUCHER_WEI` is unset. Exported so the README and tests can
 * assert against the same literal rather than a copy of it. */
export const DEFAULT_MAX_VOUCHER_WEI = "30000000000000000";

/** `SIGNER_MAX_VOUCHER_WEI` as a bigint, defaulting to
 * `DEFAULT_MAX_VOUCHER_WEI`. Throws (caller decides how to fail — cli.ts
 * exits 2) if set to anything other than a non-negative integer string. */
export function resolveMaxVoucherWei(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIGNER_MAX_VOUCHER_WEI ?? DEFAULT_MAX_VOUCHER_WEI;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`SIGNER_MAX_VOUCHER_WEI must be a non-negative integer string (wei), got: ${JSON.stringify(raw)}`);
  }
  return BigInt(raw);
}

/**
 * Parses `SIGNER_BUDGETS` — a JSON array of `{ chainId: number, dailyCapWei:
 * string }` — into `ChainBudget[]`. Returns `undefined` when the env var is
 * unset: that's the feature-disabled case `/v1/sponsor` (api.ts) answers 404
 * for, not an error. Throws on anything present but malformed, so a
 * misconfigured node fails loudly at boot (cli.ts exits 2) instead of
 * silently running with no budgets or a bad cap.
 */
export function parseBudgets(env: NodeJS.ProcessEnv = process.env): ChainBudget[] | undefined {
  const raw = env.SIGNER_BUDGETS;
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SIGNER_BUDGETS is not valid JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new Error("SIGNER_BUDGETS must be a JSON array of { chainId, dailyCapWei }");
  }

  return parsed.map((entry, i) => {
    const e = entry as { chainId?: unknown; dailyCapWei?: unknown; perSubjectDailyCapWei?: unknown } | null;
    if (typeof e?.chainId !== "number" || !Number.isInteger(e.chainId)) {
      throw new Error(`SIGNER_BUDGETS[${i}].chainId must be an integer`);
    }
    if (typeof e?.dailyCapWei !== "string" || !/^[0-9]+$/.test(e.dailyCapWei)) {
      throw new Error(`SIGNER_BUDGETS[${i}].dailyCapWei must be a non-negative integer string (wei)`);
    }
    // Optional (I1): the per-subject share of this chain's cap. Omitted ->
    // BudgetLedger's own default (dailyCapWei / 5) applies — see budget.ts.
    if (
      e.perSubjectDailyCapWei !== undefined &&
      (typeof e.perSubjectDailyCapWei !== "string" || !/^[0-9]+$/.test(e.perSubjectDailyCapWei))
    ) {
      throw new Error(`SIGNER_BUDGETS[${i}].perSubjectDailyCapWei must be a non-negative integer string (wei) when present`);
    }
    return {
      chainId: e.chainId,
      dailyCapWei: BigInt(e.dailyCapWei),
      ...(e.perSubjectDailyCapWei !== undefined ? { perSubjectDailyCapWei: BigInt(e.perSubjectDailyCapWei) } : {}),
    };
  });
}

const CHAIN_ID_KEY_RE = /^[0-9]+$/;
const PAYMASTER_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Parses `SIGNER_PAYMASTERS` — a JSON object of `{ "<chainId>": "0x..." }` —
 * into a `chainId -> paymaster address` map. This is the manifest's
 * `authBridge.paymaster` field (`packages/protocol/src/manifest.ts`),
 * rendered onto the signer service verbatim by `netizen render`
 * (`packages/cli/src/render.ts`); this function is the consuming side Task 3
 * adds.
 *
 * Returns `undefined` when the env var is unset — a node with `SIGNER_BUDGETS`
 * but no `SIGNER_PAYMASTERS` at all still boots (cli.ts) and simply 404s
 * every chain's sponsorship until an address is added, same as any single
 * chain missing from an otherwise-populated map. Throws on anything present
 * but malformed (bad JSON, a non-numeric chainId key, a value that isn't a
 * `0x`-address) so a typo'd manifest fails loudly at boot rather than
 * quietly signing vouchers for `undefined`.
 */
export function parsePaymasters(env: NodeJS.ProcessEnv = process.env): Map<number, `0x${string}`> | undefined {
  const raw = env.SIGNER_PAYMASTERS;
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SIGNER_PAYMASTERS is not valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error('SIGNER_PAYMASTERS must be a JSON object of { "<chainId>": "0x..." }');
  }

  const result = new Map<number, `0x${string}`>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!CHAIN_ID_KEY_RE.test(key)) {
      throw new Error(`SIGNER_PAYMASTERS key ${JSON.stringify(key)} must be a numeric chainId string`);
    }
    if (typeof value !== "string" || !PAYMASTER_ADDRESS_RE.test(value)) {
      throw new Error(`SIGNER_PAYMASTERS["${key}"] must be a 0x-prefixed 20-byte address`);
    }
    result.set(Number(key), value as `0x${string}`);
  }
  return result;
}

/** Default `paymasterVerificationGasLimit` applied when a `/v1/sponsor`
 * caller omits it — used when `SIGNER_PAYMASTER_VERIFICATION_GAS` is unset.
 * Exported so the README and tests assert against the same literal. */
export const DEFAULT_PAYMASTER_VERIFICATION_GAS = "80000";

/** Default `paymasterPostOpGasLimit`, same reasoning as above — used when
 * `SIGNER_PAYMASTER_POSTOP_GAS` is unset. */
export const DEFAULT_PAYMASTER_POSTOP_GAS = "50000";

/**
 * `SIGNER_PAYMASTER_VERIFICATION_GAS` as a bigint, defaulting to
 * `DEFAULT_PAYMASTER_VERIFICATION_GAS`. Throws on anything other than a
 * non-negative integer string, same failure shape as `resolveMaxVoucherWei`
 * (cli.ts exits 2).
 *
 * This value only matters when a `/v1/sponsor` caller omits
 * `userOperation.paymasterVerificationGasLimit` — api.ts then applies it AND
 * echoes it back in the response, because these two gas-limit fields are
 * covered by the EIP-712 signature: a client that rebuilds its userOp with
 * different values than what it was quoted silently invalidates the
 * signature it just received.
 */
export function resolvePaymasterVerificationGas(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIGNER_PAYMASTER_VERIFICATION_GAS ?? DEFAULT_PAYMASTER_VERIFICATION_GAS;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(
      `SIGNER_PAYMASTER_VERIFICATION_GAS must be a non-negative integer string, got: ${JSON.stringify(raw)}`,
    );
  }
  return BigInt(raw);
}

/** `SIGNER_PAYMASTER_POSTOP_GAS` as a bigint, defaulting to
 * `DEFAULT_PAYMASTER_POSTOP_GAS`. Same echo-back reasoning as
 * `resolvePaymasterVerificationGas` above. */
export function resolvePaymasterPostOpGas(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIGNER_PAYMASTER_POSTOP_GAS ?? DEFAULT_PAYMASTER_POSTOP_GAS;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`SIGNER_PAYMASTER_POSTOP_GAS must be a non-negative integer string, got: ${JSON.stringify(raw)}`);
  }
  return BigInt(raw);
}

const ACCOUNT_ADDRESS_ENV = [
  ["SIGNER_ACCOUNT_FACTORY", "factory"],
  ["SIGNER_ACCOUNT_IMPLEMENTATION", "implementation"],
  ["SIGNER_ACCOUNT_VALIDATOR", "validator"],
  ["SIGNER_ENTRYPOINT", "entryPoint"],
] as const;

/**
 * The Kernel account-derivation config, defaulting every field to the
 * bake-off pins (`KERNEL_DEFAULTS`) so a bare manifest works out of the box,
 * overridable per node for sovereign deployments that run their own
 * contracts. A value that is SET but malformed throws — including
 * whitespace-only, which must not silently mean "unset" (the
 * SIGNER_RESOURCE_URL lesson): every one of these five values changes every
 * member's account ADDRESS, so a typo has to stop the boot, not quietly
 * derive a different address set.
 */
export function resolveAccountConfig(env: NodeJS.ProcessEnv = process.env): KernelAccountConfig {
  const config: KernelAccountConfig = { ...KERNEL_DEFAULTS };
  for (const [envName, field] of ACCOUNT_ADDRESS_ENV) {
    const raw = env[envName];
    if (raw === undefined) continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      throw new Error(`${envName} must be a 0x-prefixed 20-byte address, got: ${JSON.stringify(raw)}`);
    }
    config[field] = raw as `0x${string}`;
  }
  const salt = env.SIGNER_ACCOUNT_SALT;
  if (salt !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) {
      throw new Error(`SIGNER_ACCOUNT_SALT must be a 0x-prefixed 32-byte hex string, got: ${JSON.stringify(salt)}`);
    }
    config.salt = salt as `0x${string}`;
  }
  return config;
}
