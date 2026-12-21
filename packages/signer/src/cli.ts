#!/usr/bin/env node
import { existsSync } from "node:fs";
import { createSignerServer, type SignerServerOpts } from "./api.js";
import { OidcTokenVerifier, StaticTokenVerifier, type TokenVerifier } from "./auth.js";
import { FileAuditSink, type AuditSink } from "./audit.js";
import { BudgetLedger, FileBudgetStore } from "./budget.js";
import { FileEventSink, type EventSink } from "./events.js";
import { readJsonlEvents } from "./operator.js";
import { PolicyEngine } from "./policy.js";
import { FileKeyStore, Vault, type KeyStore } from "./vault.js";
import { VoucherSigner } from "./vouchers.js";
import type { IdentityClass } from "./policy.js";
import {
  parseBudgets,
  parsePaymasters,
  resolveAccountConfig,
  resolveAudience,
  resolveAuditPath,
  resolveBudgetStatePath,
  resolveEventsPath,
  resolveKillSwitchPath,
  resolveMaxVoucherWei,
  resolvePaymasterPostOpGas,
  resolvePaymasterVerificationGas,
} from "./cli-env.js";

/**
 * `netizen-signer` — the node's silent-signing service. One admin EOA per
 * member, held here, envelope-encrypted at rest; verified callers get a
 * signature, never the key, except through the explicit (step-up-gated)
 * `/v1/export` — the exit is always on the table, it just is not the default.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`netizen-signer: missing required env var ${name}`);
    process.exit(2);
  }
  return value;
}

const IDENTITY_CLASSES = ["citizen", "agent", "org"] as const;

function isIdentityClass(value: unknown): value is IdentityClass {
  return typeof value === "string" && (IDENTITY_CLASSES as readonly string[]).includes(value);
}

function parseDevTokens(raw: string): Record<string, { subject: string; cls: IdentityClass; stepUp?: boolean }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("netizen-signer: SIGNER_DEV_TOKENS is not valid JSON");
    process.exit(2);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error("netizen-signer: SIGNER_DEV_TOKENS must be a JSON object of token -> { subject, cls }");
    process.exit(2);
  }

  for (const [token, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const e = entry as { subject?: unknown; cls?: unknown } | null;
    if (typeof e?.subject !== "string" || !isIdentityClass(e?.cls)) {
      console.error(
        `netizen-signer: SIGNER_DEV_TOKENS entry for token "${token}" needs a string subject and cls in citizen|agent|org`,
      );
      process.exit(2);
    }
  }

  return parsed as Record<string, { subject: string; cls: IdentityClass; stepUp?: boolean }>;
}

/**
 * `OIDC_ISSUER` is the production path; `SIGNER_DEV_TOKENS` (a JSON map) is
 * the dev/test fallback, used only when `OIDC_ISSUER` is absent. A signer
 * with neither has no way to verify who it is signing for, so it refuses to
 * start rather than come up unauthenticated.
 */
function buildVerifier(): TokenVerifier {
  const issuer = process.env.OIDC_ISSUER;
  if (issuer) {
    let audience: string | undefined;
    try {
      audience = resolveAudience();
    } catch (error) {
      console.error(`netizen-signer: ${(error as Error).message}`);
      process.exit(2);
    }
    return new OidcTokenVerifier({ issuer, audience });
  }

  const devTokensRaw = process.env.SIGNER_DEV_TOKENS;
  if (!devTokensRaw) {
    console.error(
      "netizen-signer: refusing to start — set OIDC_ISSUER (production) or SIGNER_DEV_TOKENS (dev/test JSON map); neither is configured",
    );
    process.exit(2);
  }

  return new StaticTokenVerifier(parseDevTokens(devTokensRaw));
}

/**
 * Postgres-backed storage is a later task. Until then: a `FileKeyStore` JSON
 * file is the default, and a `DATABASE_URL` in the environment is treated as
 * a configuration mistake (someone pointed this at infra that isn't wired up
 * yet) rather than silently falling back and losing durability.
 */
