import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderNostrPolicyAwk, renderNostrPolicyWrapper, renderBundle } from "../src/render.js";
import { RSYNC_DELETE_EXCLUDES } from "../src/executor.js";

// The rendered write policy is run with /usr/bin/awk (BWK on macOS — the same
// POSIX subset busybox awk offers on the node), over strfry-shaped input lines.

const roebel = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../protocol/examples/roebel.netizen.json", import.meta.url)),
    "utf8",
  ),
);

const hex = (c: string) => c.repeat(64);
const MEMBER = hex("a");
const CITIZEN = hex("b");
const AUTHORITY = hex("c");
const STRANGER = hex("d");

// OSP-16 app keys: APP writes for MEMBER (kinds 1, 7), APP_C for CITIZEN (kind 11),
// APP_OLD had a grant that ended, APP_X was granted by someone who is not a member.
const APP = hex("1");
const APP_C = hex("2");
const APP_OLD = hex("3");
const APP_X = hex("4");
const NOW = 1_800_000_000;
const APPKEYS_FILE = [
  "# app keys",
  `${APP} ${MEMBER} ${NOW - 1000} ${NOW + 5000} 1,7`,
  `${APP_C} ${CITIZEN} ${NOW - 1000} ${NOW + 5000} 11`,
  `${APP} ${CITIZEN} ${NOW - 1000} ${NOW + 5000} 11`,
  `${APP_OLD} ${MEMBER} ${NOW - 5000} ${NOW - 100} 1`,
  `${APP_X} ${STRANGER} ${NOW - 1000} ${NOW + 5000} 1`,
  "",
].join("\n");

let seq = 0;
/** An event signed by `appKey` with onbehalf tags for each of `members`. */
function delegated(
  appKey: string, members: string[], kind: number,
  opts: { receivedAt?: number; createdAt?: number; content?: string; extraTags?: string[][] } = {},
): string {
  const receivedAt = opts.receivedAt ?? NOW;
  const id = (++seq).toString(16).padStart(64, "0");
  const tags = [...(opts.extraTags ?? []), ...members.map((m) => ["onbehalf", m])];
  const event = { id, pubkey: appKey, created_at: opts.createdAt ?? receivedAt, kind, tags, content: opts.content ?? "hi", sig: "e".repeat(128) };
  return JSON.stringify({ type: "new", event, receivedAt, sourceType: "IP4", sourceInfo: "127.0.0.1" });
}
function line(pubkey: string, kind: number, receivedAt = 1_800_000_000, content = "hi"): string {
  const id = (++seq).toString(16).padStart(64, "0");
  const event = { id, pubkey, created_at: receivedAt, kind, tags: [], content, sig: "e".repeat(128) };
  return JSON.stringify({ type: "new", event, receivedAt, sourceType: "IP4", sourceInfo: "127.0.0.1" });
}

