import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  renderBundle,
  renderRoebelIdEnv,
  renderWebEnv,
  renderStrfryConf,
  renderCaddyfile,
  renderComposeYml,
  renderBootstrap,
  renderSynapseConfig,
  renderMasConfig,
  renderMatrixSecretsScript,
  collectSecretRefs,
  backupTargets,
  composeNeedsPostgres,
  renderBackupScript,
  renderRestoreScript,
  renderHardeningScript,
  renderPostgresInit,
  postgresDatabases,
  renderSecretsChecklist,
  renderPlanMd,
  plan,
} from "../src/render.js";

const roebel = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../protocol/examples/roebel.netizen.json", import.meta.url)),
    "utf8",
  ),
);

// The fixture the paymaster tranche closes a gap on: a prior tranche shipped
// a bundler that could never boot because no fixture exercised its render
// path. This one declares a real `authBridge` (netizen provider, two chains,
// signer, bundler, sponsorship, paymaster) so `netizen render` runs against
// it in the suite instead of only against synthetic per-feature fixtures.
const testnode = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../protocol/examples/testnode.netizen.json", import.meta.url)),
    "utf8",
  ),
);

// A node that declares the FULL suite, kept as its own fixture rather than
// derived from Röbel's manifest. Röbel declares only what that town actually
// runs (relay + index); deriving from it would silently drop renderer coverage
// for the workspace/Matrix/buzz surfaces every time a town's deployment shrinks.
const fullNode = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/full-node.json", import.meta.url)), "utf8"),
);

const selfHosted = {
  ...roebel,
  identity: { ...roebel.identity, idp: { ...roebel.identity.idp, hosted: "node" } },
};

// Line B: the agentic workspace (services.buzz — stock block/buzz). Declared on
// top of Röbel's manifest, same pattern as fullNode above.
const buzzNode = {
  ...roebel,
  services: {
    ...roebel.services,
    buzz: {
      url: "https://buzz.roebel.app",
      imageTag: "sha-3e48f1b",
      ownerPubkey: "a".repeat(64),
      agentPubkeys: ["b".repeat(64), "c".repeat(64)],
      secrets: {
        postgresPassword: "$BUZZ_POSTGRES_PASSWORD",
        redisPassword: "$BUZZ_REDIS_PASSWORD",
        s3AccessKey: "$BUZZ_S3_ACCESS_KEY",
        s3SecretKey: "$BUZZ_S3_SECRET_KEY",
        relayPrivateKey: "$BUZZ_RELAY_PRIVATE_KEY",
        gitHookHmac: "$BUZZ_GIT_HOOK_HMAC_SECRET",
      },
    },
  },
};

// Proof 0 (Sovereign Mecky): `ai.selfHosted` flips true, pinned roles resolve to
// the community's own GPU box, and the "image" role stays on the kie.ai path
// (not gateway-routed). "sovereign-chat" and "embed" are pinned; "chat" is a
// frontier role left pass-through, exactly like Röbel's real manifest today.
const aiManifest = {
  ...roebel,
  ai: {
    ...roebel.ai,
    selfHosted: true,
    gpuHost: "gpu.example.org",
    // Declared, never derived from gpuHost: two nodes can share one GPU rail
    // without ever sharing a gateway hostname.
    gatewayHost: "ai.example.org",
    models: {
      "sovereign-chat": "hosted_vllm/placeholder", // pinned — value is overridden by sovereignty.model
      embed: "text-embedding-3-large", // pinned — value is overridden by the fixed bge-m3 mapping
      chat: "anthropic/claude-sonnet-5", // not pinned — frontier, pass-through
      image: "nano-banana-2-lite", // never gateway-routed, regardless of pinning
    },
    sovereignty: {
      tier: "eu-gpu",
      model: "utter-project/EuroLLM-9B-Instruct",
      dataEgressPolicy: "governance-gated",
      pinnedRoles: ["sovereign-chat", "embed"],
    },
  },
};