function buildKeyStore(): KeyStore {
  if (process.env.DATABASE_URL) {
    console.error(
      "netizen-signer: DATABASE_URL is set, but the Postgres key store is not implemented yet (a later task) — " +
        "unset DATABASE_URL to run against SIGNER_STATE_PATH instead",
    );
    process.exit(2);
  }
  return new FileKeyStore(process.env.SIGNER_STATE_PATH ?? "./signer-state.json");
}

/**
 * The kill switch is a FILE, checked fresh on every `policy.check()` call —
 * never an env var (baked in at container start, so pulling it would need a
 * redeploy) and never a one-time check at boot (the whole point is that an
 * operator can halt signing on a node that is already running). See
 * `cli-env.ts` and the README's "Kill switch" section for the chosen path
 * and how to flip it.
 */
function buildPolicy(): PolicyEngine {
  const killSwitchPath = resolveKillSwitchPath();
  return new PolicyEngine({ killSwitch: () => existsSync(killSwitchPath) });
}

/**
 * `MemoryAuditSink` is a test double: it loses every event on restart and
 * grows without bound. The running service always gets `FileAuditSink`
 * instead — an append-only JSONL file, durable across restarts, at
 * `SIGNER_AUDIT_PATH` (default alongside `SIGNER_STATE_PATH`; see
 * `cli-env.ts`). A Postgres-backed sink is a later task, same as the key
 * store.
 */
function buildAudit(): AuditSink {
  return new FileAuditSink(resolveAuditPath());
}

/**
 * `MemoryEventSink` is a test double, same reasoning as `MemoryAuditSink`
 * above. The running service always gets `FileEventSink` — an append-only
 * JSONL file at `SIGNER_EVENTS_PATH` (default alongside `SIGNER_STATE_PATH`;
 * see `cli-env.ts`). Deliberately a separate file from the audit trail: see
 * `events.ts`'s module comment for why the two records must never merge.
 */
function buildEvents(): EventSink {
  return new FileEventSink(resolveEventsPath());
}

/**
 * Sponsorship (Task 3) is opt-in per node: `SIGNER_BUDGETS` unset means
 * `undefined` here, and `/v1/sponsor` (api.ts) answers 404 as if the route
 * didn't exist. Once `SIGNER_BUDGETS` IS set, everything else it needs
 * becomes required — `SIGNER_SPONSOR_KEY` above all: a node willing to make
 * bounded gas promises must have a key to sign them with, and refusing to
 * boot beats booting into a sponsorship feature that silently can't sign.
 */
function buildSponsorship(): SignerServerOpts["sponsorship"] {
  let budgets: ReturnType<typeof parseBudgets>;
  try {
    budgets = parseBudgets();
  } catch (error) {
    console.error(`netizen-signer: ${(error as Error).message}`);
    process.exit(2);
  }

  if (!budgets) return undefined;

  const sponsorKeyRaw = process.env.SIGNER_SPONSOR_KEY;
  if (!sponsorKeyRaw) {
    console.error(
      "netizen-signer: SIGNER_BUDGETS is set but SIGNER_SPONSOR_KEY is not — refusing to start with a " +
        "sponsorship budget the node has no key to sign vouchers with",
    );
    process.exit(2);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(sponsorKeyRaw)) {
    console.error("netizen-signer: SIGNER_SPONSOR_KEY must be a 0x-prefixed 32-byte (64 hex char) private key");
    process.exit(2);
  }

  let maxVoucherWei: bigint;
  try {
    maxVoucherWei = resolveMaxVoucherWei();
  } catch (error) {
    console.error(`netizen-signer: ${(error as Error).message}`);
    process.exit(2);
  }

  let paymasters: Map<number, `0x${string}`>;
  try {
    paymasters = parsePaymasters() ?? new Map();
  } catch (error) {
    console.error(`netizen-signer: ${(error as Error).message}`);
    process.exit(2);
  }

  let paymasterVerificationGasLimit: bigint;
  let paymasterPostOpGasLimit: bigint;
  try {
    paymasterVerificationGasLimit = resolvePaymasterVerificationGas();
    paymasterPostOpGasLimit = resolvePaymasterPostOpGas();
  } catch (error) {
    console.error(`netizen-signer: ${(error as Error).message}`);
    process.exit(2);
  }

  const ledger = new BudgetLedger({ budgets, store: new FileBudgetStore(resolveBudgetStatePath()) });
  const signer = new VoucherSigner({ privateKey: sponsorKeyRaw as `0x${string}` });

  // Surface a budgeted-but-unpaymastered chain to the operator ONCE, at
  // boot — the alternative is every caller hitting that chain discovering
  // it themselves via a 404 they have no way to tell apart from "just not
  // configured yet."
  for (const budget of budgets) {
    if (!paymasters.has(budget.chainId)) {
      console.warn(
        `netizen-signer: chain ${budget.chainId} has a SIGNER_BUDGETS entry but no SIGNER_PAYMASTERS address — ` +
          `/v1/sponsor will answer 404 for this chain until one is configured`,
      );
    }
  }

  return { ledger, signer, maxVoucherWei, paymasters, paymasterVerificationGasLimit, paymasterPostOpGasLimit };
}

