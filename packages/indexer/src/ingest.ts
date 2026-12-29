import {
  KIND_APP_KEY_GRANT,
  RelayClient,
  checkDelegatedEvent,
  delegationOf,
  grantEnd,
  parseAppKeyGrant,
  verifyEvent,
  type NostrEvent,
} from "@ortis-protocol/nostr";
import {
  DELETE_ALL_DELEGATED_SQL,
  DELETE_DELEGATED_BY_ID_SQL,
  GRANT_REMOVED_SQL,
  GRANT_ROW_SQL,
  MEMBER_DELETED_SQL,
  PRUNE_DELEGATED_SQL,
  onBehalfContainment,
  rowToEvent,
} from "./appkeys.js";
import {
  DELETE_EVENT_BY_ADDR_SQL,
  DELETE_EVENT_BY_ID_SQL,
  DELETE_SUPERSEDED_SQL,
  deletionTargets,
  INSERT_DELETION_ADDR_SQL,
  INSERT_DELETION_ID_SQL,
  isParameterised,
  isReplaceable,
  INSERT_IF_NEWEST_SQL,
  INSERT_SQL,
  replaceableDTag,
  toRow,
} from "./query.js";
import {
  DELETE_VANISHED_SQL,
  INSERT_VANISHED_SQL,
  KIND_VANISH,
  MEMBER_VANISHED_SQL,
  vanishAddressesUs,
} from "./vanish.js";

/**
 * Pulling a relay's public events into the index.
 *
 * Deliberately a periodic pull rather than a live subscription: the index is a
 * derived view, and a pull that can be re-run from a timestamp recovers from any
 * outage by itself. A dropped subscription silently stops producing data, which is
 * the failure mode that looks like "nothing is happening" rather than an error.
 */

export interface Source {
  /** Whose record this relay serves — the provenance stamp. */
  nodeId: string;
  relay: string;
  kinds: number[];
}

export interface IngestDeps {
  /** Bound parameters, never interpolation. */
  insert: (sql: string, values: unknown[]) => Promise<void>;
  /**
   * Read rows back. Needed to check a delegated event against its grant
   * (OSP-16). Without it the index cannot tell a permitted event from a forged
   * claim, so every delegated event is rejected — fail closed.
   */
  query?: (sql: string, values: unknown[]) => Promise<Record<string, unknown>[]>;
  /** Newest `created_at` already indexed for this source, so a pass resumes. */
  watermark: (nodeId: string, relay: string, kind: number) => Promise<number | null>;
  /** This node's public relay URLs, to recognise account deletions addressed to it. ALL_RELAYS always counts. */
  relayUrls?: readonly string[];
  log?: (message: string) => void;
  makeClient?: (url: string) => Pick<RelayClient, "query" | "close">;
}

export interface IngestResult {
  source: string;
  fetched: number;
  stored: number;
  rejected: number;
}

/** Re-read a small overlap so an event written during the previous pass is not skipped. */
const OVERLAP_SECONDS = 300;

/**
 * The outbox-drained kinds (2100 OSP-12 transition, 2101 OSP-13 action) are signed by the drain
 * and can reach the relay well after their created_at (retries, a drain outage), so
 * they would fall behind a 5-minute overlap. Seven days covers any realistic gap;
 * INSERT ... ON CONFLICT (id) DO NOTHING makes the re-read idempotent. The per-kind
 * `limit: 500` still caps one pass — a town producing more than 500 actions inside
 * the window would need a paging pass (not expected at Röbel's scale).
 */
const LONG_OVERLAP_KINDS = new Set([2100, 2101]);
const LONG_OVERLAP_SECONDS = 7 * 24 * 3600;

/**
 * Index one relay.
 *
 * Signatures are re-verified here even though the relay already checked them. The
 * index is served publicly and cross-node, so "this event is genuinely signed by
 * that key" must be something this node established itself rather than inherited
 * from a peer's word.
 */