test("roebel-id.env is generated from the manifest's relying parties", () => {
  const env = renderRoebelIdEnv(fullNode);
  assert.match(env, /NEXTCLOUD_CLIENT_ID=nextcloud/);
  assert.match(env, /NEXTCLOUD_REDIRECT_URIS=https:\/\/cloud\.roebel\.app\/apps\/user_oidc\/code/);
  assert.match(env, /MATRIX_CLIENT_ID=matrix/);
  assert.match(env, /MATRIX_REDIRECT_URIS=https:\/\/auth\.roebel\.app\/upstream\/callback\//);
  assert.match(env, /ISSUER_URL=https:\/\/id\.roebel\.app/);
});

test("web.env carries exactly the two dashboard-tile base URLs", () => {
  const env = renderWebEnv(fullNode);
  assert.match(env, /NEXT_PUBLIC_WORKSPACE_BASE_URL=https:\/\/cloud\.roebel\.app/);
  assert.match(env, /NEXT_PUBLIC_CHAT_BASE_URL=https:\/\/chat\.roebel\.app/);
});

test("the publisher gets the proposal governor from contracts when it publishes proposals", () => {
  const compose = renderBundle(roebel).files["docker-compose.yml"];
  // Röbel publishes proposals: without PROPOSAL_GOVERNOR the publisher CLI
  // refused every pass ("datasets includes 'proposals' but PROPOSAL_GOVERNOR is
  // not set"), and a pass is all-or-nothing — nothing published at all.
  assert.match(compose, /PROPOSAL_GOVERNOR: "0x5F5e499Dc1872c2Ce19a4b50cd10f680e78E3Ba3"/);
  assert.match(compose, /PUBLISH_DATASETS: "[^"]*proposals[^"]*"/);
});

test("secrets appear only as references, never resolved values", () => {
  const bundle = renderBundle(fullNode);
  // every secret the manifest names is surfaced as a ref in SECRETS.md
  // Röbel runs relay + index + signer, so the operator has seven secrets to place on the
  // box — every one of them a reference, none a value.
  assert.deepEqual(
    collectSecretRefs(roebel).sort(),
    [
      "$COORDINATOR_PUBKEY", "$GNOSIS_BUNDLER_RPC", "$GNOSIS_RPC",
      "$ROEBEL_ID_JWKS", "$SIGNER_MASTER_KEY", "$SUPABASE_URL", "$WEB_CLIENT_SECRET",
    ],
  );
  // The full suite still surfaces every secret its extra services need.
  assert.deepEqual(
    collectSecretRefs(fullNode).sort(),
    [
      "$ANTHROPIC_API_KEY", "$BUZZ_GIT_HOOK_HMAC_SECRET", "$BUZZ_MECKY_PRIVATE_KEY",
      "$BUZZ_POSTGRES_PASSWORD", "$BUZZ_REDIS_PASSWORD", "$BUZZ_RELAY_PRIVATE_KEY",
      "$BUZZ_S3_ACCESS_KEY", "$BUZZ_S3_SECRET_KEY", "$COORDINATOR_PUBKEY",
      "$GNOSIS_BUNDLER_RPC", "$GNOSIS_RPC", "$MATRIX_CLIENT_SECRET",
      "$NEXTCLOUD_CLIENT_SECRET", "$ROEBEL_ID_JWKS", "$SUPABASE_URL", "$WEB_CLIENT_SECRET",
    ],
  );
  // the keystone env references the secret, it does not inline a value
  assert.match(renderBundle(selfHosted).files["roebel-id.env"], /NEXTCLOUD_CLIENT_SECRET=\$NEXTCLOUD_CLIENT_SECRET/);
  assert.match(bundle.files["SECRETS.md"], /\$ROEBEL_ID_JWKS/);
});

test("the plan is ordered and covers every declared surface", () => {
  const ids = plan(fullNode).map((s) => s.id);
  assert.deepEqual(ids, [
    // The full-suite fixture declares no signer; the signer step is covered by
    // the signer tests further down.
    "dns", "secrets", "compose", "identity",
    "nextcloud-oidc", "mail-oidc", "wiki-oidc", "video-auth", "project-oidc",
    // Federation follows the relay: peers are mirrored into a store that only
    // exists once the node's own Nostr surface is up.
    // The indexer follows the relay: it indexes stores that must exist first.
    "mas-oidc", "nostr-relay", "buzz", "indexer", "federation", "web-env",
    // Operations come after the services exist but before "verify" — a node is
    // not verified until it is also survivable.
    "backup", "backup-offsite", "backup-restore-test", "harden", "firewall",
    "verify",
  ]);
  // the DNS step names every host the node actually needs
  // the external keystone is NOT a host that points at this box
  assert.match(plan(fullNode)[0].title, /cloud, matrix, auth, chat, relay, mail, wiki, meet, project/);
  assert.deepEqual(plan({ ...fullNode, identity: selfHosted.identity }).map((s) => s.id)[3], "roebel-id");
});

test("bundle emits the full deployable set (compose, caddy, matrix, nostr, nextcloud)", () => {
  const files = Object.keys(renderBundle(fullNode).files);
  for (const f of [
    "README.md", "bootstrap.sh", "docker-compose.yml", "Caddyfile", "web.env", "PLAN.md", "SECRETS.md",
    "mas/config.yaml", "element/config.json", "strfry.conf", "nextcloud/setup.sh",
  ]) {
    assert.ok(files.includes(f), `expected ${f} in bundle`);
  }
  // Line B rides the same bundle: a buzz-declaring node ships its membership script.
  assert.ok(Object.keys(renderBundle(buzzNode).files).includes("buzz/add-members.sh"));
});

test("the installer provisions the whole declared stack (identity, comms, workspace, AI)", () => {
  const compose = renderComposeYml(fullNode);
  assert.ok(renderComposeYml(selfHosted).includes("roebel-id:"), "self-hosted keystone is provisioned");
  // comms
  for (const s of ["synapse:", "mas:", "element:", "strfry:", "caddy:"]) {
    assert.ok(compose.includes(s), `expected service ${s}`);
  }
  // workspace suite declared by the Röbel manifest
  for (const s of ["nextcloud:", "collabora:", "xwiki:", "jitsi:", "openproject:"]) {
    assert.ok(compose.includes(s), `expected service ${s}`);
  }
  // postgres is included because Matrix/Nextcloud/XWiki/OpenProject need it
  assert.ok(compose.includes("postgres:"));
  // Line B: a buzz-declaring node gets upstream's whole bundle shape.
  const buzzCompose = renderComposeYml(buzzNode);
  for (const s of ["buzz:", "buzz-postgres:", "buzz-redis:", "buzz-minio:", "buzz-minio-init:"]) {
    assert.ok(buzzCompose.includes(s), `expected service ${s}`);
  }
});

test("services are config-gated — a node that declares nothing gets no workspace services", () => {
  const bare = {
    ...roebel,
    services: { host: roebel.services.host },
    ai: undefined,
  };
  const compose = renderComposeYml(bare);
  for (const s of ["nextcloud:", "xwiki:", "jitsi:", "openproject:", "synapse:", "strfry:", "litellm:", "buzz:", "buzz-postgres:"]) {
    assert.ok(!compose.includes(s), `did not expect ${s} in a bare node`);
  }
  assert.ok(compose.includes("caddy:"));
});

test("the Nostr members-only write policy ships WITH the node (not hand-wired)", () => {
  const b = renderBundle(roebel);
  for (const f of ["strfry-policy/policy.awk", "strfry-policy/write-policy.sh", "strfry-policy/members.txt", "strfry-policy/add-member.sh"]) {
    assert.ok(Object.keys(b.files).includes(f), `expected ${f}`);
  }
  // strfry.conf points at the rendered plugin
  assert.match(b.files["strfry.conf"], /writePolicy \{ plugin = "\/etc\/strfry\/write-policy\.sh" \}/);
  // and the relay mounts the policy DIRECTORY (inode gotcha: single-file mounts
  // break live revokes because sed -i replaces the inode)
  assert.match(b.files["docker-compose.yml"], /\.\/strfry-policy:\/etc\/strfry:ro/);
});

test("web.env carries one var per declared workspace surface", () => {
  const env = renderWebEnv(fullNode);
  for (const v of [
    "NEXT_PUBLIC_WORKSPACE_BASE_URL", "NEXT_PUBLIC_CHAT_BASE_URL", "NEXT_PUBLIC_WIKI_BASE_URL",
    "NEXT_PUBLIC_VIDEO_BASE_URL", "NEXT_PUBLIC_PROJECT_BASE_URL", "NEXT_PUBLIC_AGENTS_BASE_URL",
  ]) {
    assert.ok(env.includes(v), `expected ${v}`);
  }
  // undeclared surfaces are omitted (Röbel runs no Open-Xchange yet)
  assert.ok(!renderWebEnv(roebel).includes("NEXT_PUBLIC_WIKI_BASE_URL"), "undeclared surfaces are omitted");
});

test("an externally hosted keystone is never re-provisioned by the installer", () => {
  // Röbel runs its keystone on Fly (hosted: "external").
  const b = renderBundle(fullNode);
  assert.ok(!b.files["docker-compose.yml"].includes("roebel-id:"), "must not start a second keystone");
  assert.ok(!b.files["Caddyfile"].includes("id.roebel.app"), "must not route the external issuer locally");
  assert.ok(!Object.keys(b.files).includes("roebel-id.env"), "must not emit keystone env it does not own");
  assert.match(b.files["PLAN.md"], /hosted externally/);
  // ...but the services still point at it
  assert.match(b.files["mas/config.yaml"], /issuer: https:\/\/id\.roebel\.app/);
});

test("a node that hosts its own keystone still provisions it", () => {
  const selfHosted = { ...roebel, identity: { ...roebel.identity, idp: { ...roebel.identity.idp, hosted: "node" } } };
  const b = renderBundle({ ...fullNode, identity: selfHosted.identity });
  assert.ok(b.files["docker-compose.yml"].includes("roebel-id:"));
  assert.ok(b.files["Caddyfile"].includes("id.roebel.app"));
  assert.ok(Object.keys(b.files).includes("roebel-id.env"));
});

test("Synapse delegates ALL auth to MAS and trusts the proxy", () => {
  const c = renderSynapseConfig(fullNode);
  assert.match(c, /server_name: "roebel\.app"/);          // not matrix.roebel.app
  // Synapse REMOVED experimental_features.msc3861; newer builds reject it outright
  assert.match(c, /matrix_authentication_service:\n\s+enabled: true/);
  // the removed key must not be EMITTED (it may still be named in a comment)
  assert.ok(!/^\s*msc3861:/m.test(c), "the removed experimental key must not be emitted");
  assert.ok(!/experimental_features:/.test(c), "no experimental auth block at all");
  assert.match(c, /x_forwarded: true/);                    // real client IPs behind Caddy
  assert.match(c, /enable_registration: false/);
  assert.match(c, /password_config:\n\s+enabled: false/);  // no shadow password accounts
});

test("MAS uses the node's own keystone as the only identity source", () => {
  const c = renderMasConfig(fullNode);
  assert.ok(c.includes(`issuer: ${fullNode.identity.idp.issuer}`), "upstream = our keystone");
  assert.match(c, /passwords:\n\s+enabled: false/);
  assert.match(c, /password_registration_enabled: false/);
  // signing keys referenced by PATH — never inlined into a rendered bundle
  assert.match(c, /key_file: \/keys\/rsa\.pem/);
  assert.ok(!/BEGIN (RSA )?PRIVATE KEY/.test(c), "no key material in the bundle");
});

test("Matrix secrets are generated on the box, idempotently, never rendered", () => {
  const b = renderBundle(fullNode);
  const gen = b.files["matrix/generate-secrets.sh"];
  assert.ok(gen, "generator must ship");
  assert.match(gen, /openssl rand -hex 32/);
  assert.match(gen, /grep -q "\^\$1="/);   // only adds what is missing
  assert.match(gen, /openssl genpkey/);    // MAS signing keys
  // the rendered configs carry placeholders, not values
  assert.match(b.files["mas/config.yaml"], /\$\{MAS_ENCRYPTION_SECRET\}/);
  assert.match(b.files["synapse/homeserver.yaml"], /\$\{POSTGRES_PASSWORD\}/);
  // and the bootstrap substitutes them on the box
  assert.match(b.files["bootstrap.sh"], /envsubst < mas\/config\.yaml/);
});

test("bootstrap.sh is an idempotent apply script (docker + .env gate + compose up)", () => {
  const b = renderBootstrap(fullNode);
  assert.match(b, /command -v docker/);
  assert.match(b, /if \[ ! -f \.env \]/); // refuses to apply without secrets
  assert.match(b, /docker compose up -d/);
  // roebel declares nextcloud → the bootstrap runs its OIDC/group-folder setup
  // inside the container (idempotent, tolerates a not-yet-installed instance)
  assert.match(b, /nextcloud sh < nextcloud\/setup\.sh/);
});

test("declared openDesk tools (mail/project) get Caddy routes", () => {
  const m = {
    ...fullNode,
    services: {
      ...fullNode.services,
      workspace: { ...fullNode.services.workspace, mail: "https://mail.roebel.app", project: "https://project.roebel.app" },
    },
  };
  const caddy = renderCaddyfile(m);
  assert.match(caddy, /mail\.roebel\.app \{\n\s*reverse_proxy ox:8080/);
  assert.match(caddy, /project\.roebel\.app \{\n\s*reverse_proxy openproject:80/);
});

test("the Nostr relay is rendered and wired through Caddy + compose", () => {
  const strfry = renderStrfryConf(fullNode);
  assert.match(strfry, /name = "Röbel \/ Müritz Relay"/);
  assert.match(strfry, /port = 7777/);
  const caddy = renderCaddyfile(fullNode);
  assert.match(caddy, /relay\.roebel\.app \{\n\s*reverse_proxy strfry:7777/);
  assert.match(renderCaddyfile(selfHosted), /id\.roebel\.app \{\n\s*reverse_proxy roebel-id:3010/);
  const compose = renderComposeYml(fullNode);
  assert.match(compose, /strfry:/);
  assert.match(compose, /synapse:/);
  assert.match(renderComposeYml(selfHosted), /roebel-id:/);
});

// ---------------------------------------------------------------------------
// Operations (OSP-9). These assert the FAILURE modes, not the happy path — each
// one below corresponds to a way a backup can look successful while being useless.
// ---------------------------------------------------------------------------

test("backup targets narrow to what the node actually runs", () => {
  // An include list can filter, but must never invent a target the node lacks —
  // that would render a dump step for a container that does not exist and the
  // nightly run would report an error every night until someone muted it.
  const noRelay = { ...fullNode, services: { ...fullNode.services, chat: {} } };
  assert.deepEqual(backupTargets(fullNode), ["postgres", "nextcloud", "strfry"]);
  assert.deepEqual(backupTargets(noRelay), ["postgres", "nextcloud"]);
  const narrowed = { ...fullNode, operations: { ...fullNode.operations, backup: { ...fullNode.operations.backup, include: ["postgres"] } } };
  assert.deepEqual(backupTargets(narrowed), ["postgres"]);
});

test("postgres is dumped with pg_dump, never copied as files", () => {
  const s = renderBackupScript(roebel);
  // A snapshot of a running Postgres is crash-consistent, not transaction-
  // consistent — it can restore into a corrupt database.
  assert.match(s, /pg_dump -U postgres -Fc/);
  // Databases are enumerated live; a hardcoded list silently misses a new one.
  assert.match(s, /select datname from pg_database where not datistemplate/);
});

test("nextcloud files+db are captured in one maintenance window, and the trap always closes it", () => {
  const s = renderBackupScript(fullNode);
  assert.match(s, /maintenance:mode --on/);
  // Without the trap, a backup that dies mid-run leaves the town's cloud offline
  // until a human notices. This is the single most important line in the script.
  assert.match(s, /trap 'maintenance_off' EXIT INT TERM/);
  assert.match(s, /maintenance_off\(\)/);
});

test("strfry is exported, never file-copied (live LMDB can be torn)", () => {
  const s = renderBackupScript(roebel);
  assert.match(s, /strfry export/);
  assert.doesNotMatch(s, /cp .*strfry-db/);
  // The write allow-list is state too: losing it silently locks out every citizen.
  assert.match(s, /members\.txt/);
});

test("a zero-byte artifact is an error, not a success", () => {
  const s = renderBackupScript(roebel);
  assert.match(s, /-gt 0 \] \|\| fail "\$1 is empty"/);
  // status.json is written atomically so an agent never parses a half-written file.
  assert.match(s, /mv "\$STATUS\.tmp" "\$STATUS"/);
  assert.match(s, /"ok": \$\(\[ "\$ERRORS" -eq 0 \]/);
});

test("offsite is loud when unconfigured — silence would read as safety", () => {
  const s = renderBackupScript(roebel);
  assert.match(s, /BACKUP_RESTIC_REPOSITORY/);
  assert.match(s, /OFFSITE_STATE="unconfigured"/);
  assert.match(s, /warn "BACKUP_RESTIC_REPOSITORY/);
  // A node that declares no offsite says so in the status, rather than omitting it.
  const none = { ...roebel, operations: { ...roebel.operations, backup: { ...roebel.operations.backup, offsite: "none" } } };
  assert.match(renderBackupScript(none), /OFFSITE_STATE="disabled-by-manifest"/);
});

test("restore refuses to overwrite live data without --yes", () => {
  const s = renderRestoreScript(fullNode);
  assert.match(s, /Refusing to overwrite live data without --yes/);
  assert.match(s, /pg_restore -U postgres --clean --if-exists/);
  // Restoring files and db must re-enter the same maintenance window.
  assert.match(s, /maintenance:mode --on/);
});

test("hardening refuses to lock the operator out", () => {
  const s = renderHardeningScript(roebel);
  // Reading the EFFECTIVE config (sshd -T), because a later Include can override
  // whatever was just written into sshd_config.
  assert.match(s, /sshd -T/);
  assert.match(s, /\[ -s \/root\/\.ssh\/authorized_keys \]/);
  assert.match(s, /REFUSED: \/root\/\.ssh\/authorized_keys is empty/);
  assert.match(s, /fail2ban/);
  // ufw is never trusted: Docker bypasses it.
  assert.match(s, /does NOT protect published Docker ports/);
});

test("ops files ship in the bundle and bootstrap installs the timer", () => {
  const { files, plan: steps } = renderBundle(roebel);
  for (const f of ["ops/backup.sh", "ops/restore.sh", "ops/harden.sh", "ops/netizen-backup.timer", "ops/netizen-backup.service", "ops/README.md"]) {
    assert.ok(files[f], `missing ${f}`);
  }
  assert.match(files["ops/netizen-backup.timer"], /OnCalendar=02:30/);
  // If the box was off at 02:30, run at next boot rather than skipping the night.
  assert.match(files["ops/netizen-backup.timer"], /Persistent=true/);
  const b = renderBootstrap(roebel);
  assert.match(b, /systemctl enable --now netizen-backup\.timer/);
  assert.match(b, /bash ops\/harden\.sh/);
  // The plan names the restore test explicitly — it is the step people skip.
  assert.ok(steps.some((s) => s.id === "backup-restore-test"));
  assert.ok(steps.some((s) => s.id === "firewall"));
});

test("a node declaring no operations renders no ops files (nothing is forced)", () => {
  const bare = { ...roebel };
  delete (bare as Record<string, unknown>).operations;
  const { files } = renderBundle(bare);
  assert.equal(files["ops/backup.sh"], undefined);
  assert.doesNotMatch(renderBootstrap(bare), /netizen-backup\.timer/);
});

test("hardening never treats 'cannot measure' as 'already compliant'", () => {
  const s = renderHardeningScript(roebel);
  // REGRESSION. This shipped once and silently did nothing:
  //   sshd -T | grep -qx "passwordauthentication yes"
  // grep -q exits at the first match -> sshd takes SIGPIPE -> 141 -> `set -o
  // pipefail` promotes it to the pipeline status -> the test reads "no match" ->
  // the script printed "already off" while password auth stayed ON. Capture into
  // a variable; never pipe a long producer into an early-exiting consumer.
  // Comment lines are excluded — the fix is DOCUMENTED in a comment that names
  // the very pattern it bans, so asserting over the raw text would match itself.
  const code = s.split("\n").filter((l) => !l.trim().startsWith("#"));
  for (const producer of ["sshd -T", "ufw status"]) {
    const piped = code.filter((l) => l.includes(producer) && /\|\s*grep -q/.test(l));
    assert.deepEqual(piped, [], `${producer} must not be piped into grep -q (SIGPIPE + pipefail = fail-open)`);
  }
  // No pipe at all: `case` globbing over a captured variable. Nothing to SIGPIPE.
  assert.match(s, /sshd_effective="\$\(sshd -T 2>\/dev\/null\)"/);
  assert.match(s, /case "\$sshd_effective" in/);
  // "cannot determine" is its own branch, and it is an error.
  assert.match(s, /refusing to claim SSH is hardened/);
  // Applying is not the same as working: assert the end state, and exit non-zero.
  assert.match(s, /but sshd does not report password auth off/);
  assert.match(s, /exit "\$HARDEN_ERRORS"/);
  assert.match(s, /ERROR: fail2ban is not active/);
});

test("a hardening failure makes `netizen up` exit non-zero", () => {
  const b = renderBootstrap(roebel);
  assert.match(b, /bash ops\/harden\.sh \|\| HARDEN_RC=\$\?/);
  // Reported at the end, so the rest of the node still finishes converging.
  assert.match(b, /exit "\$\{HARDEN_RC:-0\}"/);
});

test("strfry uses the absolute binary path and tolerates a legitimately empty relay", () => {
  const s = renderBackupScript(roebel);
  // The official strfry image does NOT put the binary on PATH; `strfry export`
  // fails with "executable file not found". Found by running the real backup.
  assert.match(s, /dc exec -T strfry \/app\/strfry export/);
  // A members-only relay with an empty allow-list has zero events. That is a
  // healthy state, not a backup failure — alarming on it nightly trains people
  // to ignore the alarm that matters.
  assert.match(s, /record_allow_empty "strfry-events\.jsonl\.gz"/);
  assert.match(s, /"relayEvents": \$RELAY_EVENTS/);
  // Database dumps get the strict treatment: empty is always failure.
  assert.match(s, /record "pg-\$db\.dump"/);
  assert.match(s, /\|\| fail "\$1 is empty"/);
});

test("the allow-list syncer is rendered as a node service, not hand-wired", () => {
  const compose = renderComposeYml(roebel);
  assert.match(compose, /relay-sync:/);
  // The relay reads the policy dir :ro; the syncer needs the SAME dir writable.
  assert.match(compose, /"\.\/strfry-policy:\/etc\/strfry"/);
  assert.match(compose, /"\.\/strfry-policy:\/etc\/strfry:ro"/);
  // The service-role key is referenced from the box's .env, never inlined.
  assert.match(compose, /SUPABASE_SERVICE_KEY: "\$\{SUPABASE_SERVICE_KEY\}"/);
  assert.match(compose, /CITIZEN_NFT_ADDRESS: "0x59aA26f499D7C2B3EC2c8524Ed06F54fc4E85dE5"/);
  // Declared agent keys reach the syncer, so agents keep relay write access.
  assert.match(compose, /AGENT_PUBKEYS:/);

  // No backend declared => no syncer (there is no registry to read).
  const noBackend = { ...roebel, services: { ...roebel.services, backend: undefined } };
  assert.doesNotMatch(renderComposeYml(noBackend), /relay-sync:/);
});

test("declared agent pubkeys are passed through to the syncer", () => {
  const withAgent = {
    ...roebel,
    agents: { ...roebel.agents, a2a: { ...roebel.agents.a2a, relayPubkeys: ["a".repeat(64), "b".repeat(64)] } },
  };
  assert.match(renderComposeYml(withAgent), new RegExp(`AGENT_PUBKEYS: "${"a".repeat(64)},${"b".repeat(64)}"`));
});

test("a declared watcher becomes a rendered service, not a hand-started container", () => {
  const withWatcher = {
    ...roebel,
    agents: {
      ...roebel.agents,
      watcher: { agent: "mecky", displayName: "Mecky", model: "claude-sonnet-5", perAuthorPerHour: 5, perDay: 100 },
    },
  };
  const compose = renderComposeYml(withWatcher);
  assert.match(compose, /agent-watcher:/);
  assert.match(compose, /AGENT_NAME: "mecky"/);
  assert.match(compose, /AGENT_DISPLAY_NAME: "Mecky"/);
  assert.match(compose, /ANTHROPIC_MODEL: "claude-sonnet-5"/);
  assert.match(compose, /AGENT_PER_AUTHOR_PER_HOUR: "5"/);
  assert.match(compose, /AGENT_PER_DAY: "100"/);
  // Secrets are compose-interpolated from the box's .env, never inlined —
  // and ONLY the two the watcher needs. The old hand-rolled `docker run
  // --env-file .env` handed the agent the Supabase service key too.
  assert.match(compose, /ANTHROPIC_API_KEY: "\$\{ANTHROPIC_API_KEY\}"/);
  assert.match(compose, /NODE_AGENT_SECRET: "\$\{NODE_AGENT_SECRET\}"/);
  const watcherBlock = compose.slice(compose.indexOf("agent-watcher:"));
  const nextService = watcherBlock.slice(watcherBlock.indexOf("\n  "));
  assert.ok(
    !watcherBlock.slice(0, watcherBlock.length - nextService.length).includes("SUPABASE"),
    "the watcher must not receive Supabase credentials",
  );

  // No watcher declared => no service. The stray-duplicate failure mode was a
  // watcher existing outside the declaration.
  const withoutWatcher = { ...roebel, agents: { ...roebel.agents, watcher: undefined } };
  assert.doesNotMatch(renderComposeYml(withoutWatcher), /agent-watcher:/);

  // No relay => nothing to watch; declaring a watcher renders nothing.
  const noNostr = {
    ...withWatcher,
    services: { ...withWatcher.services, chat: { ...withWatcher.services.chat, nostr: undefined } },
  };
  assert.doesNotMatch(renderComposeYml(noNostr), /agent-watcher:/);
});

test("a declared publisher becomes a rendered service wired into the allow-list", () => {
  const withPublisher = {
    ...roebel,
    services: { ...roebel.services, publisher: { datasets: ["events", "cinema", "orgs"], intervalSeconds: 600 } },
  };
  const compose = renderComposeYml(withPublisher);
  assert.match(compose, /publisher:/);
  assert.match(compose, /PUBLISH_DATASETS: "events,cinema,orgs"/);
  assert.match(compose, /PUBLISH_INTERVAL_SECONDS: "600"/);
  // Identity root and dataset read come from the box's .env, never inlined.
  assert.match(compose, /NODE_AGENT_SECRET: "\$\{NODE_AGENT_SECRET\}"/);
  // The syncer merges the publisher's derived org keys every pass.
  assert.match(compose, /EXTRA_KEYS_FILE: "\/etc\/strfry\/publisher-keys\.txt"/);

  // Not declared => not rendered, and the syncer has no extra-keys file.
  const plain = renderComposeYml({
    ...roebel,
    services: { ...roebel.services, publisher: undefined },
  });
  assert.doesNotMatch(plain, /publisher:/);
  assert.doesNotMatch(plain, /EXTRA_KEYS_FILE/);
});

// ---- Line B: the agentic workspace (services.buzz — stock block/buzz) ----


test("a declared buzz workspace renders upstream's bundle shape, pinned and closed", () => {
  const compose = renderComposeYml(buzzNode);
  // The five services, sidecars buzz- prefixed (postgres already names the shared DB).
  for (const svc of ["buzz:", "buzz-postgres:", "buzz-redis:", "buzz-minio:", "buzz-minio-init:"]) {
    assert.match(compose, new RegExp(`^  ${svc}`, "m"));
  }
  // Pinned image — never main/latest.
  assert.match(compose, /image: ghcr\.io\/block\/buzz:sha-3e48f1b/);
  // Closed-relay mode with the manifest's owner bootstrapped.
  assert.match(compose, /BUZZ_REQUIRE_RELAY_MEMBERSHIP: "true"/);
  assert.match(compose, new RegExp(`RELAY_OWNER_PUBKEY: "${"a".repeat(64)}"`));
  // Secrets stay compose-interpolated references to the box's .env.
  assert.match(compose, /BUZZ_RELAY_PRIVATE_KEY: "\$\{BUZZ_RELAY_PRIVATE_KEY\}"/);
  assert.match(compose, /DATABASE_URL: "postgres:\/\/buzz:\$\{BUZZ_POSTGRES_PASSWORD\}@buzz-postgres:5432\/buzz"/);
  // Never env_file for a third-party container — vars are enumerated.
  assert.doesNotMatch(compose, /buzz[\s\S]{0,400}env_file/);
  // Buzz 17-alpine Postgres, isolated from the shared postgres:16.
  assert.match(compose, /image: postgres:17-alpine/);
  // State in named volumes so rsync --delete never touches it.
  for (const vol of ["buzz_git_data:", "buzz_pg_data:", "buzz_redis_data:", "buzz_minio_data:"]) {
    assert.match(compose, new RegExp(`^  ${vol}`, "m"));
  }
});

test("buzz gets its Caddy vhost, dns entry, plan step and web tile", () => {
  assert.match(renderCaddyfile(buzzNode), /buzz\.roebel\.app \{\n  reverse_proxy buzz:3000\n\}/);
  const steps = plan(buzzNode);
  assert.ok(steps.some((s) => s.id === "buzz" && s.phase === "workspace"));
  assert.match(steps.find((s) => s.id === "dns")!.title, /buzz/);
  assert.match(renderWebEnv(buzzNode), /NEXT_PUBLIC_BUZZ_BASE_URL=https:\/\/buzz\.roebel\.app/);
});

test("manifest-declared agent keys become the add-members script; humans-only ships none", () => {
  const bundle = renderBundle(buzzNode);
  const script = bundle.files["buzz/add-members.sh"];
  assert.ok(script);
  assert.match(script, new RegExp(`add-member --pubkey "${"b".repeat(64)}"`));
  assert.match(script, new RegExp(`add-member --pubkey "${"c".repeat(64)}"`));
  // The six refs surface for the operator checklist.
  for (const ref of [
    "$BUZZ_POSTGRES_PASSWORD",
    "$BUZZ_REDIS_PASSWORD",
    "$BUZZ_S3_ACCESS_KEY",
    "$BUZZ_S3_SECRET_KEY",
    "$BUZZ_RELAY_PRIVATE_KEY",
    "$BUZZ_GIT_HOOK_HMAC_SECRET",
  ]) {
    assert.ok(bundle.secretRefs.includes(ref), `missing ${ref}`);
  }
  const humansOnly = {
    ...buzzNode,
    services: { ...buzzNode.services, buzz: { ...buzzNode.services.buzz, agentPubkeys: [] } },
  };
  assert.equal(renderBundle(humansOnly).files["buzz/add-members.sh"], undefined);
});

// ---- Resident agents (services.buzz.acpAgents — Autar M1) ----

const residentNode = {
  ...buzzNode,
  services: {
    ...buzzNode.services,
    buzz: {
      ...buzzNode.services.buzz,
      acpAgents: [
        {
          name: "mecky",
          privateKey: "$BUZZ_MECKY_PRIVATE_KEY",
          anthropicApiKey: "$ANTHROPIC_API_KEY",
          image: "netizen/buzz-acp:v0.5.2",
        },
      ],
    },
  },
};

test("a declared resident agent renders its 24/7 harness container", () => {
  const compose = renderComposeYml(residentNode);
  assert.match(compose, /^  buzz-acp-mecky:/m);
  // Our once-built runtime image, pinned.
  assert.match(compose, /image: netizen\/buzz-acp:v0\.5\.2/);
  // Key and model credential stay compose-interpolated refs to the box's .env.
  assert.match(compose, /BUZZ_PRIVATE_KEY: "\$\{BUZZ_MECKY_PRIVATE_KEY\}"/);
  assert.match(compose, /ANTHROPIC_API_KEY: "\$\{ANTHROPIC_API_KEY\}"/);
  // Internal relay URL — a resident agent never depends on public DNS.
  assert.match(compose, /BUZZ_RELAY_URL: "ws:\/\/buzz:3000"/);
  assert.match(compose, /BUZZ_ACP_AGENT_COMMAND: "claude-agent-acp"/);
  // Working memory in a named volume, out of rsync's reach.
  assert.match(compose, /^  buzz_acp_mecky_data:/m);
  // The plan step names the resident agent.
  const step = plan(residentNode).find((s) => s.id === "buzz")!;
  assert.match(step.title, /resident 24\/7: mecky/);
  // Both refs surface in the operator checklist.
  const bundle = renderBundle(residentNode);
  assert.ok(bundle.secretRefs.includes("$BUZZ_MECKY_PRIVATE_KEY"));
  assert.ok(bundle.secretRefs.includes("$ANTHROPIC_API_KEY"));
});

test("no resident agents declared — no harness container renders", () => {
  const compose = renderComposeYml(buzzNode);
  assert.doesNotMatch(compose, /buzz-acp-/);
  assert.doesNotMatch(compose, /buzz_acp_/);
  assert.doesNotMatch(plan(buzzNode).find((s) => s.id === "buzz")!.title, /resident/);
});

test("buzz is config-gated — an undeclared workspace changes nothing", () => {
  // The canonical Röbel manifest now declares buzz, so the baseline is a
  // variant with it stripped — the assertion stays: no declaration, no trace.
  const { buzz: _buzz, ...servicesWithoutBuzz } = roebel.services;
  const noBuzz = { ...roebel, services: servicesWithoutBuzz };
  const compose = renderComposeYml(noBuzz);
  assert.doesNotMatch(compose, /buzz/i);
  assert.doesNotMatch(renderCaddyfile(noBuzz), /buzz/i);
  assert.equal(renderBundle(noBuzz).files["buzz/add-members.sh"], undefined);
  assert.ok(!plan(noBuzz).some((s) => s.id === "buzz"));
});

test("a vault: secret ref fails at render time, not on the box", () => {
  const vaultNode = {
    ...buzzNode,
    services: {
      ...buzzNode.services,
      buzz: {
        ...buzzNode.services.buzz,
        secrets: { ...buzzNode.services.buzz.secrets, redisPassword: "vault:kv/buzz/redis" },
      },
    },
  };
  assert.throws(() => renderComposeYml(vaultNode), /redisPassword/);
});

// A relay + index node — no Nextcloud, no Matrix — is the schema's own "minimum
// viable node". It still needs Postgres, because the indexer keeps its derived
// index there. postgresDatabases() knew that; composeNeedsPostgres() did not,
// so the renderer emitted an indexer pointing at a postgres host it never
// created. Röbel ran Nextcloud, which masked it until the node was trimmed.
const relayOnly = {
  ...roebel,
  services: {
    host: roebel.services.host,
    chat: { nostr: roebel.services.chat.nostr },
    backend: roebel.services.backend,
    indexer: roebel.services.indexer,
    publisher: roebel.services.publisher,
  },
};

test("a node with an indexer but no workspace still gets Postgres", () => {
  assert.deepEqual(postgresDatabases(relayOnly), ["indexer"]);
  assert.equal(composeNeedsPostgres(relayOnly), true);
  const compose = renderComposeYml(relayOnly);
  assert.match(compose, /^ {2}postgres:/m);
  // and the indexer's DATABASE_URL must name a host the compose file defines
  assert.match(compose, /DATABASE_URL: "postgres:\/\/indexer:.*@postgres:5432\/indexer"/);
});

test("backup covers the indexer database on a relay-only node", () => {
  // Without Postgres in the target list the nightly run would back up the
  // events but not the index built from them.
  assert.deepEqual(backupTargets(relayOnly), ["postgres", "strfry"]);
});

test("a relay-only node's plan has no workspace steps", () => {
  // A plan step is an instruction to run something the bundle ships. Röbel keeps
  // its Nextcloud relying party registered on the external keystone, but no
  // longer deploys Nextcloud — so the step told the operator to run
  // nextcloud/setup.sh, a file this bundle does not contain.
  const ids = plan(relayOnly).map((s) => s.id);
  assert.equal(ids.includes("nextcloud-oidc"), false);
  assert.ok(ids.includes("nostr-relay"));
  assert.ok(ids.includes("indexer"));
  assert.equal(
    plan(relayOnly).some((s) => s.phase === "workspace"),
    false,
  );
  // and the bundle really has no such script to run
  assert.equal(renderBundle(relayOnly).files["nextcloud/setup.sh"], undefined);
});

test("SECRETS.md names every variable the compose file interpolates", () => {
  // The manifest walk only sees $REFS written in the manifest. Services get env
  // vars the manifest never names (the indexer's POSTGRES_PASSWORD, relay-sync's
  // SUPABASE_SERVICE_KEY), and an operator who follows SECRETS.md and stops
  // brings the box up with those services crash-looping — which is how the
  // relay's allow-list stayed empty and nobody could publish.
  const md = renderBundle(relayOnly).files["SECRETS.md"];
  const compose = renderComposeYml(relayOnly);
  const referenced = [...new Set([...compose.matchAll(/\$\{([A-Z0-9_]{4,})\}/g)].map((x) => x[1]))];
  assert.ok(referenced.includes("SUPABASE_SERVICE_KEY"), "fixture should exercise the gap");
  for (const name of referenced) {
    assert.ok(md.includes(name), `SECRETS.md never mentions ${name}`);
  }
});

test("the federation mirror's volume is chowned before strfry starts", () => {
  // The strfry image ships /app/strfry-db owned by uid 1000, so Docker gives the
  // main relay's named volume that ownership for free. The mirror mounts at
  // /app/mirror-db, a path the image does NOT contain, so Docker creates it
  // fresh and root-owned and strfry dies with `mdb_env_open: Permission denied`.
  // Observed on the 2026-09-04 rebuild: every container came up except mirror.
  const sh = renderBootstrap(relayOnly);
  assert.match(sh, /_mirror_db:\/(data|db)/);
  assert.match(sh, /chown -R 1000:1000/);
});

test("a node with no peers has no mirror volume to chown", () => {
  const noPeers = { ...relayOnly, peers: [] };
  // The deletion queue is chowned on every relay node; only the MIRROR volume is peer-only.
  assert.equal(/_mirror_db:/.test(renderBootstrap(noPeers)), false);
});

test("pinned AI roles route to the node's own GPU host; frontier roles stay pass-through", () => {
  const y = renderBundle(aiManifest).files["ai/litellm.yaml"];
  assert.match(y, /model_name: sovereign-chat/);
  assert.match(y, /model: hosted_vllm\/utter-project\/EuroLLM-9B-Instruct/);
  assert.match(y, /api_base: https:\/\/gpu\.example\.org\/v1/);
  assert.match(y, /api_key: os\.environ\/VLLM_API_KEY/);
  // embed is pinned but maps to the fixed local embedding model, not sovereignty.model.
  // The gateway authenticates to TEI's front door with the shared bearer key
  // (TEI itself has no auth, so the Caddyfile in front of it enforces this).
  assert.match(y, /model_name: embed/);
  assert.match(y, /model: openai\/bge-m3/);
  assert.match(y, /api_base: https:\/\/gpu\.example\.org\/embed\/v1/);
  assert.match(
    y,
    /model_name: embed\n {4}litellm_params:\n {6}model: openai\/bge-m3\n {6}api_base: https:\/\/gpu\.example\.org\/embed\/v1\n {6}api_key: os\.environ\/VLLM_API_KEY/,
  );
  // a non-pinned role passes through with its declared provider-prefixed id
  assert.match(y, /model_name: chat/);
  assert.match(y, /model: anthropic\/claude-sonnet-5/);
  // the gateway's own master key, never the model keys, lives here
  assert.match(y, /master_key: os\.environ\/LITELLM_MASTER_KEY/);
  // image generation is not gateway-routed (stays on the kie.ai path)
  assert.ok(!y.includes("model_name: image"), "image must not appear in the gateway's model_list");
});

test("the AI gateway gets a database for virtual keys (its own role, never the superuser) and a public vhost", () => {
  const b = renderBundle(aiManifest).files;
  assert.match(b["docker-compose.yml"], /litellm:[\s\S]*DATABASE_URL/);
  // Its OWN role — connecting as the Postgres superuser would be a privilege
  // escalation no other service on this node is granted.
  assert.match(b["docker-compose.yml"], /DATABASE_URL: "postgres:\/\/litellm:\$\{POSTGRES_PASSWORD\}@postgres\/litellm"/);
  assert.match(b["docker-compose.yml"], /litellm:[\s\S]*depends_on: \[postgres\]/);
  // The vhost hostname is DECLARED (ai.gatewayHost), never derived from gpuHost —
  // two nodes sharing one GPU rail must not end up with the same gateway name.
  assert.match(b["Caddyfile"], /ai\.example\.org[\s\S]*reverse_proxy litellm:4000/);
});

test("litellm is an internet-fronted third-party container and gets an explicit env allowlist, never the whole node .env", () => {
  const compose = renderBundle(aiManifest).files["docker-compose.yml"];
  // Bounded by the next TOP-LEVEL (2-space-indent) service key or the
  // `volumes:` section — NOT just the next newline, which would cut the
  // block off after its first (4-space-indent) line.
  const match = compose.match(/ {2}litellm:[\s\S]*?(?=\n {2}\S|\nvolumes:)/);
  assert.ok(match, "expected a litellm service block in docker-compose.yml");
  const block = match![0];
  // The actual compose directive shape, not just the substring "env_file" —
  // a comment nearby may legitimately say why it's absent.
  assert.doesNotMatch(
    block,
    /env_file: \[/,
    "litellm must not receive the node's whole .env — it must not see the signer/agent secrets",
  );
  assert.match(block, /LITELLM_MASTER_KEY: "\$\{LITELLM_MASTER_KEY\}"/);
  assert.match(block, /VLLM_API_KEY: "\$\{VLLM_API_KEY\}"/);
  assert.match(block, /ANTHROPIC_API_KEY: "\$\{ANTHROPIC_API_KEY\}"/);
  assert.match(block, /DATABASE_URL: "postgres:\/\/litellm:\$\{POSTGRES_PASSWORD\}@postgres\/litellm"/);
});

test("litellm gets a role + database through the SAME mechanism as indexer/openproject, not a bespoke step", () => {
  // No workspace, no chat — nothing else in this manifest would otherwise pull
  // Postgres into the stack. The gateway's virtual keys must still get one.
  const aiOnly = { ...roebel, services: { host: roebel.services.host }, ai: aiManifest.ai };
  assert.deepEqual(postgresDatabases(aiOnly), ["litellm"]);
  const compose = renderComposeYml(aiOnly);
  assert.ok(compose.includes("postgres:"), "Postgres must be included for the AI gateway alone");
  assert.ok(compose.includes("litellm:"));
  const init = renderPostgresInit(aiOnly);
  assert.match(init, /ensure_role litellm/);
  assert.match(init, /ensure_db litellm "CREATE DATABASE litellm OWNER litellm"/);
  const bundle = renderBundle(aiOnly);
  assert.ok(bundle.files["postgres/init/01-databases.sh"], "postgres init script must ship");
  // No bespoke CREATE DATABASE step in bootstrap.sh — the generic ensure_role/
  // ensure_db mechanism (run from 01-databases.sh) is the only place this happens.
  assert.doesNotMatch(bundle.files["bootstrap.sh"], /CREATE DATABASE litellm/);
});

test("a selfHosted gateway with no declared gatewayHost renders no ai vhost", () => {
  // Declaring the hostname IS the authorisation to serve it — selfHosted alone
  // must not conjure one up.
  const noGatewayHost = { ...aiManifest, ai: { ...aiManifest.ai, gatewayHost: undefined } };
  assert.doesNotMatch(renderCaddyfile(noGatewayHost), /reverse_proxy litellm:4000/);
});

test("a node with no AI gateway declares no litellm role/database and no ai.<domain> vhost", () => {
  const noAi = { ...roebel, ai: undefined };
  assert.ok(!postgresDatabases(noAi).includes("litellm"));
  assert.doesNotMatch(renderCaddyfile(noAi), /reverse_proxy litellm:4000/);
  assert.doesNotMatch(renderComposeYml(noAi), /litellm:/);
});

test("a self-hosted AI node surfaces its three AI secrets in the operator checklist, with generation hints", () => {
  // These three never appear as a literal $VAR string anywhere in the manifest
  // (they are compose-interpolated names baked into the renderer), so without
  // this they would be invisible to collectSecretRefs / SECRETS.md / doctor —
  // a stranger stands up the gateway and has no idea these three exist.
  const refs = collectSecretRefs(aiManifest);
  assert.ok(refs.includes("$LITELLM_MASTER_KEY"));
  assert.ok(refs.includes("$VLLM_API_KEY"));
  assert.ok(refs.includes("$ANTHROPIC_API_KEY"));

  const checklist = renderBundle(aiManifest).files["SECRETS.md"];
  assert.match(checklist, /\$LITELLM_MASTER_KEY.*openssl rand -hex 32/);
  assert.match(checklist, /\$VLLM_API_KEY.*openssl rand -hex 32/);
  assert.match(checklist, /\$VLLM_API_KEY.*same value on (the )?node and GPU box/i);
  assert.match(checklist, /\$ANTHROPIC_API_KEY.*Anthropic console/);

  // Not self-hosted => these are not manufactured out of nowhere.
  assert.ok(!collectSecretRefs(roebel).includes("$LITELLM_MASTER_KEY"));
  assert.ok(!collectSecretRefs(roebel).includes("$VLLM_API_KEY"));
  assert.ok(!collectSecretRefs(roebel).includes("$ANTHROPIC_API_KEY"));
});

// ---------------------------------------------------------------------------
// GPU-box bundle (A3): the box that actually serves the pinned roles. Deliberately
// dumb and replaceable — models in, tokens out — separate from the node box that
// LiteLLM (the gateway) runs on.
// ---------------------------------------------------------------------------

test("renders a self-contained GPU-box bundle when ai.selfHosted and gpuHost is declared", () => {
  const files = renderBundle(aiManifest).files;
  const compose = files["ai-gpu/docker-compose.yml"];
  assert.match(compose, /vllm\/vllm-openai/);
  assert.match(compose, /--model utter-project\/EuroLLM-9B-Instruct/);
  assert.match(compose, /--quantization fp8/);
  assert.match(compose, /--max-model-len 16384/);
  assert.match(compose, /--gpu-memory-utilization 0\.90/);
  assert.match(compose, /--api-key \$\{VLLM_API_KEY\}/);
  assert.match(compose, /text-embeddings-inference/);
  assert.match(compose, /BAAI\/bge-m3/);
  // GPU reservation for vllm, and the three named volumes.
  assert.match(compose, /deploy:[\s\S]*reservations:[\s\S]*driver: nvidia[\s\S]*capabilities: \[gpu\]/);
  assert.match(compose, /hf_cache:/);
  assert.match(compose, /tei_cache:/);
  assert.match(compose, /caddy_data:/);
  // Caddy is the only thing exposed to the internet on this box.
  assert.match(compose, /ports: \["80:80", "443:443"\]/);

  // TEI has no auth of its own — anyone reaching /embed/* could otherwise run
  // free embeddings on the customer's GPU. The bearer key gates it before the
  // request ever reaches TEI; a request without it is refused, not proxied.
  const caddyfile = files["ai-gpu/Caddyfile"];
  assert.match(caddyfile, /gpu\.example\.org[\s\S]*@embedAuthed/);
  assert.match(caddyfile, /path \/embed\/\*/);
  assert.match(caddyfile, /header Authorization "Bearer \{\$VLLM_API_KEY\}"/);
  assert.match(caddyfile, /handle @embedAuthed \{\n\s*uri strip_prefix \/embed\n\s*reverse_proxy tei:80/);
  assert.match(caddyfile, /handle \/embed\/\* \{\n\s*respond 401\n\s*\}/);
  assert.match(caddyfile, /reverse_proxy vllm:8000/);
  // Caddy needs the env to resolve {$VLLM_API_KEY} in its own matcher.
  assert.match(compose, /caddy:[\s\S]*env_file: \["\.\/\.env"\]/);

  const bootstrap = files["ai-gpu/bootstrap.sh"];
  assert.match(bootstrap, /nvidia-container-toolkit/);
  assert.match(bootstrap, /command -v nvidia-ctk/);
  assert.match(bootstrap, /nvidia-ctk runtime configure --runtime=docker && systemctl restart docker/);
  assert.match(bootstrap, /docker compose up -d/);

  assert.match(files["ai-gpu/.env.example"], /VLLM_API_KEY=replace-me/);
});

test("no GPU-box bundle when gpuHost is undeclared, even if ai.selfHosted", () => {
  // selfHosted alone must not conjure up a box to deploy to — same rule as the
  // gateway vhost above: declaring the hostname IS the authorisation to serve it.
  const noGpuHost = { ...aiManifest, ai: { ...aiManifest.ai, gpuHost: undefined } };
  const files = renderBundle(noGpuHost).files;
  assert.ok(!files["ai-gpu/docker-compose.yml"]);
  assert.ok(!files["ai-gpu/Caddyfile"]);
  assert.ok(!files["ai-gpu/bootstrap.sh"]);
  assert.ok(!files["ai-gpu/.env.example"]);
});

test("no GPU-box bundle when AI is not self-hosted", () => {
  const files = renderBundle(roebel).files;
  assert.ok(!files["ai-gpu/docker-compose.yml"]);
});

// ---------------------------------------------------------------------------
// Node signer (OSP-1, Accounts spec §3.2). Röbel's real manifest DOES declare
// a signer as of Phase A (provider stays "thirdweb" — citizens still hold
// thirdweb accounts; the signer is the netizen-side custody rail alongside
// it). These tests build their own `authBridge` variant rather than mutating
// the fixture every other test reads, and use `withoutSigner` below wherever
// the point is specifically the ABSENCE of a signer declaration.
// ---------------------------------------------------------------------------

const withSigner = {
  ...roebel,
  identity: {
    ...roebel.identity,
    authBridge: {
      provider: "netizen",
      chain: 100,
      accountType: "erc4337-smart",
      chains: [100],
      signer: { enabled: true, url: "https://signer.test.node", masterKey: "$SIGNER_MASTER_KEY" },
    },
  },
};

/** Röbel's manifest as it was BEFORE Phase A declared a signer — still needed as the
 *  "nothing declared" fixture now that the real manifest has one. */
const withoutSigner = (() => {
  const { signer: _signer, ...authBridge } = roebel.identity.authBridge as Record<string, unknown>;
  return { ...roebel, identity: { ...roebel.identity, authBridge } };
})();

test("a declared, enabled signer becomes a rendered service — no hand-wired custody", () => {
  const compose = renderComposeYml(withSigner);
  assert.match(compose, /  signer:/);
  // Env passthrough of the FIXED var name the signer binary reads — never the
  // manifest's own secretRef string, and never a resolved literal value.
  assert.match(compose, /SIGNER_MASTER_KEY: "\$\{SIGNER_MASTER_KEY\}"/);
  assert.match(compose, /OIDC_ISSUER: "https:\/\/id\.roebel\.app"/);
  // A volume for SIGNER_STATE_PATH, both the mount and the top-level declaration.
  assert.match(compose, /"signer_state:\/data"/);
  assert.match(compose, /^ {2}signer_state:$/m);

  const bundle = renderBundle(withSigner);
  assert.match(bundle.files["SECRETS.md"], /\$SIGNER_MASTER_KEY.*openssl rand -hex 32/);
  assert.match(bundle.files["PLAN.md"], /signer/i);

  // No signer declared (the signer-free variant of Röbel's manifest) => no service, no volume.
  assert.doesNotMatch(renderComposeYml(withoutSigner), /  signer:/);
  assert.doesNotMatch(renderComposeYml(withoutSigner), /signer_state/);
});

test("the signer's audience is its own url — otherwise it accepts any token from its issuer", () => {
  // OIDC_AUDIENCE is optional in the signer binary (cli.ts's `new OidcTokenVerifier({ issuer,
  // audience })`), so a rendered signer WITHOUT it verifies only `iss` — and happily accepts
  // Nextcloud's or Matrix's ID token. Deriving the value from signer.url is what keeps the
  // keystone's SIGNER_RESOURCE_URL allowlist and the signer's own check from drifting apart.
  const compose = renderComposeYml(withSigner);
  assert.match(compose, /OIDC_AUDIENCE: "https:\/\/signer\.test\.node"/);
});

test("a signer with no public url gets no audience, and does not crash", () => {
  // Internal-only signer: nothing outside the box can reach it to present a token, so there
  // is no audience to bind. Mirrors the Caddy-vhost case directly below.
  const noUrl = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        provider: "netizen",
        signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
      },
    },
  };
  assert.doesNotMatch(renderComposeYml(noUrl), /OIDC_AUDIENCE/);
});

test("an explicitly disabled signer renders no service, but a masterKey is still required if enabled later", () => {
  const disabled = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, provider: "netizen", signer: { enabled: false } },
    },
  };
  assert.doesNotMatch(renderComposeYml(disabled), /  signer:/);
  assert.doesNotMatch(renderPlanMd(disabled), /signer/i);
});

test("signer.enabled without a masterKey fails render with a clear error", () => {
  const noKey = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, provider: "netizen", signer: { enabled: true } },
    },
  };
  assert.throws(() => renderComposeYml(noKey), /authBridge\.signer is enabled but declares no masterKey/);
  // A signer with no `enabled` key at all defaults to enabled (per the schema
  // comment), so it must fail the same way.
  const noKeyImplicitlyEnabled = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, provider: "netizen", signer: { url: "https://signer.test.node" } },
    },
  };
  assert.throws(() => renderComposeYml(noKeyImplicitlyEnabled), /masterKey/);
});

