#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { RelayClient } from "@ortis-protocol/nostr";
import { parseAllowList } from "./allowlist.js";
import { syncAppKeys } from "./appkeys.js";
import { syncInboxes } from "./inboxes.js";
import { createGnosisVerifier } from "./chain.js";
import { createSupabaseRegistry } from "./registry.js";
import { createRunner } from "./runner.js";
import { createSignup, createSignupServer, createSupabaseBindingStore } from "./signup.js";
import { assertDistinctPaths, syncAllowList } from "./sync.js";

/**
 * `netizen-relay-sync` — runs on the sovereign node, next to the relay.
 *
 * Pull-based on purpose: the syncer only opens outbound connections. The one
 * exception is open sign-up, which listens when SIGNUP_PORT is set, that is
 * when the manifest declares `services.signup`. Run it as a compose service; a
 * crash loop with `restart: unless-stopped` is a perfectly good supervisor.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`missing required env var: ${name}`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const registry = createSupabaseRegistry({
    url: required("SUPABASE_URL"),
    serviceKey: required("SUPABASE_SERVICE_KEY"),
  });
  const chain = createGnosisVerifier({
    rpcUrl: required("GNOSIS_RPC_URL"),
    citizenNftAddress: required("CITIZEN_NFT_ADDRESS"),
  });
  // Default matches what `netizen render` ships as strfry-policy/members.txt and
  // mounts at /etc/strfry. The currently-live Röbel box predates that naming and
  // reads citizens.txt — point ALLOWLIST_PATH at it there until it is re-applied.
  // members.txt = every bound account; citizens.txt (CITIZENS_PATH) = NFT holders only.
  const allowListPath = process.env.ALLOWLIST_PATH ?? "/etc/strfry/members.txt";
  const citizensPath = process.env.CITIZENS_PATH ?? "/etc/strfry/citizens.txt";
  try {
    assertDistinctPaths(allowListPath, citizensPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
  const intervalSeconds = Number(process.env.SYNC_INTERVAL_SECONDS ?? 300);
  const once = process.argv.includes("--once");
  // The node's own AI agents. Their Nostr key is NIP-06 derived from an agent
  // smart account, which holds no CitizenNFT — so without this they would be
  // erased from the allow-list on every pass and could never publish.
  const agentPubkeys = (process.env.AGENT_PUBKEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  // The publisher derives per-organisation identities from the node secret and
  // writes their pubkeys here. Re-read every pass: a new organisation must not
  // wait for a container restart to publish.
  const extraKeysFile = process.env.EXTRA_KEYS_FILE ?? "";

  // Delegated app keys (OSP-16). Off unless RELAY_WS is set: the pass reads
  // the grants from the relay itself. Runs after the member list is written,
  // because a grant only counts while its member is on that list.
  const relayWs = process.env.RELAY_WS ?? "";
  const appKeysPath = process.env.APPKEYS_PATH ?? "/etc/strfry/appkeys.txt";
  // Group inboxes (OSP-20): announced on the relay by members and organisations.
  const inboxesPath = process.env.INBOXES_PATH ?? "/etc/strfry/inboxes.txt";
  const reservedKinds = (process.env.RESERVED_KINDS ?? "")
    .split(",")
    .map((k) => Number(k.trim()))
    .filter((k) => Number.isInteger(k) && k > 0);
  const runAppKeyPass = async (startedAt: string): Promise<void> => {
    if (!relayWs) return;
    const client = new RelayClient(relayWs, { timeoutMs: 15_000 });
    try {
      const members = new Set(parseAllowList(await readFile(allowListPath, "utf8")));
      const result = await syncAppKeys({
        query: (filters) => client.query(filters as never),
        members,
        appKeysPath,
        reservedKinds,
        log: (message) => console.log(`[${startedAt}] ${message}`),
      });
      if (result.changed) console.log(`[${startedAt}] wrote ${result.listed} app key(s) to ${appKeysPath}`);
      // Its own try: a failure here must not look like a failed app key pass.
      try {
        const inboxes = await syncInboxes({
          query: (filters) => client.query(filters as never),
          members,
          inboxesPath,
          log: (message) => console.log(`[${startedAt}] ${message}`),
        });
        if (inboxes.changed) console.log(`[${startedAt}] wrote ${inboxes.listed} group inbox(es) to ${inboxesPath}`);
      } catch (error) {
        console.error(
          `[${startedAt}] group inbox pass FAILED — list left unchanged:`,
          error instanceof Error ? error.message : error,
        );
      }
    } catch (error) {
      // Fail closed like the member list: leave the file as it was.
      console.error(
        `[${startedAt}] app key pass FAILED — list left unchanged:`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      client.close();
    }
  };

  const runPass = async (): Promise<void> => {
    const startedAt = new Date().toISOString();
    let extraKeys: string[] = [];
    if (extraKeysFile) {
      try {
        const { readFile } = await import("node:fs/promises");
        extraKeys = (await readFile(extraKeysFile, "utf8"))
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#"));
      } catch {
        // Absent until the publisher's first pass — nothing to merge yet.
      }
    }
    try {
      const summary = await syncAllowList({
        fetchRegistry: registry,
        chain,
        allowListPath,
        citizensPath,
        alwaysAllow: [...agentPubkeys, ...extraKeys],
        log: (message) => console.log(`[${startedAt}] ${message}`),
      });
      if (summary.changed) {
        console.log(`[${startedAt}] wrote ${summary.allowed} member(s) to ${allowListPath}, ${summary.citizens} citizen(s) to ${citizensPath}`);
      }
      await runAppKeyPass(startedAt);
    } catch (error) {
      // Fail closed: log loudly, leave the allow-list untouched, try again next tick.
      console.error(
        `[${startedAt}] sync pass FAILED — allow-list left unchanged:`,
        error instanceof Error ? error.message : error,
      );
      if (once) process.exitCode = 1;
    }
  };

  const run = createRunner(runPass);
  await run();
  if (once) return;

  const signupPort = Number(process.env.SIGNUP_PORT ?? 0);
  if (signupPort) {
    // Two passes per sign-up: the first lists the new member, the second finds the
    // grant for their browser key, which the relay only accepts once they are listed.
    let second: ReturnType<typeof setTimeout> | undefined;
    const signup = createSignup({
      store: createSupabaseBindingStore({ url: required("SUPABASE_URL"), serviceKey: required("SUPABASE_SERVICE_KEY") }),
      chain,
      relayUrls: (process.env.PUBLIC_RELAY_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean),
      perConnection: Number(process.env.SIGNUP_PER_CONNECTION ?? 5),
      perDay: Number(process.env.SIGNUP_PER_DAY ?? 50),
      onChange: () => {
        void run();
        clearTimeout(second);
        second = setTimeout(() => void run(), 100_000);
      },
      log: (message) => console.log(`[${new Date().toISOString()}] ${message}`),
    });
    createSignupServer(signup).listen(signupPort, () => console.log(`sign-up listening on ${signupPort}`));
  }

  console.log(`syncing every ${intervalSeconds}s`);
  setInterval(() => {
    void run();
  }, intervalSeconds * 1000);
}

void main();
