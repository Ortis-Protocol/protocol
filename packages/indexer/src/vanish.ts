import type { NostrEvent } from "@ortis-protocol/nostr";

/**
 * Account deletion in the index (NIP-62 "request to vanish").
 *
 * The relay deletes a vanished author's events, but the index is a copy and only
 * ever ADDS what it reads, so it has to act on the request itself. The request
 * is applied, remembered and never stored as an event: an index entry saying
 * "this person deleted their account" would defeat the point.
 */

export const KIND_VANISH = 62;

const normalize = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "");

/** Does this request address us: ALL_RELAYS, or one of this node's public relay URLs? */
export function vanishAddressesUs(event: Pick<NostrEvent, "kind" | "tags">, relayUrls: readonly string[]): boolean {
  if (event.kind !== KIND_VANISH) return false;
  const ours = new Set(relayUrls.map(normalize).filter(Boolean));
  return event.tags.some(
    (t) => t[0] === "relay" && typeof t[1] === "string" && (t[1].trim().toUpperCase() === "ALL_RELAYS" || ours.has(normalize(t[1]))),
  );
}

const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Remember that $1 vanished up to $2. The latest request wins. */
export const INSERT_VANISHED_SQL = flat(`
  INSERT INTO nostr_vanished (pubkey, vanished_until) VALUES ($1,$2)
  ON CONFLICT (pubkey) DO UPDATE SET vanished_until = GREATEST(nostr_vanished.vanished_until, EXCLUDED.vanished_until)
`);

/** Drop everything $1 signed up to $2, and what app keys wrote on their behalf ($3) until then. */
export const DELETE_VANISHED_SQL = flat(`
  DELETE FROM nostr_events WHERE created_at <= $2 AND (pubkey = $1 OR tags @> $3::jsonb)
`);

/** Did member $1 vanish at or after $2? Checked for what an app key wrote on their behalf. */
export const MEMBER_VANISHED_SQL = flat(`
  SELECT 1 FROM nostr_vanished WHERE pubkey = $1 AND vanished_until >= $2 LIMIT 1
`);
