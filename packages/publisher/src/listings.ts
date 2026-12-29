/**
 * OSP-19 — restaurants and businesses that took over their automatically
 * created entry.
 *
 * Two events per entry:
 *   - kind 0 under the organisation's own scope, built ONLY from the snapshot
 *     the owner confirmed (`listing_claims.public_profile`). Nothing is read
 *     from the entry itself, so an unconfirmed field cannot leak.
 *   - kind 32140 under the town scope: which organisation the entry belongs
 *     to. Only while the organisation's Safe authorises its key onchain.
 *
 * Who claimed an entry and how it was proven never reaches this module.
 */

import { orgIdFromUuid } from "@ortis-protocol/protocol";
import { MAPPER_VERSION, TOWN_SCOPE, str, type PublishSpec } from "./mappers.js";

export const KIND_LISTING_CONFIRMATION = 32140;
export const PROFILE_LEDGER_SOURCE = "org_profile";

type Row = Record<string, unknown>;

const unix = (value: unknown): number => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
};

const DAYS = [
  ["monday", "Mo"], ["tuesday", "Tu"], ["wednesday", "We"], ["thursday", "Th"], ["friday", "Fr"], ["saturday", "Sa"], ["sunday", "Su"],
] as const;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The app's weekday object → the OSP-19 string, "Mo-Fr 09:00-17:00; Sa 09:00-12:00". A day left out is closed. */
export function openingHoursString(hours: unknown): string | null {
  if (!hours || typeof hours !== "object") return null;
  const spans = DAYS.map(([key]) => {
    const d = (hours as Row)[key] as { open?: unknown; close?: unknown; closed?: unknown } | undefined;
    if (!d || d.closed === true || typeof d.open !== "string" || typeof d.close !== "string") return null;
    return TIME.test(d.open) && TIME.test(d.close) ? `${d.open}-${d.close}` : null;
  });
  const rules: string[] = [];
  for (let i = 0; i < DAYS.length; ) {
    let end = i;
    while (end + 1 < DAYS.length && spans[end + 1] === spans[i]) end += 1;
    if (spans[i]) rules.push(`${DAYS[i][1]}${end > i ? `-${DAYS[end][1]}` : ""} ${spans[i]}`);
    i = end + 1;
  }
  return rules.length ? rules.join("; ") : null;
}

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
/** Nine characters: about five metres. */
export function geohash(lat: number, lon: number, length = 9): string {
  const range = { lat: [-90, 90], lon: [-180, 180] };
  let out = "";
  for (let bit = 0, value = 0; out.length < length; bit += 1) {
    const axis = bit % 2 === 0 ? "lon" : "lat";
    const mid = (range[axis][0] + range[axis][1]) / 2;
    const upper = (axis === "lon" ? lon : lat) >= mid;
    range[axis][upper ? 0 : 1] = mid;
    value = value * 2 + (upper ? 1 : 0);
    if (bit % 5 === 4) {
      out += BASE32[value];
      value = 0;
    }
  }
  return out;
}

const active = (claim: Row): boolean => claim.status === "active" && !!claim.public_profile && typeof claim.public_profile === "object";

/** The profile the owner confirmed. Null while nothing is confirmed. */
export function claimedProfileToSpec(claim: Row, nodeId: string): PublishSpec | null {
  const org = str(claim, "account_id");
  const listing = str(claim, "listing_url");
  if (!org || !listing || !active(claim)) return null;
  const p = claim.public_profile as Row;
  const name = str(p, "name");
  const place = str(p, "place_ags");
  if (!name) return null;

  const profile: Record<string, string> = { name };
  for (const field of ["about", "picture", "banner", "website", "category", "business_category", "address", "phone"]) {
    const value = str(p, field);
    if (value) profile[field] = value;
  }
  const hours = openingHoursString(p.opening_hours);
  if (hours) profile.opening_hours = hours;

  const tags = [["netizen_org", orgIdFromUuid(org), nodeId]];
  if (place) tags.push(["L", "de.ags"], ["l", place, "de.ags"]);
  if (typeof p.latitude === "number" && typeof p.longitude === "number") tags.push(["g", geohash(p.latitude, p.longitude)]);
  tags.push(["r", listing, "listing"]);

  return {
    scope: `org-${org}`,
    kind: 0,
    d: "",
    content: JSON.stringify(profile),
    tags,
    createdAt: unix(claim.updated_at) + MAPPER_VERSION,
    ledger: { sourceType: PROFILE_LEDGER_SOURCE, sourceId: org },
  };
}

