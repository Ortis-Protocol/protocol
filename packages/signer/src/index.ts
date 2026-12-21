/**
 * `@ortis-protocol/signer` — the node signer's vault. One Ethereum key per
 * member (citizen, org, agent), generated on the node, envelope-encrypted at
 * rest, and signed with silently: nothing but this package ever sees a
 * private key in the clear.
 *
 * See docs/superpowers/plans/2026-07-31-netizen-signer-and-accounts-core.md.
 */
export { FileKeyStore, MemoryKeyStore, Vault } from "./vault.js";
export type { KeyRecord, KeyStore } from "./vault.js";

export { PolicyEngine } from "./policy.js";
export type { IdentityClass, PolicyDecision, PolicyEngineOpts, Action } from "./policy.js";

export { FileAuditSink, MemoryAuditSink } from "./audit.js";
export type { AuditEvent, AuditSink } from "./audit.js";

export { FileEventSink, MemoryEventSink, NullEventSink } from "./events.js";
export type { EventSink, UsageEvent, UsageEventKind } from "./events.js";

export { OidcTokenVerifier, StaticTokenVerifier } from "./auth.js";
export type { TokenVerifier, VerifiedToken } from "./auth.js";

export { createSignerServer } from "./api.js";
export type { SignerServerOpts, ErrorCode } from "./api.js";

export { KERNEL_DEFAULTS, kernelAddress, kernelInitCode, kernelInitializeCalldata, userOpHashV07 } from "./kernel.js";
export type { KernelAccountConfig, PackedUserOperationV07 } from "./kernel.js";

export { aggregateUsage, operatorHtml, readJsonlEvents, verifyOperatorToken } from "./operator.js";
export type { OperatorMetrics } from "./operator.js";

export { BudgetLedger, FileBudgetStore, MemoryBudgetStore } from "./budget.js";
export type { BudgetState, BudgetStore, ChainBudget, TryReserveResult } from "./budget.js";

export {
  encodePaymasterAndData,
  hashStableFields,
  hashSubject,
  requiredPrefund,
  SPONSORSHIP_DOMAIN_NAME,
  SPONSORSHIP_DOMAIN_VERSION,
  SPONSORSHIP_PRIMARY_TYPE,
  SPONSORSHIP_VOUCHER_TYPES,
  VoucherSigner,
  verifySponsorshipVoucher,
} from "./vouchers.js";
export type { SponsorshipVoucher, UserOperationV07 } from "./vouchers.js";