test("a declared signer.url gets its own Caddy vhost, like every other public service", () => {
  const caddy = renderCaddyfile(withSigner);
  assert.match(caddy, /signer\.test\.node \{\n\s*reverse_proxy signer:8788\n\}/);

  // No signer.url declared (signer runs internal-only) => no vhost, but no crash either.
  const noUrl = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: { ...roebel.identity.authBridge, provider: "netizen", signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" } },
    },
  };
  assert.doesNotMatch(renderCaddyfile(noUrl), /reverse_proxy signer:8788/);

  // The signer-free variant of Röbel's manifest obviously gets none either.
  assert.doesNotMatch(renderCaddyfile(withoutSigner), /reverse_proxy signer:8788/);
});

test("a disabled signer gets no Caddy vhost even if a url happens to be declared", () => {
  const disabledWithUrl = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        provider: "netizen",
        signer: { enabled: false, url: "https://signer.test.node", masterKey: "$SIGNER_MASTER_KEY" },
      },
    },
  };
  assert.doesNotMatch(renderCaddyfile(disabledWithUrl), /signer\.test\.node/);
});

test("the signer bundle ships a README with build + placement instructions, mirroring the indexer", () => {
  const bundle = renderBundle(withSigner);
  const readme = bundle.files["signer/README.md"];
  assert.ok(readme, "expected signer/README.md in the rendered bundle");
  assert.match(readme, /pnpm --filter @ortis-protocol\/signer build/);
  assert.match(readme, /packages\/signer\/dist\/signer\.cjs/);
  assert.match(readme, /signer\/signer\.cjs/);

  // No signer declared => no placement README either — nothing to place.
  assert.ok(!renderBundle(withoutSigner).files["signer/README.md"]);
});

