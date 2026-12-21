import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseManifest, type NetizenManifest } from "@ortis-protocol/protocol";
import { renderBundle, type Bundle } from "./render.js";
import { doctor, formatDoctorReport, checkIdpDrift, doctorLive, type LiveNodeFacts } from "./doctor.js";
import { applyOverSsh, readNodeStatus } from "./executor.js";
import { runDeploy } from "./deploy.js";
import { runDns } from "./dns.js";

const loadManifest = (p: string): NetizenManifest =>
  parseManifest(JSON.parse(readFileSync(resolve(p), "utf8")));

function writeBundle(bundle: Bundle, outDir: string): void {
  for (const [rel, content] of Object.entries(bundle.files)) {
    const full = join(outDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  copyRelaySyncBundle(bundle, outDir);
  copyVanishScanBundle(bundle, outDir);
  // The other three node programs shipped by hand-scp until 2026-08-01 — which
  // meant every `netizen up` (rsync --delete) would have ERASED them from the
  // box. Carrying them in the bundle like relay-sync closes that trap for good.
  copyBuiltArtifact(bundle, outDir, "publisher:", "../../publisher/dist/publisher.cjs", "publisher/publisher.cjs", "the public datasets will NOT publish");
  copyBuiltArtifact(bundle, outDir, "indexer:", "../../indexer/dist/indexer.cjs", "indexer/indexer.cjs", "cross-node queries will NOT work");
  copyBuiltArtifact(bundle, outDir, "agent-watcher:", "../../agent-watcher/dist/agent-watcher.cjs", "agent-watcher/agent-watcher.cjs", "the mention-answering agent will NOT run");
  copyBuiltArtifact(bundle, outDir, "gateway:", "../../gateway/dist/gateway.cjs", "gateway/gateway.cjs", "paid data endpoints will NOT serve");
  copyBuiltArtifact(bundle, outDir, "facilitator:", "../../facilitator/dist/facilitator.cjs", "facilitator/facilitator.cjs", "x402 payments will NOT verify or settle");
}

/**
 * Generic form of copyRelaySyncBundle for the remaining pre-built programs.
 * Missing artifact is a WARNING, not a failure — same reasoning as relay-sync:
 * the rest of the node is fine without it, but silence would hide the reason
 * a service never started.
 */
function copyBuiltArtifact(
  bundle: Bundle,
  outDir: string,
  composeMarker: string,
  builtRelPath: string,
  destRel: string,
  consequence: string,
): void {
  if (!bundle.files["docker-compose.yml"]?.includes(composeMarker)) return;
  const built = fileURLToPath(new URL(builtRelPath, import.meta.url));
  if (!existsSync(built)) {
    console.warn(
      `warning: ${composeMarker.replace(":", "")} is declared but ${builtRelPath} is missing — ${consequence}.\n` +
        `         build it first: pnpm --filter @ortis-protocol/${composeMarker.replace(":", "")} build`,
    );
    return;
  }
  const dest = join(outDir, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(built, dest);
}

/**
 * The allow-list syncer ships as a single pre-built file rather than as text the
 * renderer emits, because it is a real program with dependencies (viem, nostr
 * crypto) — not config. It is copied in here so `netizen up` carries it like any
 * other bundle file, instead of the operator scp-ing it to /root by hand.
 *
 * Missing artifact is a WARNING, not a failure: the rest of the node is fine
 * without it, and the compose service simply will not start. Saying nothing
 * would leave an operator wondering why membership never syncs.
 */
function copyRelaySyncBundle(bundle: Bundle, outDir: string): void {
  if (!bundle.files["docker-compose.yml"]?.includes("relay-sync:")) return;
  const built = fileURLToPath(new URL("../../relay-sync/dist/relay-sync.cjs", import.meta.url));
  if (!existsSync(built)) {
    console.warn(
      "warning: relay-sync is declared but dist/relay-sync.cjs is missing — membership will NOT sync.\n" +
        "         build it first: pnpm --filter @ortis-protocol/relay-sync build",
    );
    return;
  }
  const dest = join(outDir, "relay-sync", "relay-sync.cjs");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(built, dest);
}

/**
 * The vanish scanner ships the same way as the allow-list syncer, and for the
 * same reason: a real program (WebSocket client, JSON verification), not
 * config. Without it the executor idles on an empty queue — deletion requests
 * would be silently ignored, which is exactly what the Datenschutzerklärung
 * says we do not do. Hence the loud warning.
 */
function copyVanishScanBundle(bundle: Bundle, outDir: string): void {
  if (!bundle.files["docker-compose.yml"]?.includes("vanish-scan:")) return;
  const built = fileURLToPath(new URL("../../relay-sync/dist/vanish-scan.cjs", import.meta.url));
  if (!existsSync(built)) {
    console.warn(
      "warning: vanish-scan is declared but dist/vanish-scan.cjs is missing — NIP-62/NIP-09 deletion requests will NOT be honoured.\n" +
        "         build it first: pnpm --filter @ortis-protocol/relay-sync build",
    );
    return;
  }
  const dest = join(outDir, "vanish", "vanish-scan.cjs");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(built, dest);
}

const [cmd, manifestPath, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (name: string): boolean => rest.includes(name);

function requireManifest(usage: string): NetizenManifest {
  if (!manifestPath) {
    console.error(usage);
    process.exit(1);
  }
  return loadManifest(manifestPath);
}

switch (cmd) {
  case "render": {
    const m = requireManifest("usage: netizen render <manifest.json> [--out ./bundle]");
    const outDir = flag("--out") ?? "./bundle";
    const bundle = renderBundle(m);
    writeBundle(bundle, outDir);
    console.log(`Rendered node "${m.id}" → ${outDir}`);
    console.log(
      `  ${Object.keys(bundle.files).length} files · ${bundle.plan.length} steps · ${bundle.secretRefs.length} secrets to supply (see SECRETS.md)`,
    );
    break;
  }
  case "doctor": {
    const m = requireManifest(
      "usage: netizen doctor <manifest.json> [--json] [--live] [--host user@ip] [--identity ~/.ssh/key]",
    );
    // `--host` reads ops/status.json off the box, so the durability layer is
    // scored from what the last backup actually did rather than from what the
    // manifest hoped for. Without it that layer stays "unverified" — which is
    // the honest answer, not a failure.
    const statusHost = flag("--host");
    const status = statusHost
      ? readNodeStatus(m.id, { host: statusHost, identity: flag("--identity") })
      : null;
    const live: LiveNodeFacts = status?.offsite
      ? { offsiteBackup: status.offsite as LiveNodeFacts["offsiteBackup"] }
      : {};
    if (statusHost && !status)
      console.warn(`warning: could not read ops/status.json from ${statusHost} — durability stays unverified.`);
    const report = doctor(m, live);
    // Live check: the manifest declares the truth, so anything the keystone
    // serves differently is drift — and drift here means broken logins.
    const drift = await checkIdpDrift(m);
    // `--live` probes the actual AI gateway (Proof 0) — opt-in because it
    // touches the network and requires LITELLM_MASTER_KEY to be exported.
    const liveFailures = has("--live") ? await doctorLive(m) : [];
    const failed = drift.length > 0 || report.errors.length > 0 || liveFailures.length > 0;

    if (has("--json")) {
      // Machine-readable, for an agent runtime rather than a person. Same facts,
      // no prose to scrape: `ok` is the single field a caller must branch on.
      const own = report.sovereignty.filter((s) => s.sovereign);
      process.stdout.write(
        JSON.stringify(
          {
            node: report.node,
            ok: !failed,
            errors: report.errors,
            drift,
            live: liveFailures,
            sovereignty: {
              score: `${own.length}/${report.sovereignty.length}`,
              owned: own.length,
              total: report.sovereignty.length,
              layers: report.sovereignty,
            },
            warnings: report.warnings,
            endpoints: report.endpoints,
            secretRefs: report.secretRefs,
            plan: report.plan,
          },
          null,
          2,
        ) + "\n",
      );
      if (failed) process.exitCode = 1;
      break;
    }

    process.stdout.write(formatDoctorReport(report));
    if (drift.length === 0) {
      console.log("identity: keystone matches the manifest ✓");
    } else {
      console.log(`identity DRIFT (${drift.length}) — logins may fail:`);
      for (const f of drift) console.log(`  ! ${f.field}: expected ${f.expected}, got ${f.actual}`);
    }
    if (has("--live")) {
      if (liveFailures.length === 0) {
        console.log("ai: live probes green ✓");
      } else {
        console.log(`ai LIVE FAILURES (${liveFailures.length}):`);
        for (const f of liveFailures) console.log(`  ! ${f}`);
      }
    }
    if (failed) process.exitCode = 1;
    break;
  }
  case "up": {
    const m = requireManifest(
      "usage: netizen up <manifest.json> [--dry-run] [--host user@ip] [--ai-host user@ip] [--identity ~/.ssh/key]",
    );
    // `doctor` already knows the manifest's own shape is broken (e.g. selfHosted
    // AI with nothing local behind it) before a single byte is rendered or
    // applied. Gate on it here so `up` can never deploy what `doctor` refuses —
    // static only, never `doctorLive`: this is a preflight on the DECLARATION,
    // not a network probe. Applies to `--dry-run` too: a dry run of a broken
    // manifest should say so — cheaper to fail early than to plan around it.
    const report = doctor(m);
    if (report.errors.length) {
      console.error(`manifest "${m.id}" fails doctor — netizen up refuses to deploy a broken declaration:`);
      for (const e of report.errors) console.error(`  ✗ ${e}`);
      process.exit(1);
    }
    const bundle = renderBundle(m);
    if (has("--dry-run")) {
      console.log(`Plan for "${m.id}" (dry run — nothing applied):`);
      bundle.plan.forEach((s, i) => console.log(`  ${i + 1}. [${s.phase}] ${s.title}`));
      break;
    }
    const host = flag("--host");
    const aiHost = flag("--ai-host");
    if (!host && !aiHost) {
      console.error(
        "usage: netizen up <manifest.json> --host user@ip [--ai-host user@ip] [--identity ~/.ssh/key]\n" +
          "Operator-run: executes from where your ssh key + the box's .env live. Or use --dry-run.",
      );
      process.exit(1);
    }
    // `renderAiGpuBundle` only emits ai-gpu/* when the manifest actually declares
    // a box to put it on — without this check, a manifest missing ai.selfHosted
    // or ai.gpuHost would send `--ai-host` straight into `applyOverSsh` against a
    // directory that was never written, surfacing as an opaque ssh/rsync failure
    // instead of telling the operator what's actually missing.
    if (aiHost && !bundle.files["ai-gpu/docker-compose.yml"]) {
      console.error(
        `--ai-host given, but manifest "${m.id}" declares no GPU box (needs ai.selfHosted + ai.gpuHost)`,
      );
      process.exit(1);
    }
    const dir = join(tmpdir(), `netizen-${m.id}`);
    writeBundle(bundle, dir);
    let status = 0;
    if (host) {
      console.log(`Applying node "${m.id}" → ${host} (bundle: ${dir})`);
      status = applyOverSsh(dir, m.id, { host, identity: flag("--identity") });
    }
    // The GPU box (Proof 0, spec §4.2) is a separate box with its own bundle —
    // applied independently so a node can rotate or add GPU capacity without
    // touching the node box, and so `--ai-host` alone (no `--host`) can stand
    // up just the model server.
    if (aiHost && status === 0) {
      console.log(`Applying GPU box for "${m.id}" → ${aiHost} (bundle: ${join(dir, "ai-gpu")})`);
      status = applyOverSsh(join(dir, "ai-gpu"), m.id + "-ai", { host: aiHost, identity: flag("--identity") });
    }
    process.exit(status);
    break;
  }
  case "deploy": {
    // Takes a community.json (facts, not a manifest) — deliberately not requireManifest.
    if (!manifestPath) {
      console.error(
        "usage: netizen deploy <community.json> [--merge <factory-output.json>] [--out ./deploy]",
      );
      process.exit(1);
    }
    runDeploy(resolve(manifestPath), { merge: flag("--merge"), out: flag("--out") ?? "./deploy" });
    break;
  }
  case "dns": {
    const m = requireManifest("usage: netizen dns <manifest.json> [--apply]");
    process.exit(await runDns(m, { apply: has("--apply") }));
    break;
  }
  default:
    console.error("usage: netizen <render|up|doctor|deploy|dns> <manifest.json>");
    process.exit(1);
}
