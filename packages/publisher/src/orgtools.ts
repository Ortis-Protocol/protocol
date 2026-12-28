/**
 * OSP-17 — what an organisation offers in public: its membership offer, its
 * fundraising campaigns and its sponsors.
 *
 * Same rules as mappers.ts: pure functions, and what a mapper does not copy
 * cannot leak. Three things never appear here on purpose:
 *   - who is a member (only the count),
 *   - who supported a campaign or how much one person gave (only the totals),
 *   - the welcome message and the answers to an org's questions.
 *
 * Every event is signed under the org's own scope and carries
 * ["netizen_org", <orgId>, <node id>], so a reader can check it against the
 * OrgRegistry (OSP-14 `verifyOrgEvent`) once the org's Safe authorised the key.
 */

import { orgIdFromUuid } from "@ortis-protocol/protocol";
import { MAPPER_VERSION, str, type PublishSpec } from "./mappers.js";

export const ORG_TOOL_KINDS = { membershipOffer: 32130, campaign: 32131, sponsors: 32132 } as const;

/** Ledger source of a published sponsor list: tells the next pass that an org
 * whose last sponsor was removed still needs an (empty) replacement. */
export const SPONSORS_LEDGER_SOURCE = "org_sponsors";

type Row = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function unix(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

function orgTag(orgUuid: string, nodeId: string): string[] {
  return ["netizen_org", orgIdFromUuid(orgUuid), nodeId];
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export interface MembershipStats {
  /** Active members right now. */
  count: number;
  /** Unix seconds of the newest join, decision or leave. */
  changedAt: number;
}

/** Count active members per org and remember when the roster last changed. */
export function membershipStats(rows: readonly Row[]): Map<string, MembershipStats> {
  const out = new Map<string, MembershipStats>();
  for (const row of rows) {
    const org = str(row, "account_id");
    if (!org) continue;
    const s = out.get(org) ?? { count: 0, changedAt: 0 };
    if (str(row, "status") === "active") s.count += 1;
    s.changedAt = Math.max(s.changedAt, unix(row["created_at"]), unix(row["decided_at"]));
    out.set(org, s);
  }
  return out;
}

/**
 * An org's membership offer → one replaceable event per org.
 *
 * An org that switched memberships off still publishes, with status "closed":
 * otherwise the last open offer would stay on the relay for ever.
 */
export function membershipOfferToSpec(
  row: Row,
  orgAccountIds: Set<string>,
  stats: MembershipStats | undefined,
  nodeId: string,
  joinUrl?: string,
): PublishSpec | null {
  const org = str(row, "account_id");
  if (!org || !UUID.test(org) || !orgAccountIds.has(org)) return null;
  const open = row["enabled"] === true;
  const tags: string[][] = [["d", `membership:${org}`], orgTag(org, nodeId), ["status", open ? "open" : "closed"]];
  if (open) {
    tags.push(["approval", row["require_approval"] === false ? "none" : "required"]);
    const questions = Array.isArray(row["questions"]) ? row["questions"] : [];
    for (const q of questions.slice(0, 3)) {
      if (typeof q === "string" && q.trim()) tags.push(["question", q.trim()]);
    }
    tags.push(["members", String(stats?.count ?? 0)]);
    const dues = Number(row["dues_amount_cents"]);
    if (row["dues_enabled"] === true && Number.isInteger(dues) && dues > 0) {
      tags.push(["dues", String(dues), "EUR", str(row, "dues_interval") === "month" ? "month" : "year"]);
    }
    if (joinUrl) tags.push(["join", joinUrl]);
  }
  return {
    scope: `org-${org}`,
    kind: ORG_TOOL_KINDS.membershipOffer,
    d: `membership:${org}`,
    content: "",
    tags,
    createdAt: Math.max(unix(row["updated_at"]), stats?.changedAt ?? 0) + MAPPER_VERSION,
  };
}

export interface CampaignTotals {
  raisedCents: number;
  supporters: number;
  /** Unix seconds of the newest paid support. */
  changedAt: number;
}

/** Sum paid, live supports per campaign. Test-mode payments never count. */
export function campaignTotals(rows: readonly Row[]): Map<string, CampaignTotals> {
  const out = new Map<string, CampaignTotals>();
  for (const row of rows) {
    const id = str(row, "campaign_id");
    const amount = Number(row["amount_cents"]);
    if (!id || str(row, "status") !== "paid" || row["livemode"] !== true || !Number.isFinite(amount)) continue;
    const t = out.get(id) ?? { raisedCents: 0, supporters: 0, changedAt: 0 };
    t.raisedCents += amount;
    t.supporters += 1;
    t.changedAt = Math.max(t.changedAt, unix(row["paid_at"]));
    out.set(id, t);
  }
  return out;
}

/** A fundraising campaign ("Aktion") → one replaceable event per campaign. */
export function campaignToSpec(
  row: Row,
  orgAccountIds: Set<string>,
  totals: CampaignTotals | undefined,
  nodeId: string,
  pageBase?: string,
): PublishSpec | null {
  const id = str(row, "id");
  const org = str(row, "account_id");
  const title = str(row, "title");
  const goal = Number(row["goal_cents"]);
  if (!id || !org || !title || !UUID.test(org) || !orgAccountIds.has(org)) return null;
  if (!Number.isInteger(goal) || goal <= 0) return null;
  const status = str(row, "status") === "active" ? "open" : "closed";

  const tags: string[][] = [
    ["d", `campaign:${id}`],
    orgTag(org, nodeId),
    ["title", title],
    ["status", status],
    ["goal", String(goal), "EUR"],
    ["raised", String(totals?.raisedCents ?? 0), "EUR"],
    ["supporters", String(totals?.supporters ?? 0)],
  ];
  const endsOn = str(row, "ends_on");
  if (endsOn && /^\d{4}-\d{2}-\d{2}$/.test(endsOn)) tags.push(["ends", endsOn]);
  const media = Array.isArray(row["media"]) ? (row["media"] as unknown[]) : [];
  for (const m of media) {
    if (!m || typeof m !== "object") continue;
    const url = httpsUrl((m as Row)["url"]);
    if (!url) continue;
    tags.push([(m as Row)["type"] === "video" ? "video" : "image", url]);
  }
  if (pageBase) tags.push(["r", `${pageBase.replace(/\/$/, "")}/aktion/${id}`]);

  return {
    scope: `org-${org}`,
    kind: ORG_TOOL_KINDS.campaign,
    d: `campaign:${id}`,
    content: str(row, "description") ?? "",
    tags,
    createdAt: Math.max(unix(row["updated_at"]), unix(row["closed_at"]), totals?.changedAt ?? 0) + MAPPER_VERSION,
  };
}

/**
 * An org's sponsors → one replaceable list per org, in the org's own order.
 *
 * Each entry is ["sponsor", name, website, perk, pubkey]; unknown parts are "".
 * A sponsor that has an account on this node also gets a ["p", pubkey] tag, so
 * "who names me as a sponsor" is one relay query. With no rows the list is
 * empty; the caller publishes that only to replace a list it published before.
 */
export function sponsorsToSpec(
  org: string,
  rows: readonly Row[],
  orgs: Map<string, { name: string; updatedAt: number }>,
  nodeId: string,
  pubkeyOf: (orgUuid: string) => string | null,
): PublishSpec | null {
  const self = orgs.get(org);
  if (!UUID.test(org) || !self) return null;
  const sorted = [...rows].sort((a, b) => Number(a["position"] ?? 0) - Number(b["position"] ?? 0));
  const tags: string[][] = [["d", `sponsors:${org}`], orgTag(org, nodeId)];
  const linked: string[] = [];
  let changedAt = 0;
  for (const row of sorted) {
    changedAt = Math.max(changedAt, unix(row["created_at"]));
    const sponsorOrg = str(row, "sponsor_account_id");
    // A linked sponsor must be an organisation: a person's name is never published from here.
    if (sponsorOrg && !orgs.has(sponsorOrg)) continue;
    const name = sponsorOrg ? orgs.get(sponsorOrg)!.name : str(row, "name");
    if (!name) continue;
    const pubkey = sponsorOrg ? pubkeyOf(sponsorOrg) ?? "" : "";
    tags.push(["sponsor", name, httpsUrl(row["website_url"]) ?? "", str(row, "perk") ?? "", pubkey]);
    if (pubkey) linked.push(pubkey);
  }
  for (const pubkey of new Set(linked)) tags.push(["p", pubkey]);
  return {
    scope: `org-${org}`,
    kind: ORG_TOOL_KINDS.sponsors,
    d: `sponsors:${org}`,
    content: "",
    tags,
    // Removing or re-ordering a sponsor leaves no timestamp on the rows, so the
    // node bumps the org's own updated_at on every change to the list.
    createdAt: Math.max(changedAt, self.updatedAt) + MAPPER_VERSION,
    ledger: { sourceType: SPONSORS_LEDGER_SOURCE, sourceId: org },
  };
}