test("masterKey's declared ref name flows through to the compose passthrough exactly — never a hardcoded name", () => {
  const customRef = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        provider: "netizen",
        signer: { enabled: true, masterKey: "$MY_SIGNER_KEY" },
      },
    },
  };
  const compose = renderComposeYml(customRef);
  // Container-side var name is still the FIXED name cli.ts's required() reads.
  assert.match(compose, /SIGNER_MASTER_KEY: "\$\{MY_SIGNER_KEY\}"/);
  // Never silently falls back to the fixed name's assignment when a
  // different ref was declared (a doc comment may still mention the name).
  assert.doesNotMatch(compose, /SIGNER_MASTER_KEY: "\$\{SIGNER_MASTER_KEY\}"/);

  // The default fixture (ref IS $SIGNER_MASTER_KEY) still passes through unchanged.
  assert.match(renderComposeYml(withSigner), /SIGNER_MASTER_KEY: "\$\{SIGNER_MASTER_KEY\}"/);
});

test("a vault: masterKey ref fails render clearly — compose env passthrough cannot resolve a vault path", () => {
  const vaultRef = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        ...roebel.identity.authBridge,
        provider: "netizen",
        signer: { enabled: true, masterKey: "vault:secret/signer" },
      },
    },
  };
  assert.throws(() => renderComposeYml(vaultRef), /vault:.*not (supported|resolvable)/i);
});