function run(lines: string[], agents = "", manifest = roebel): { action: string; msg?: string }[] {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  writeFileSync(join(dir, "policy.awk"), renderNostrPolicyAwk(manifest));
  writeFileSync(join(dir, "members.txt"), `# members\n${MEMBER}\n${CITIZEN.toUpperCase()}\n`);
  writeFileSync(join(dir, "citizens.txt"), `${CITIZEN}\n`);
  writeFileSync(join(dir, "publisher-keys.txt"), `# publisher\n${AUTHORITY}\n`);
  writeFileSync(join(dir, "appkeys.txt"), APPKEYS_FILE);
  const args = [
    "-v", `APPKEYS=${join(dir, "appkeys.txt")}`,
    "-v", `MEMBERS=${join(dir, "members.txt")}`,
    "-v", `CITIZENS=${join(dir, "citizens.txt")}`,
    "-v", `AUTHORITIES=${join(dir, "publisher-keys.txt")}`,
  ];
  if (agents) args.push("-v", `AGENTS=${agents}`);
  args.push("-f", join(dir, "policy.awk"));
  const r = spawnSync("/usr/bin/awk", args, { input: lines.join("\n") + "\n", encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(out.length, lines.length, "one reply per input line");
  return out;
}

const one = (l: string, agents = "") => run([l], agents)[0];

test("member kind 1 is accepted", () => {
  assert.equal(one(line(MEMBER, 1)).action, "accept");
});

test("non-member is rejected with the members message", () => {
  const r = one(line(STRANGER, 1));
  assert.equal(r.action, "reject");
  assert.match(r.msg!, /^blocked: only .+ members may publish/);
});

test("member may not sign an authority kind; the publisher key may", () => {
  const r = one(line(MEMBER, 32108));
  assert.equal(r.action, "reject");
  assert.equal(r.msg, "blocked: kind reserved for the community record");
  assert.equal(one(line(AUTHORITY, 32108)).action, "accept");
});

test("declared agent keys count as authorities", () => {
  const agent = hex("f");
  assert.equal(one(line(agent, 32108), agent).action, "accept");
});

test("member kind outside the allow-list is rejected", () => {
  const r = one(line(MEMBER, 4));
  assert.equal(r.action, "reject");
  assert.equal(r.msg, "blocked: kind not accepted here");
});

test("kind 11 needs the citizens list", () => {
  const r = one(line(MEMBER, 11));
  assert.equal(r.action, "reject");
  assert.equal(r.msg, "blocked: citizens only");
  assert.equal(one(line(CITIZEN, 11)).action, "accept");
});

test("the 21st event in a burst is rate-limited; authorities are exempt", () => {
  const burst = Array.from({ length: 21 }, () => line(MEMBER, 1));
  const out = run(burst);
  assert.ok(out.slice(0, 20).every((r) => r.action === "accept"));
  assert.equal(out[20].action, "reject");
  assert.equal(out[20].msg, "rate-limited: slow down");

  const auth = run(Array.from({ length: 30 }, () => line(AUTHORITY, 32100)));
  assert.ok(auth.every((r) => r.action === "accept"));
});

test("the bucket refills at 120/hour from receivedAt", () => {
  const t0 = 1_800_000_000;
  const lines = Array.from({ length: 20 }, () => line(MEMBER, 1, t0));
  lines.push(line(MEMBER, 1, t0 + 10)); // 10 s * 120/3600 = 0.33 token → reject
  lines.push(line(MEMBER, 1, t0 + 40)); // +1 token by now → accept
  const out = run(lines);
  assert.equal(out[20].action, "reject");
  assert.equal(out[21].action, "accept");
});

test("an oversize event is rejected", () => {
  const r = one(line(MEMBER, 1, 1_800_000_000, "x".repeat(70_000)));
  assert.equal(r.action, "reject");
  assert.equal(r.msg, "blocked: event too large");
});

test("the wrapper passes every list path; the bundle ships citizens.txt and keeps it on deploy", () => {
  const w = renderNostrPolicyWrapper();
  assert.match(w, /-v MEMBERS=\/etc\/strfry\/members\.txt/);
  assert.match(w, /-v CITIZENS=\/etc\/strfry\/citizens\.txt/);
  assert.match(w, /-v AUTHORITIES=\/etc\/strfry\/publisher-keys\.txt/);
  const b = renderBundle(roebel);
  assert.ok(b.files["strfry-policy/citizens.txt"]);
  assert.match(b.files["docker-compose.yml"], /CITIZENS_PATH: "\/etc\/strfry\/citizens\.txt"/);
  assert.ok(RSYNC_DELETE_EXCLUDES.includes("--exclude=strfry-policy/citizens.txt"));
  assert.ok(RSYNC_DELETE_EXCLUDES.includes("--exclude=strfry-policy/publisher-keys.txt"));
});

test("a member may request to vanish (kind 62)", () => {
  assert.equal(one(line(MEMBER, 62)).action, "accept");
});

test("deletions and vanish requests pass after the burst is spent", () => {
  const lines = Array.from({ length: 21 }, () => line(MEMBER, 1));
  lines.push(line(MEMBER, 5), line(MEMBER, 62), line(MEMBER, 1));
  const out = run(lines);
  assert.equal(out[20].msg, "rate-limited: slow down");
  assert.equal(out[21].action, "accept");
  assert.equal(out[22].action, "accept");
  assert.equal(out[23].action, "reject", "ordinary kinds stay limited");
});

test("the size limit measures the event, not strfry's plugin wrapper", () => {
  // Event just under the limit; the wrapper pushes the whole line past it.
  const probe = line(MEMBER, 1, 1_800_000_000, "");
  const ev = JSON.stringify(JSON.parse(probe).event);
  const fill = "x".repeat(65536 - ev.length - 10);
  const l = line(MEMBER, 1, 1_800_000_000, fill);
  const evLen = JSON.stringify(JSON.parse(l).event).length;
  assert.ok(evLen <= 65536 && l.length > 65536);
  assert.equal(one(l).action, "accept");
});

// ── OSP-16: delegated app keys ──────────────────────────────────────────────

test("an app key writes a granted kind on its member's behalf", () => {
  assert.equal(one(delegated(APP, [MEMBER], 1)).action, "accept");
  assert.equal(one(delegated(APP, [MEMBER], 7)).action, "accept");
});

test("an app key without an onbehalf tag is a stranger", () => {
  const r = one(line(APP, 1));
  assert.equal(r.action, "reject");
  assert.match(r.msg ?? "", /members may publish/);
});

test("an app key cannot name a member who did not grant it", () => {
  assert.equal(one(delegated(APP_C, [MEMBER], 1)).action, "reject");
  assert.equal(one(delegated(STRANGER, [MEMBER], 1)).action, "reject");
});

test("two onbehalf tags are refused", () => {
  assert.equal(one(delegated(APP, [MEMBER, CITIZEN], 1)).action, "reject");
});

test("an onbehalf pattern smuggled into the content or another tag does not count", () => {
  const fake = `["onbehalf","${MEMBER}"]`;
  assert.equal(one(delegated(APP, [], 1, { content: fake })).action, "reject");
  assert.equal(one(delegated(APP, [], 1, { extraTags: [["t", fake]] })).action, "reject");
  // ...and cannot turn one real tag into "two" to break a valid event either way round.
  assert.equal(one(delegated(APP, [MEMBER], 1, { content: fake })).action, "accept");
});

test("a kind the grant does not list is refused; a deletion needs no listing", () => {
  const r = one(delegated(APP, [MEMBER], 1111));
  assert.equal(r.action, "reject");
  assert.match(r.msg ?? "", /not permitted for this app/);
  assert.equal(one(delegated(APP, [MEMBER], 5)).action, "accept");
});

test("an app key can never vanish, edit the profile or grant", () => {
  for (const kind of [62, 0, 32120]) assert.equal(one(delegated(APP, [MEMBER], kind)).action, "reject", String(kind));
});

test("a member publishes a grant; the kind is accepted from members only", () => {
  assert.equal(one(line(MEMBER, 32120)).action, "accept");
  assert.equal(one(line(STRANGER, 32120)).action, "reject");
});

test("an ended grant is refused with a blocked: reason", () => {
  const r = one(delegated(APP_OLD, [MEMBER], 1));
  assert.equal(r.action, "reject");
  assert.match(r.msg ?? "", /^blocked: this app's permission has ended/);
});

test("a back-dated or far-future event is refused", () => {
  assert.equal(one(delegated(APP, [MEMBER], 1, { createdAt: NOW - 601 })).action, "reject");
  assert.equal(one(delegated(APP, [MEMBER], 1, { createdAt: NOW + 601 })).action, "reject");
  assert.equal(one(delegated(APP, [MEMBER], 1, { createdAt: NOW - 600 })).action, "accept");
});

test("a grant by someone who is not on the member list does not count", () => {
  assert.equal(one(delegated(APP_X, [STRANGER], 1)).action, "reject");
});

test("citizen-only kinds follow the member, not the app key", () => {
  assert.equal(one(delegated(APP_C, [CITIZEN], 11)).action, "accept");
  // The same app key named by two members: each event uses its own member's grant.
  assert.equal(one(delegated(APP, [CITIZEN], 11)).action, "accept");
  assert.equal(one(delegated(APP, [MEMBER], 11)).action, "reject");
});

test("delegated events count against the member's own rate limit", () => {
  const own = Array.from({ length: 20 }, () => line(MEMBER, 1));
  const out = run([...own, delegated(APP, [MEMBER], 1), delegated(APP_C, [CITIZEN], 11)]);
  assert.ok(out.slice(0, 20).every((r) => r.action === "accept"));
  assert.equal(out[20].action, "reject");
  assert.match(out[20].msg ?? "", /^rate-limited:/);
  // Another member's app is unaffected.
  assert.equal(out[21].action, "accept");
});

test("without an app keys file, members still write and app keys are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  writeFileSync(join(dir, "policy.awk"), renderNostrPolicyAwk(roebel));
  writeFileSync(join(dir, "members.txt"), `${MEMBER}\n`);
  const r = spawnSync(
    "/usr/bin/awk",
    ["-v", `MEMBERS=${join(dir, "members.txt")}`, "-v", `CITIZENS=${join(dir, "none")}`, "-v", `AUTHORITIES=${join(dir, "none")}`,
      "-v", `APPKEYS=${join(dir, "missing.txt")}`, "-f", join(dir, "policy.awk")],
    { input: [line(MEMBER, 1), delegated(APP, [MEMBER], 1)].join("\n") + "\n", encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(out.map((o) => o.action), ["accept", "reject"]);
});

const open = { ...roebel, services: { ...roebel.services, signup: { url: "https://index.example/signup" } } };

test("with open sign-up a member who is not a citizen gets a smaller budget; a citizen keeps theirs", () => {
  const accepted = (out: { action: string }[]) => out.filter((r) => r.action === "accept").length;
  const many = (key: string) => Array.from({ length: 25 }, () => line(key, 1));
  assert.equal(accepted(run(many(MEMBER), "", open)), 10);
  assert.equal(accepted(run(many(CITIZEN), "", open)), 20);
  assert.equal(accepted(run(many(MEMBER))), 20);
  // An app key does not buy a second budget.
  assert.equal(accepted(run(Array.from({ length: 25 }, () => delegated(APP, [MEMBER], 1)), "", open)), 10);
});