function main(): void {
  const masterKey = required("SIGNER_MASTER_KEY");
  const port = Number(process.env.SIGNER_PORT ?? 8788);

  // Operator surface (Phase G slice 1): on only when SIGNER_OPERATOR_TOKEN
  // is set — absent, /operator and /v1/operator/* answer 404, fail-closed.
  // Reads the SAME budgets env the sponsorship plane parses, so the config
  // view can never disagree with what the ledger enforces.
  const buildOperator = (): SignerServerOpts["operator"] => {
    const token = process.env.SIGNER_OPERATOR_TOKEN?.trim();
    if (!token) return undefined;
    let budgets: ReturnType<typeof parseBudgets>;
    try {
      budgets = parseBudgets();
    } catch {
      budgets = undefined; // buildSponsorship() already exits loudly on this
    }
    return {
      token,
      readEvents: () => readJsonlEvents(resolveEventsPath()),
      budgets: budgets?.map((b) => ({ chainId: b.chainId, dailyCapWei: b.dailyCapWei.toString() })),
    };
  };

  const verifier = buildVerifier();
  const store = buildKeyStore();
  // Resolved before the vault exists: every field here changes every
  // member's derived smart-account ADDRESS, so a malformed value must stop
  // the boot rather than quietly derive a different address set.
  let accountConfig: ReturnType<typeof resolveAccountConfig>;
  try {
    accountConfig = resolveAccountConfig();
  } catch (error) {
    console.error(`netizen-signer: ${(error as Error).message}`);
    process.exit(2);
  }
  const vault = new Vault({ store, masterKey, accountConfig });
  const policy = buildPolicy();
  const audit = buildAudit();
  const events = buildEvents();
  const sponsorship = buildSponsorship();
  const operator = buildOperator();

  // Surfaced in the boot log, not just enforced by buildVerifier() above — an operator must be
  // able to see at a glance that the audience check is active, the same reason the kill switch
  // and audit paths are logged instead of merely honoured. Safe to read directly here: by this
  // point buildVerifier() has already exited the process if OIDC_ISSUER was set without a
  // usable OIDC_AUDIENCE.
  const audienceStatus = process.env.OIDC_ISSUER
    ? `audience: ${process.env.OIDC_AUDIENCE}`
    : "audience: n/a (SIGNER_DEV_TOKENS)";

  createSignerServer({ vault, policy, audit, events, verifier, sponsorship, operator }).listen(port, () => {
    console.log(
      `netizen-signer listening on :${port} (kill switch: ${resolveKillSwitchPath()}; audit: ${resolveAuditPath()}` +
        `; events: ${resolveEventsPath()}; ${audienceStatus}; sponsorship: ${sponsorship ? "enabled" : "disabled"}; operator: ${operator ? "enabled" : "disabled"})`,
    );
  });
}

main();