// ---------------------------------------------------------------------------
// Bundler rails (OSP-1, Accounts spec §3.3/§3.4). `chains[]` is a list of chain
// IDs until something actually backs it with infrastructure — these assert that
// declaring `authBridge.bundler` is what turns the list into rendered rails.
// ---------------------------------------------------------------------------

// Canonical ERC-4337 EntryPoints — the SAME address on every chain, which is
// why both are hardcoded here rather than configured per rail.
const ENTRYPOINT_V06 = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const ENTRYPOINT_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

/** A netizen-bridge manifest with `bundler` bits spliced in, so each test states
 * only the part it is about. Chain 100 is the manifest's own top-level chain
 * (rpc `$GNOSIS_RPC`); 8453 must bring its own RPC via `authBridge.rpc`. */
const bundlerNode = (authBridgeBits: Record<string, unknown>) => ({
  ...roebel,
  identity: {
    ...roebel.identity,
    authBridge: {
      provider: "netizen",
      chain: 100,
      accountType: "erc4337-smart",
      chains: [100, 8453],
      rpc: { "8453": "$BASE_RPC" },
      ...authBridgeBits,
    },
  },
});

const withBundler = bundlerNode({ bundler: { enabled: true } });

/** One compose service block, bounded by the next TOP-LEVEL (2-space) key. */
function composeBlock(compose: string, service: string): string {
  const m = compose.match(new RegExp(` {2}${service}:[\\s\\S]*?(?=\\n {2}\\S|\\nvolumes:)`));
  assert.ok(m, `expected a ${service} service block in docker-compose.yml`);
  return m![0];
}

