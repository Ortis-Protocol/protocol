import { KIND_APP_KEY_GRANT, ON_BEHALF_TAG, type NostrEvent } from "@ortis-protocol/nostr";

/**
 * The index side of delegated app keys (OSP-16).
 *
 * The index only ever HOLDS delegated events that are valid: they are checked
 * against their grant on the way in, and pruned when the grant changes. That
 * is what lets a query match on the `onbehalf` tag alone.
 */

const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** jsonb containment operand matching events that carry ["onbehalf", member]. */
export function onBehalfContainment(member: string): string {
  return JSON.stringify([[ON_BEHALF_TAG, member.toLowerCase()]]);
}

/** A stored row back into the event it was, so the shared checks can run on it. */
export function rowToEvent(row: Record<string, unknown>): NostrEvent {
  return {
    id: String(row.id),
    pubkey: String(row.pubkey),
    kind: Number(row.kind),
    created_at: Number(row.created_at),
    content: String(row.content ?? ""),
    tags: (typeof row.tags === "string" ? JSON.parse(row.tags) : row.tags) as string[][],
    sig: String(row.sig),
  };
}

/** The current grant by member $1 for app key $2. Replaceable, so at most one row. */
export const GRANT_ROW_SQL = flat(`
  SELECT id, pubkey, kind, created_at, content, tags, sig FROM nostr_events
  WHERE pubkey = $1 AND kind = ${KIND_APP_KEY_GRANT} AND d_tag = $2 LIMIT 1
`);

/** Did member $1 remove the grant for app key $2 (a NIP-09 deletion of its address)? */
export const GRANT_REMOVED_SQL = flat(`
  SELECT 1 FROM nostr_deletions
  WHERE pubkey = $1 AND target_kind = ${KIND_APP_KEY_GRANT} AND target_d = $2 LIMIT 1
`);

/** Did member $1 delete event $2 by id? */
export const MEMBER_DELETED_SQL = flat(`
  SELECT 1 FROM nostr_deletions WHERE pubkey = $1 AND target_id = $2 LIMIT 1
`);

/** Delete event $1 if it was written on behalf of the member in $2. */
export const DELETE_DELEGATED_BY_ID_SQL = flat(`
  DELETE FROM nostr_events WHERE id = $1 AND tags @> $2::jsonb
`);

/** Delete everything app key $1 wrote on behalf of the member in $2. */
export const DELETE_ALL_DELEGATED_SQL = flat(`
  DELETE FROM nostr_events WHERE pubkey = $1 AND tags @> $2::jsonb
`);

/**
 * Delete what app key $1 wrote for the member in $2 that the current grant no
 * longer covers: outside [$3, $4), or of a kind not in $5. Deletions (kind 5)
 * need no listing (OSP-16 §5).
 */
export const PRUNE_DELEGATED_SQL = flat(`
  DELETE FROM nostr_events
  WHERE pubkey = $1 AND tags @> $2::jsonb
    AND (created_at < $3 OR created_at >= $4 OR (kind <> 5 AND NOT (kind = ANY($5::int[]))))
`);
