#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { deriveOrgIdentity } from "@ortis-protocol/nostr";
import { backfeedOnce } from "./backfeed.js";
import { orgKeyLookup } from "./listings.js";
import { TOWN_SCOPE } from "./mappers.js";
import { publishOnce, type DatasetName, type LedgerRow } from "./sync.js";

/**
 * `netizen-publisher` — runs beside the relay and mirrors the node's public
 * datasets onto it.
 *
 * Also maintains the publisher key file: every identity this service signs
 * with must hold relay write access, and the allow-list syncer merges this
 * file on each of its passes (EXTRA_KEYS_FILE). Written atomically so the
 * syncer never reads a half-written list.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`missing required env var: ${name}`);
    process.exit(2);
  }
  return value;
}

const VALID_DATASETS = new Set<DatasetName>(["events", "cinema", "orgs", "articles", "marketplace", "deals", "news", "businesses", "notices", "menus", "proposals", "forum", "vorhaben", "orgtools", "listings"]);

async function main(): Promise<void> {
  const nodeId = required("NODE_ID");
  const nodeSecret = required("NODE_AGENT_SECRET");
  const relayUrl = required("RELAY_URL");
  const supabaseUrl = required("SUPABASE_URL").replace(/\/$/, "");
  const supabaseKey = required("SUPABASE_SERVICE_KEY");
  const keysFile = process.env.PUBLISHER_KEYS_FILE ?? "/etc/strfry/publisher-keys.txt";
  const intervalSeconds = Number(process.env.PUBLISH_INTERVAL_SECONDS ?? 300);
  const once = process.argv.includes("--once");

  const datasets = (process.env.PUBLISH_DATASETS ?? "events,cinema,orgs")
    .split(",")
    .map((d) => d.trim())
    .filter((d): d is DatasetName => VALID_DATASETS.has(d as DatasetName));
  if (datasets.length === 0) {
    console.error("PUBLISH_DATASETS names no known dataset (events, cinema, orgs, articles, marketplace, deals, news, businesses, notices, menus, proposals, forum, vorhaben, orgtools, listings)");
    process.exit(2);
  }

  const fetchRows = async (table: string, query: string): Promise<Record<string, unknown>[]> => {
    const res = await fetch(`${supabaseUrl}/rest/v1/${table}?${query}`, {
      headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` },
    });
    if (!res.ok) throw new Error(`${table}: PostgREST ${res.status}`);
    return (await res.json()) as Record<string, unknown>[];
  };

  console.log(`publisher for "${nodeId}" -> ${relayUrl}; datasets: ${datasets.join(", ")}`);
  if (datasets.includes("vorhaben")) {
    // Must equal VORHABEN_TOWN_PUBKEY on Vercel, or every person-signed action is released to a town signature (person_event_mismatch).
    console.log(`town pubkey (hex): ${deriveOrgIdentity(nodeSecret, nodeId, TOWN_SCOPE).publicKey}`);
  }

  const governor = process.env.PROPOSAL_GOVERNOR;

  // Content-addressed media mirror: images referenced by published events are
  // fetched once, stored by sha256 beside a content-type sidecar, and the
  // event's URL is rewritten to the node's own /media/<sha>. Any failure keeps
  // the original URL — the record must degrade to centralized, never to broken.
  const mediaDir = process.env.MEDIA_DIR ?? "";
  const mediaBase = (process.env.MEDIA_PUBLIC_BASE ?? "").replace(/\/$/, "");
  let mirrorMedia: ((url: string) => Promise<string | null>) | undefined;
  if (mediaDir && mediaBase) {
    await mkdir(mediaDir, { recursive: true });
    const mapPath = `${mediaDir}/url-map.json`;
    let urlMap: Record<string, string> = {};
    try {
      urlMap = JSON.parse(await readFile(mapPath, "utf8"));
    } catch {
      // first run
    }
    mirrorMedia = async (url) => {
      const known = urlMap[url];
      if (known) return `${mediaBase}/media/${known}`;
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        const sha = createHash("sha256").update(bytes).digest("hex");
        await writeFile(`${mediaDir}/${sha}.tmp`, bytes);
        await rename(`${mediaDir}/${sha}.tmp`, `${mediaDir}/${sha}`);
        await writeFile(`${mediaDir}/${sha}.type`, res.headers.get("content-type") ?? "application/octet-stream");
        urlMap[url] = sha;
        await writeFile(`${mapPath}.tmp`, JSON.stringify(urlMap), "utf8");
        await rename(`${mapPath}.tmp`, mapPath);
        return `${mediaBase}/media/${sha}`;
      } catch {
        return null;
      }
    };
  }

  // Backfeed cutover: events older than the FIRST run predate the dedupe
  // ledger and would double-insert, so the fence is written once and kept on
  // the persistent media volume.
  let backfeedCutover = 0;
  const backfeedEnabled = process.env.BACKFEED === "true" && mediaDir;
  if (backfeedEnabled) {
    const cutoverFile = `${mediaDir}/backfeed-cutover`;
    try {
      backfeedCutover = Number((await readFile(cutoverFile, "utf8")).trim());
    } catch {
      backfeedCutover = Math.floor(Date.now() / 1000);
      await writeFile(cutoverFile, String(backfeedCutover), "utf8");
    }
    if (!Number.isFinite(backfeedCutover) || backfeedCutover <= 0) {
      backfeedCutover = Math.floor(Date.now() / 1000);
    }
  }

  const insertRow = async (table: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetch(`${supabaseUrl}/rest/v1/${table}`, {
      method: "POST",
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${table}: PostgREST ${res.status} ${await res.text()}`);
    const rows = (await res.json()) as Record<string, unknown>[];
    return rows[0] ?? {};
  };

  const updateRow = async (table: string, query: string, body: Record<string, unknown>): Promise<void> => {
    const res = await fetch(`${supabaseUrl}/rest/v1/${table}?${query}`, {
      method: "PATCH",
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${table}: PostgREST ${res.status}`);
  };

  // Ledger write-back for org-signed forum threads: PostgREST upsert keyed on
  // (source_type, source_id), the same row the citizen device writes for its
  // own publications.
  const recordPublications = async (rows: LedgerRow[]): Promise<void> => {
    const now = new Date().toISOString();
    const res = await fetch(`${supabaseUrl}/rest/v1/nostr_publications?on_conflict=source_type,source_id`, {
      method: "POST",
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(rows.map((r) => ({ ...r, updated_at: now }))),
    });
    if (!res.ok) throw new Error(`nostr_publications: PostgREST ${res.status} ${await res.text()}`);
  };

  const pass = async (): Promise<void> => {
    const startedAt = new Date().toISOString();
    try {
      await publishOnce({
        nodeId,
        nodeSecret,
        datasets,
        fetchRows,
        relayUrl,
        recordPublications,
        updateRow,
        insertRow,
        ...(governor ? { governor } : {}),
        ...(process.env.ORG_REGISTRY_RPC_URL && process.env.ORG_REGISTRY_ADDRESS
          ? { isOrgKeyAuthorized: orgKeyLookup(process.env.ORG_REGISTRY_RPC_URL, process.env.ORG_REGISTRY_ADDRESS) }
          : {}),
        ...(process.env.PUBLIC_BASE_URL ? { publicBase: process.env.PUBLIC_BASE_URL } : {}),
        ...(mirrorMedia ? { mirrorMedia } : {}),
        // Announce signing keys BEFORE publishing, atomically — the allow-list
        // syncer reads this file on its own schedule and must never see a half
        // write. First-pass publishes still race the syncer's next pass; that
        // resolves within one sync interval and every later pass is clean.
        onPubkeys: async (pubkeys) => {
          const body =
            "# Netizen publisher identities — GENERATED by @ortis-protocol/publisher.\n" +
            "# Merged into the relay allow-list by relay-sync (EXTRA_KEYS_FILE).\n" +
            pubkeys.join("\n") +
            "\n";
          await writeFile(`${keysFile}.tmp`, body, "utf8");
          await rename(`${keysFile}.tmp`, keysFile);
        },
        log: (m) => console.log(`[${startedAt}] ${m}`),
      });
      if (backfeedEnabled) {
        await backfeedOnce({
          relayUrl,
          cutover: backfeedCutover,
          fetchRows,
          insertRow,
          updateRow,
          log: (m) => console.log(`[${startedAt}] ${m}`),
        });
      }
    } catch (error) {
      // Fail without touching anything: the relay keeps its last-known-good
      // record, and the next tick retries.
      console.error(
        `[${startedAt}] publish pass FAILED:`,
        error instanceof Error ? error.message : error,
      );
      if (once) process.exitCode = 1;
    }
  };

  await pass();
  if (once) return;
  setInterval(() => void pass(), intervalSeconds * 1000);
}

void main().catch((error) => {
  console.error("publisher failed to start:", error);
  process.exit(1);
});