test("one Alto bundler per declared chain, each with BOTH canonical EntryPoints", () => {
  const compose = renderComposeYml(withBundler);
  const gnosis = composeBlock(compose, "bundler-100");
  const base = composeBlock(compose, "bundler-8453");

  for (const block of [gnosis, base]) {
    // The real Pimlico org is `pimlicolabs` (no hyphen) — `pimlico-labs` 403s,
    // there is no such repository. Pinned to a specific published tag, never
    // `:latest` (I4): this container holds a funded executor key.
    assert.match(block, /image: ghcr\.io\/pimlicolabs\/alto:v1\.2\.7/);
    assert.doesNotMatch(block, /pimlico-labs/);
    assert.doesNotMatch(block, /alto:latest/);
    // Both EntryPoint versions, always: a node that serves only v0.6 silently
    // breaks every v0.7 account and vice versa, and the addresses are canonical
    // cross-chain so there is nothing to configure per rail.
    assert.ok(block.includes(ENTRYPOINT_V06), "v0.6 EntryPoint must be served");
    assert.ok(block.includes(ENTRYPOINT_V07), "v0.7 EntryPoint must be served");
  }

  // C2: Alto's yargs parser is built with `.env("ALTO")`, so every env var it
  // reads MUST carry that prefix — anchored (line-start) assertions, so a
  // stray unprefixed `RPC_URL:` line could never sneak this test past again.
  assert.match(gnosis, /^\s*ALTO_RPC_URL: "\$\{GNOSIS_RPC\}"$/m);
  assert.match(base, /^\s*ALTO_RPC_URL: "\$\{BASE_RPC\}"$/m);
  assert.match(gnosis, /^\s*ALTO_ENTRYPOINTS: "/m);
  assert.doesNotMatch(gnosis, /^\s*RPC_URL: /m, "the unprefixed name is never read by Alto — it must not be rendered");
  assert.doesNotMatch(gnosis, /^\s*ENTRYPOINTS: /m);

  // A distinct port per rail, in chains[] order, so the vhosts and any future
  // host-published port map one-to-one onto a chain instead of colliding.
  assert.match(gnosis, /^\s*ALTO_PORT: "4337"$/m);
  assert.match(base, /^\s*ALTO_PORT: "4338"$/m);
  assert.doesNotMatch(gnosis, /^\s*PORT: /m);
  assert.match(gnosis, /expose: \["4337"\]/);
  assert.match(base, /expose: \["4338"\]/);

  // A node with no bundler declared renders none — the chains list alone is not
  // authorisation to stand up infrastructure.
  assert.doesNotMatch(renderComposeYml(roebel), /bundler-\d+:/);
});

test("the executor AND utility keys reach each rail by env passthrough, never as a literal", () => {
  const compose = renderComposeYml(withBundler);
  const gnosis = composeBlock(compose, "bundler-100");
  const base = composeBlock(compose, "bundler-8453");

  // Per-chain compose-side names (one .env can fund several chains), fixed
  // ALTO_-prefixed container-side names (C2) — what Alto itself reads.
  assert.match(gnosis, /^\s*ALTO_EXECUTOR_PRIVATE_KEYS: "\$\{ALTO_EXECUTOR_KEY_100\}"$/m);
  assert.match(base, /^\s*ALTO_EXECUTOR_PRIVATE_KEYS: "\$\{ALTO_EXECUTOR_KEY_8453\}"$/m);

  // I2: the utility key is a DISTINCT secret ref from the executor key, on
  // every rail — Alto refills executors FROM the utility wallet by default,
  // so pointing both at one EOA would refill an address from itself.
  assert.match(gnosis, /^\s*ALTO_UTILITY_PRIVATE_KEY: "\$\{ALTO_UTILITY_KEY_100\}"$/m);
  assert.match(base, /^\s*ALTO_UTILITY_PRIVATE_KEY: "\$\{ALTO_UTILITY_KEY_8453\}"$/m);
  assert.doesNotMatch(
    gnosis,
    /ALTO_UTILITY_PRIVATE_KEY: "\$\{ALTO_EXECUTOR_KEY_100\}"/,
    "the utility key must never resolve to the SAME env var as the executor key",
  );
  assert.doesNotMatch(compose, /^\s*EXECUTOR_PRIVATE_KEYS: /m, "the unprefixed name must not be rendered");
  assert.doesNotMatch(compose, /^\s*UTILITY_PRIVATE_KEY: /m);

  // A private key is 32 bytes of hex. None may ever appear in a rendered file.
  assert.doesNotMatch(compose, /0x[a-fA-F0-9]{64}/);
  // The key must not travel in argv either: `docker inspect` and the container's
  // own process list would expose it to anything that can read them.
  assert.doesNotMatch(compose, /executor-private-keys/);
});

test("the Alto image is overridable, so a node can pin a digest instead of :latest", () => {
  const pinned = bundlerNode({ bundler: { enabled: true, image: "ghcr.io/pimlicolabs/alto:v0.9" } });
  const compose = renderComposeYml(pinned);
  assert.match(compose, /image: ghcr\.io\/pimlicolabs\/alto:v0\.9/);
  assert.doesNotMatch(compose, /alto:latest/);
});

test("each rail's executor AND utility keys are operator checklist entries with funding hints (I2)", () => {
  const refs = collectSecretRefs(withBundler);
  assert.ok(refs.includes("$ALTO_EXECUTOR_KEY_100"));
  assert.ok(refs.includes("$ALTO_EXECUTOR_KEY_8453"));
  assert.ok(refs.includes("$ALTO_UTILITY_KEY_100"), "the utility key must be its own checklist entry");
  assert.ok(refs.includes("$ALTO_UTILITY_KEY_8453"));

  const checklist = renderBundle(withBundler).files["SECRETS.md"];
  // These are compose-interpolated names baked into the renderer, so without an
  // explicit entry they would be invisible to SECRETS.md and to `doctor` — and a
  // bundler with an unfunded executor accepts UserOps and lands none of them.
  assert.match(
    checklist,
    /\$ALTO_EXECUTOR_KEY_100.*a funded EOA private key for this chain — generate fresh, fund with native gas/,
  );
  assert.match(checklist, /\$ALTO_EXECUTOR_KEY_8453.*a funded EOA private key for this chain/);
  assert.match(checklist, /\$ALTO_UTILITY_KEY_100.*DISTINCT from its executor key/);
  assert.match(checklist, /\$ALTO_UTILITY_KEY_8453.*DISTINCT from its executor key/);

  // Never manufactured for a node that declares no bundler.
  assert.ok(!collectSecretRefs(roebel).some((r) => r.startsWith("$ALTO_EXECUTOR_KEY")));
  assert.ok(!collectSecretRefs(roebel).some((r) => r.startsWith("$ALTO_UTILITY_KEY")));
});

test("each rail gets its own Caddy vhost under the node's domain", () => {
  const caddy = renderCaddyfile(withBundler);
  // The app submits UserOps from phones off the node's docker network, so a rail
  // with no public vhost is unreachable even while the container is healthy.
  assert.match(caddy, /bundler-100\.roebel\.app \{\n\s*reverse_proxy bundler-100:4337\n\}/);
  assert.match(caddy, /bundler-8453\.roebel\.app \{\n\s*reverse_proxy bundler-8453:4338\n\}/);
  assert.doesNotMatch(renderCaddyfile(roebel), /reverse_proxy bundler-/);
});

test("the plan names the bundler rails and the funding step they depend on", () => {
  const bundle = renderBundle(withBundler);
  assert.ok(bundle.plan.some((s) => s.id === "bundler"), "expected a bundler step");
  assert.match(bundle.files["PLAN.md"], /Alto/);
  assert.match(bundle.files["PLAN.md"], /100, 8453/);
  // Nothing is forced on a node that declares no bundler.
  assert.doesNotMatch(renderPlanMd(roebel), /Alto/);
});

test("a chain with no resolvable RPC fails render loudly, naming the chain", () => {
  // 8453 is declared in chains[] but nothing supplies its RPC. Rendering a
  // bundler with an empty RPC_URL would produce a container that starts, serves,
  // and drops every UserOp — so this must fail at render time instead.
  const missingRpc = bundlerNode({ bundler: { enabled: true }, rpc: undefined });
  assert.throws(() => renderComposeYml(missingRpc), /8453/);
  assert.throws(() => renderComposeYml(missingRpc), /RPC/i);
  assert.throws(() => renderBundle(missingRpc), /8453/);
  // The primary chain still resolves from the top-level chain block, so a
  // single-chain node needs no authBridge.rpc at all.
  const primaryOnly = bundlerNode({ bundler: { enabled: true }, chains: [100], rpc: undefined });
  assert.match(renderComposeYml(primaryOnly), /bundler-100:/);
});

test("a vault: RPC ref fails render clearly — compose cannot interpolate a vault path", () => {
  const vaultRpc = bundlerNode({ bundler: { enabled: true }, rpc: { "8453": "vault:secret/base-rpc" } });
  assert.throws(() => renderComposeYml(vaultRpc), /vault:/);
  assert.throws(() => renderComposeYml(vaultRpc), /8453/);
});

test("a bundler with no chains[] falls back to the single declared chain", () => {
  const oneChain = bundlerNode({ bundler: { enabled: true }, chains: undefined, rpc: undefined });
  const compose = renderComposeYml(oneChain);
  assert.match(compose, /bundler-100:/);
  assert.doesNotMatch(compose, /bundler-8453:/);
});

test("an explicitly disabled bundler renders nothing at all", () => {
  const disabled = bundlerNode({ bundler: { enabled: false } });
  assert.doesNotMatch(renderComposeYml(disabled), /bundler-\d+:/);
  assert.doesNotMatch(renderCaddyfile(disabled), /bundler-\d+\./);
  assert.ok(!collectSecretRefs(disabled).some((r) => r.startsWith("$ALTO_EXECUTOR_KEY")));
  assert.doesNotMatch(renderPlanMd(disabled), /Alto/);
});

test("the bundler bundle ships a README naming each rail, its port, its key, its utility key, and the safe-mode/debug_traceCall requirement", () => {
  const readme = renderBundle(withBundler).files["bundler/README.md"];
  assert.ok(readme, "expected bundler/README.md in the rendered bundle");
  assert.match(readme, /ALTO_EXECUTOR_KEY_100/);
  assert.match(readme, /ALTO_EXECUTOR_KEY_8453/);
  // I2: the utility key is documented as its own thing to fund, distinct from
  // the executor key.
  assert.match(readme, /ALTO_UTILITY_KEY_100/);
  assert.match(readme, /ALTO_UTILITY_KEY_8453/);
  assert.match(readme, /bundler-100\.roebel\.app/);
  assert.ok(readme.includes(ENTRYPOINT_V06));
  assert.ok(readme.includes(ENTRYPOINT_V07));
  // I3: safe mode's debug_traceCall requirement is written down where an
  // operator relying on the rail will actually see it.
  assert.match(readme, /debug_traceCall/);
  assert.match(readme, /[Ss]afe mode/);
  // No bundler declared => nothing to document.
  assert.ok(!renderBundle(roebel).files["bundler/README.md"]);
});

// ---------------------------------------------------------------------------
// Sponsorship (C3 fix): `authBridge.sponsorship` is what turns the signer's
// /v1/sponsor policy plane (Task 3) into a reachable rendered node. Without
// it, SIGNER_BUDGETS/SIGNER_SPONSOR_KEY never reach the container.
// ---------------------------------------------------------------------------

/** A netizen-bridge manifest with a signer AND sponsorship declared, chain 100 only. */
const sponsorshipNode = (sponsorshipBits: Record<string, unknown>) => ({
  ...roebel,
  identity: {
    ...roebel.identity,
    authBridge: {
      provider: "netizen",
      chain: 100,
      accountType: "erc4337-smart",
      signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
      sponsorship: sponsorshipBits,
    },
  },
});

const withSponsorship = sponsorshipNode({
  enabled: true,
  signerKey: "$SIGNER_SPONSOR_KEY",
  budgets: [{ chainId: 100, dailyCapWei: "2000000000000000000" }],
  maxVoucherWei: "30000000000000000",
});

test("sponsorship renders SIGNER_BUDGETS / SIGNER_SPONSOR_KEY / SIGNER_MAX_VOUCHER_WEI / SIGNER_BUDGET_STATE_PATH onto the signer service", () => {
  const compose = renderComposeYml(withSponsorship);
  const signerBlock = composeBlock(compose, "signer");

  assert.match(signerBlock, /SIGNER_BUDGETS: '\[\{"chainId":100,"dailyCapWei":"2000000000000000000"\}\]'/);
  assert.match(signerBlock, /SIGNER_SPONSOR_KEY: "\$\{SIGNER_SPONSOR_KEY\}"/);
  assert.match(signerBlock, /SIGNER_MAX_VOUCHER_WEI: "30000000000000000"/);
  assert.match(signerBlock, /SIGNER_BUDGET_STATE_PATH: "\/data\/signer-budgets\.json"/);

  // The key itself never appears, only its .env reference name.
  assert.doesNotMatch(compose, /0x[a-fA-F0-9]{64}/);

  // A node with no sponsorship declared renders none of this.
  const noSponsorship = sponsorshipNode(undefined as unknown as Record<string, unknown>);
  delete (noSponsorship.identity.authBridge as Record<string, unknown>).sponsorship;
  const plainCompose = renderComposeYml(noSponsorship);
  assert.doesNotMatch(plainCompose, /SIGNER_BUDGETS/);
  assert.doesNotMatch(plainCompose, /SIGNER_SPONSOR_KEY/);
});

test("sponsorship's signer key ref name flows through to the compose passthrough exactly — never a hardcoded name", () => {
  const customRef = sponsorshipNode({
    enabled: true,
    signerKey: "$MY_SPONSOR_KEY",
    budgets: [{ chainId: 100, dailyCapWei: "1" }],
  });
  const compose = renderComposeYml(customRef);
  assert.match(compose, /SIGNER_SPONSOR_KEY: "\$\{MY_SPONSOR_KEY\}"/);
  assert.doesNotMatch(compose, /SIGNER_SPONSOR_KEY: "\$\{SIGNER_SPONSOR_KEY\}"/);
});

test("sponsorship.enabled without signerKey fails render with a clear error", () => {
  const noKey = sponsorshipNode({ enabled: true, budgets: [{ chainId: 100, dailyCapWei: "1" }] });
  assert.throws(() => renderComposeYml(noKey), /sponsorship is enabled but declares no signerKey/);
});

test("a vault: sponsorship signerKey ref fails render clearly — compose env passthrough cannot resolve a vault path", () => {
  const vaultKey = sponsorshipNode({ enabled: true, signerKey: "vault:secret/sponsor" });
  assert.throws(() => renderComposeYml(vaultKey), /vault:.*not resolvable/i);
});

test("a sponsorship budget naming a chain outside authBridge.chains fails render, naming the chain", () => {
  const orphanBudget = sponsorshipNode({
    enabled: true,
    signerKey: "$SIGNER_SPONSOR_KEY",
    budgets: [{ chainId: 8453, dailyCapWei: "1" }],
  });
  assert.throws(() => renderComposeYml(orphanBudget), /8453/);
  assert.throws(() => renderComposeYml(orphanBudget), /not in authBridge\.chains/);
});

test("sponsorship enabled without a signer declared fails render loudly rather than silently dropping it", () => {
  const noSigner = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        sponsorship: { enabled: true, signerKey: "$SIGNER_SPONSOR_KEY" },
      },
    },
  };
  assert.throws(() => renderComposeYml(noSigner), /authBridge\.signer is not/);
});