export async function ingestSource(source: Source, deps: IngestDeps): Promise<IngestResult> {
  const log = deps.log ?? (() => {});
  const client = deps.makeClient
    ? deps.makeClient(source.relay)
    : new RelayClient(source.relay, { timeoutMs: 15_000 });

  // One filter per kind, each with its own watermark. A single shared watermark
  // silently starves back-dated kinds: replaceable events carry the *record's*
  // last-edit time as created_at, which sits weeks behind the feed — a shared
  // "since" pinned to the newest post would exclude the entire town calendar.
  //
  // Replaceable kinds get NO watermark at all. Their created_at is an edit
  // time, so an org profile new to the index can still be "older" than one
  // already seen — a time window can never be correct for them. They are also
  // bounded sets (one event per pubkey/d), so a full re-read costs a few
  // hundred events, and supersede-on-insert makes it idempotent.
  const filters: Record<string, unknown>[] = [];
  for (const kind of source.kinds) {
    const filter: Record<string, unknown> = { kinds: [kind], limit: 500 };
    if (!isReplaceable(kind) && !isParameterised(kind)) {
      const since = await deps.watermark(source.nodeId, source.relay, kind);
      const overlap = LONG_OVERLAP_KINDS.has(kind) ? LONG_OVERLAP_SECONDS : OVERLAP_SECONDS;
      if (since !== null) filter.since = Math.max(0, since - overlap);
    }
    filters.push(filter);
  }
  // A delegated event is only as good as its grant (OSP-16), so the grants are
  // always read, whether or not the manifest lists their kind. Replaceable,
  // so no watermark: see above.
  if (!source.kinds.includes(KIND_APP_KEY_GRANT)) filters.push({ kinds: [KIND_APP_KEY_GRANT], limit: 500 });
  // Account deletions are always read, and re-read in full: they are not
  // stored as events, so there is no watermark, and applying one twice is a no-op.
  if (!source.kinds.includes(KIND_VANISH)) filters.push({ kinds: [KIND_VANISH], limit: 500 });

  let events: NostrEvent[] = [];
  try {
    events = await client.query(filters);
  } finally {
    client.close();
  }

  // Grants first: an event and the grant that permits it can arrive in the
  // same pass, and the event is checked against what is already stored.
  // Account deletions before everything, so nothing they cover is stored after.
  const rank = (e: NostrEvent) => (e.kind === KIND_VANISH ? 0 : e.kind === KIND_APP_KEY_GRANT ? 1 : 2);
  events = [0, 1, 2].flatMap((r) => events.filter((e) => rank(e) === r));

  /** Has the member removed this app key's grant? Then nothing of the key counts, ever again. */
  const grantRemoved = async (member: string, appKey: string): Promise<boolean> =>
    (await deps.query!(GRANT_REMOVED_SQL, [member, appKey])).length > 0;

  let stored = 0;
  let rejected = 0;
  for (const event of events) {
    if (!verifyEvent(event)) {
      rejected += 1;
      continue;
    }

    if (event.kind === KIND_VANISH) {
      // Applied, never stored. Only ever the signer's own record: the pubkey
      // comes from the verified event, not from a tag.
      if (delegationOf(event).type === "none" && vanishAddressesUs(event, deps.relayUrls ?? [])) {
        const pubkey = event.pubkey.toLowerCase();
        await deps.insert(INSERT_VANISHED_SQL, [pubkey, event.created_at]);
        await deps.insert(DELETE_VANISHED_SQL, [pubkey, event.created_at, onBehalfContainment(pubkey)]);
      }
      continue;
    }

    const delegation = delegationOf(event);
    if (delegation.type === "malformed") {
      rejected += 1;
      continue;
    }
    if (delegation.type === "delegated") {
      // OSP-16 §3.1. The claim "I speak for M" is worth nothing until M's own
      // grant for this key says so, covers the kind and covers the moment.
      if (!deps.query) {
        rejected += 1;
        continue;
      }
      const member = delegation.member;
      const appKey = event.pubkey.toLowerCase();
      const [grantRow] = (await grantRemoved(member, appKey)) ? [] : await deps.query(GRANT_ROW_SQL, [member, appKey]);
      const check = checkDelegatedEvent(event, grantRow ? rowToEvent(grantRow) : null);
      // The member may have deleted this very event (§5); it must not come back.
      const deletedByMember =
        check.valid &&
        ((await deps.query(MEMBER_DELETED_SQL, [member, event.id])).length > 0 ||
          (await deps.query(MEMBER_VANISHED_SQL, [member, event.created_at])).length > 0);
      if (!check.valid || deletedByMember) {
        rejected += 1;
        continue;
      }
    }

    if (event.kind === KIND_APP_KEY_GRANT) {
      const parsed = parseAppKeyGrant(event);
      if (!parsed.valid || (deps.query && (await grantRemoved(parsed.grant.member, parsed.grant.appKey)))) {
        rejected += 1;
        continue;
      }
    }

    if (event.kind === 5) {
      // NIP-09: record the hide state first (it must outlive the rows), then
      // drop what it covers, then store the request itself as part of the
      // record. Author-only: every statement carries the signer's pubkey.
      const targets = deletionTargets(event);
      const pubkey = event.pubkey.toLowerCase();
      for (const id of targets.ids) {
        await deps.insert(INSERT_DELETION_ID_SQL, [pubkey, id, event.created_at]);
        await deps.insert(DELETE_EVENT_BY_ID_SQL, [id, pubkey]);
        // OSP-16 §5: a member may delete what an app key wrote on their behalf.
        // The onbehalf match is the authorisation, as the pubkey match is above.
        if (delegation.type === "none") {
          await deps.insert(DELETE_DELEGATED_BY_ID_SQL, [id, onBehalfContainment(pubkey)]);
        }
      }
      for (const addr of targets.addresses) {
        await deps.insert(INSERT_DELETION_ADDR_SQL, [pubkey, addr.kind, addr.d, event.created_at]);
        await deps.insert(DELETE_EVENT_BY_ADDR_SQL, [pubkey, addr.kind, addr.d, event.created_at]);
        // OSP-16 §4 "remove": deleting the grant deletes everything the app key
        // wrote for this member, whenever it was written.
        if (addr.kind === KIND_APP_KEY_GRANT && delegation.type === "none") {
          await deps.insert(DELETE_ALL_DELEGATED_SQL, [addr.d.toLowerCase(), onBehalfContainment(pubkey)]);
        }
      }
      await deps.insert(INSERT_SQL, toRow(event, source.nodeId, source.relay));
      stored += 1;
      continue;
    }
    const dTag = replaceableDTag(event);
    if (dTag !== null) {
      // Replaceable: supersede older versions, then insert only if newest.
      // NIP-01 semantics the relay already enforces; the index must match it,
      // or every edit is returned beside the version it was meant to replace.
      await deps.insert(DELETE_SUPERSEDED_SQL, [
        event.pubkey.toLowerCase(),
        event.kind,
        dTag,
        event.created_at,
        event.id,
      ]);
      await deps.insert(INSERT_IF_NEWEST_SQL, toRow(event, source.nodeId, source.relay));
      if (event.kind === KIND_APP_KEY_GRANT && deps.query) {
        // A new version of a grant applies to every event of the app key, old
        // and new. Prune against the version that is NOW current, which is not
        // necessarily this one: an older version can arrive late.
        const member = event.pubkey.toLowerCase();
        const [row] = await deps.query(GRANT_ROW_SQL, [member, dTag]);
        const current = row ? parseAppKeyGrant(rowToEvent(row)) : null;
        if (current?.valid) {
          await deps.insert(PRUNE_DELEGATED_SQL, [
            current.grant.appKey,
            onBehalfContainment(member),
            current.grant.from,
            grantEnd(current.grant),
            current.grant.kinds,
          ]);
        }
      }
    } else {
      await deps.insert(INSERT_SQL, toRow(event, source.nodeId, source.relay));
    }
    stored += 1;
  }

  log(
    `${source.nodeId} <- ${source.relay}: ${events.length} fetched, ${stored} stored` +
      (rejected ? `, ${rejected} REJECTED (bad signature or no valid grant)` : ""),
  );
  return { source: source.relay, fetched: events.length, stored, rejected };
}

/**
 * One pass over every source.
 *
 * A failing relay must not stop the others: an unreachable peer is a normal
 * condition in a federation, and losing the whole sweep for one of them would make
 * the index quietly stale.
 */
export async function ingestAll(sources: Source[], deps: IngestDeps): Promise<IngestResult[]> {
  const log = deps.log ?? (() => {});
  const results: IngestResult[] = [];
  for (const source of sources) {
    try {
      results.push(await ingestSource(source, deps));
    } catch (error) {
      log(`${source.nodeId} <- ${source.relay}: FAILED, continuing — ${(error as Error).message}`);
      results.push({ source: source.relay, fetched: 0, stored: 0, rejected: 0 });
    }
  }
  return results;
}