/**
 * Request deletion (NIP-09) of a profile whose owner took it back or gave the
 * entry back. Claiming alone deletes nothing: an organisation that was public
 * before keeps its profile until its owner decides (updated_at moves).
 */
export function profileDeletionToSpec(claim: Row, publishedEventId: string | null): PublishSpec | null {
  const org = str(claim, "account_id");
  if (!org || active(claim) || unix(claim.updated_at) <= unix(claim.claimed_at) || !publishedEventId || !/^[0-9a-f]{64}$/.test(publishedEventId)) return null;
  return {
    scope: `org-${org}`,
    kind: 5,
    d: "",
    content: "",
    tags: [["e", publishedEventId], ["k", "0"]],
    createdAt: unix(claim.updated_at) + MAPPER_VERSION,
  };
}

/** One confirmation per listing: the holder's if there is one, else the newest withdrawal. */
export function confirmationsToSpecs(claims: readonly Row[], nodeId: string): PublishSpec[] {
  const byListing = new Map<string, Row>();
  for (const claim of claims) {
    const listing = str(claim, "listing_url");
    if (!listing || (claim.confirmation !== "claimed" && claim.confirmation !== "withdrawn")) continue;
    const current = byListing.get(listing);
    if (!current || unix(claim.confirmation_at) > unix(current.confirmation_at) || (claim.confirmation === "claimed" && current.confirmation !== "claimed")) {
      byListing.set(listing, claim);
    }
  }
  return [...byListing].flatMap(([listing, claim]) => {
    const org = str(claim, "account_id");
    const at = unix(claim.confirmation_at);
    if (!org || !at) return [];
    const claimed = claim.confirmation === "claimed";
    return [{
      scope: TOWN_SCOPE,
      kind: KIND_LISTING_CONFIRMATION,
      d: listing,
      content: "",
      tags: [["d", listing], ["status", claimed ? "claimed" : "withdrawn"], ...(claimed ? [["netizen_org", orgIdFromUuid(org), nodeId]] : [])],
      createdAt: at + MAPPER_VERSION,
    }];
  });
}

/**
 * What the node should say about a claim now. `authorized` = the organisation's
 * Safe authorises the key this node signs its profile with. A listing nobody
 * ever confirmed is never "withdrawn": there is nothing to take back.
 */
export function nextConfirmation(claim: Row, authorized: boolean): "none" | "claimed" | "withdrawn" {
  if (active(claim) && authorized) return "claimed";
  return claim.confirmation === "claimed" || claim.confirmation === "withdrawn" ? "withdrawn" : "none";
}

/** `isNostrKeyAuthorized(bytes32,bytes32)` on the OrgRegistry, as a plain JSON-RPC call. Throws when unreachable. */
export function orgKeyLookup(rpcUrl: string, registry: string, doFetch: typeof fetch = fetch) {
  return async (orgId: string, pubkeyHex: string): Promise<boolean> => {
    if (!/^0x[0-9a-f]{64}$/.test(orgId) || !/^[0-9a-f]{64}$/.test(pubkeyHex)) throw new Error("bad org id or pubkey");
    const res = await doFetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "eth_call",
        params: [{ to: registry, data: `0x96c87235${orgId.slice(2)}${pubkeyHex}` }, "latest"],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (typeof body.result !== "string" || !/^0x[0-9a-f]{64}$/i.test(body.result)) {
      throw new Error(`OrgRegistry: ${body.error?.message ?? `HTTP ${res.status}`}`);
    }
    return BigInt(body.result) === 1n;
  };
}