test("the sponsor key is an operator checklist entry with a generation hint, and the hint says NOT to fund it", () => {
  const refs = collectSecretRefs(withSponsorship);
  assert.ok(refs.includes("$SIGNER_SPONSOR_KEY"));
  const checklist = renderBundle(withSponsorship).files["SECRETS.md"];
  // M-1: the sponsor key signs vouchers only — gas comes from the paymaster
  // CONTRACT's own EntryPoint deposit, never from this key's own balance.
  // The hint must say so explicitly, not call it "a funded EOA private key"
  // (the old wording told operators to put real money on a hot signing key).
  assert.match(checklist, /\$SIGNER_SPONSOR_KEY.*UNFUNDED signing key/);
  assert.match(checklist, /sponsorSigner/);
  assert.doesNotMatch(checklist.match(/\$SIGNER_SPONSOR_KEY[^\n]*/)![0], /funded EOA private key/);
});

test("the signer bundle README documents /v1\\/sponsor only when sponsorship is enabled", () => {
  const withReadme = renderBundle(withSponsorship).files["signer/README.md"];
  assert.match(withReadme, /POST \/v1\/sponsor/);

  const plain = sponsorshipNode(undefined as unknown as Record<string, unknown>);
  delete (plain.identity.authBridge as Record<string, unknown>).sponsorship;
  const withoutReadme = renderBundle(plain).files["signer/README.md"];
  assert.doesNotMatch(withoutReadme, /\/v1\/sponsor/);
});

test("authBridge.paymaster renders SIGNER_PAYMASTERS on the signer service, which the signer consumes to serve /v1/sponsor", () => {
  const withPaymaster = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
        paymaster: { "100": "0x1111111111111111111111111111111111111111" },
      },
    },
  };
  const compose = renderComposeYml(withPaymaster);
  const signerBlock = composeBlock(compose, "signer");
  assert.match(signerBlock, /SIGNER_PAYMASTERS: '\{"100":"0x1111111111111111111111111111111111111111"\}'/);

  // No paymaster map declared => nothing rendered.
  assert.doesNotMatch(renderComposeYml(roebel), /SIGNER_PAYMASTERS/);
});

test("authBridge account-layer fields render SIGNER_ENTRYPOINT and SIGNER_ACCOUNT_* on the signer service", () => {
  const withAccountLayer = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
        entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
        factory: "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419",
        implementation: "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D",
        validator: "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57",
      },
    },
  };
  const signerBlock = composeBlock(renderComposeYml(withAccountLayer), "signer");
  assert.match(signerBlock, /SIGNER_ENTRYPOINT: "0x0000000071727De22E5E9d8BAf0edAc6f37da032"/);
  assert.match(signerBlock, /SIGNER_ACCOUNT_FACTORY: "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419"/);
  assert.match(signerBlock, /SIGNER_ACCOUNT_IMPLEMENTATION: "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D"/);
  assert.match(signerBlock, /SIGNER_ACCOUNT_VALIDATOR: "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57"/);

  // Absent fields render nothing — the signer binary's own Kernel v3.1
  // pins apply, and a partially-rendered override set would be a trap.
  assert.doesNotMatch(renderComposeYml(roebel), /SIGNER_ENTRYPOINT|SIGNER_ACCOUNT_/);
});

test("authBridge.verifiedRpc renders SIGNER_VERIFIED_RPC on the signer service (Myotis rail)", () => {
  const withVerified = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        chains: [100],
        signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
        verifiedRpc: { "100": "http://myotis-100:8546" },
      },
    },
  };
  const signerBlock = composeBlock(renderComposeYml(withVerified), "signer");
  assert.match(signerBlock, /SIGNER_VERIFIED_RPC: '\{"100":"http:\/\/myotis-100:8546"\}'/);
  // No verifiedRpc declared => nothing rendered.
  assert.doesNotMatch(renderComposeYml(roebel), /SIGNER_VERIFIED_RPC/);
});

test("the signer service passes SIGNER_OPERATOR_TOKEN through with an empty default (dashboard off unless set)", () => {
  const signerBlock = composeBlock(renderComposeYml(roebel), "signer");
  // `${VAR:-}` compose interpolation: unset in .env ⇒ empty ⇒ the signer's
  // operator surface stays 404-closed; set ⇒ the dashboard turns on. No
  // manifest field needed — the token is operational, not architectural.
  assert.match(signerBlock, /SIGNER_OPERATOR_TOKEN: "\$\{SIGNER_OPERATOR_TOKEN:-\}"/);
});

test("authBridge.recovery is declared-but-unsupported: render fails loudly instead of silently ignoring it", () => {
  const withRecovery = {
    ...roebel,
    identity: {
      ...roebel.identity,
      authBridge: {
        provider: "netizen",
        chain: 100,
        accountType: "erc4337-smart",
        signer: { enabled: true, masterKey: "$SIGNER_MASTER_KEY" },
        recovery: { guardian: "0x3A08c86Efc5ff38CC35d850F1D4d564e497bFDEa", delaySeconds: 86400 },
      },
    },
  };
  // The guardian config BAKES INTO every new member's account address
  // (genesis initConfig). Until the recovery-executor tranche renders it,
  // accepting the field silently would mint addresses WITHOUT the guardian
  // the operator asked for — permanently. Refusing to render is the only
  // honest behaviour.
  assert.throws(() => renderComposeYml(withRecovery), /recovery/);
});

// ---------------------------------------------------------------------------
// testnode.netizen.json — the real fixture, not a synthetic per-feature one.
// Every piece above (signer, bundler, sponsorship, paymaster) is tested in
// isolation against manifests built just for that test. This is the single
// assertion the plan calls out: render the actual example end to end. A
// prior tranche shipped a bundler that could never boot precisely because no
// fixture exercised this path — this is what would have caught it.
// ---------------------------------------------------------------------------

test("the test-node example fixture (netizen provider: signer, bundler, sponsorship, paymaster, two chains) renders end to end without throwing", () => {
  const bundle = renderBundle(testnode);

  // The signer, both bundler rails, and their env all made it into the
  // rendered stack — not just "didn't throw", but the services this
  // manifest actually asked for exist.
  const compose = bundle.files["docker-compose.yml"];
  assert.match(compose, /^\s*signer:/m);
  assert.match(compose, /^\s*bundler-100:/m);
  assert.match(compose, /^\s*bundler-8453:/m);
  assert.match(compose, /SIGNER_BUDGETS:/);
  assert.match(compose, /SIGNER_SPONSOR_KEY: "\$\{SIGNER_SPONSOR_KEY\}"/);
  assert.match(compose, /SIGNER_PAYMASTERS:/);
  assert.match(compose, /SIGNER_ENTRYPOINT:/);
  assert.match(compose, /SIGNER_ACCOUNT_FACTORY:/);

  // Placement READMEs for both rendered surfaces.
  assert.ok(bundle.files["signer/README.md"]);
  assert.ok(bundle.files["bundler/README.md"]);

  // Every secret this fixture declares is a checklist entry, not a value.
  assert.ok(bundle.secretRefs.includes("$SIGNER_MASTER_KEY"));
  assert.ok(bundle.secretRefs.includes("$SIGNER_SPONSOR_KEY"));
  assert.ok(bundle.secretRefs.includes("$ALTO_EXECUTOR_KEY_100"));
  assert.ok(bundle.secretRefs.includes("$ALTO_EXECUTOR_KEY_8453"));

  // The plan names both identity-plane steps.
  assert.ok(bundle.plan.some((s) => s.id === "signer"));
  assert.ok(bundle.plan.some((s) => s.id === "bundler"));
});

// ---------------------------------------------------------------------------
// Line B: the agentic workspace (services.buzz — stock block/buzz). Port of
// Röbel 701efeb2; the fixture is `buzzNode` near the top of this file.
// ---------------------------------------------------------------------------

test("a vault: buzz secret ref fails at render time, not on the box", () => {
  const vaultNode = {
    ...buzzNode,
    services: {
      ...buzzNode.services,
      buzz: {
        ...buzzNode.services.buzz,
        secrets: { ...buzzNode.services.buzz.secrets, redisPassword: "vault:kv/buzz/redis" },
      },
    },
  };
  assert.throws(() => renderComposeYml(vaultNode), /redisPassword/);
});

test("the test-node fixture's buzz block renders end to end (line B rides the same manifest)", () => {
  const bundle = renderBundle(testnode);
  const compose = bundle.files["docker-compose.yml"];
  assert.match(compose, /^\s*buzz:/m);
  assert.match(compose, /image: ghcr\.io\/block\/buzz:sha-3e48f1b/);
  // The declared agent key ships the membership script.
  assert.ok(bundle.files["buzz/add-members.sh"]);
  // Every buzz secret is a checklist entry, not a value.
  assert.ok(bundle.secretRefs.includes("$BUZZ_RELAY_PRIVATE_KEY"));
  // The plan names the workspace step.
  assert.ok(bundle.plan.some((s) => s.id === "buzz"));
});

test("the orgtools dataset renders with the web address its events link to (OSP-17)", () => {
  const services = (publisher: object) => ({ ...roebel, services: { ...roebel.services, publisher } }) as typeof roebel;
  const compose = renderComposeYml(services({ datasets: ["orgs", "orgtools"], publicBase: "https://www.roebel.app" }));
  assert.match(compose, /PUBLISH_DATASETS: "orgs,orgtools"/);
  assert.match(compose, /PUBLIC_BASE_URL: "https:\/\/www\.roebel\.app"/);
  assert.doesNotMatch(renderComposeYml(services({ datasets: ["orgs", "orgtools"] })), /PUBLIC_BASE_URL/);
});

test("the listings dataset gets the OrgRegistry it checks confirmations against (OSP-19)", () => {
  const node = (datasets: string[], orgRegistry?: string) =>
    ({
      ...roebel,
      chain: { ...roebel.chain, rpc: "$GNOSIS_RPC" },
      contracts: { ...roebel.contracts, orgRegistry },
      services: { ...roebel.services, publisher: { datasets } },
    }) as typeof roebel;
  const registry = "0x320b4ea2f4E31b81245e684D08AF593DE05E9919";
  const compose = renderComposeYml(node(["orgs", "listings"], registry));
  assert.match(compose, new RegExp(`ORG_REGISTRY_ADDRESS: "${registry}"`));
  assert.match(compose, /ORG_REGISTRY_RPC_URL: "\$\{GNOSIS_RPC\}"/);
  assert.doesNotMatch(renderComposeYml(node(["orgs"], registry)), /ORG_REGISTRY/);
  assert.doesNotMatch(renderComposeYml(node(["listings"])), /ORG_REGISTRY/);
});

test("every service has a log size limit, so no container can fill the disk", () => {
  for (const m of [roebel, testnode]) {
    const compose = renderComposeYml(m);
    const block = compose.slice(compose.indexOf("\nservices:\n") + 11, compose.indexOf("\nvolumes:\n"));
    const services = block.match(/^  [a-z0-9_-]+:/gm) ?? [];
    const limits = block.match(/^    logging: \{ driver: json-file, options: \{ max-size: "20m", max-file: "3" \} \}$/gm) ?? [];
    assert.ok(services.length > 3);
    assert.equal(limits.length, services.length);
  }
});
