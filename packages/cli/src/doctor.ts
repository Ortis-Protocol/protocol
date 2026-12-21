import type { NetizenManifest } from "@ortis-protocol/protocol";
import { bundlerChainIds, collectSecretRefs, plan, type Step } from "./render.js";

/**
 * `netizen doctor` — the pure preflight report for a manifest: what secrets must
 * be supplied, which endpoints `up` will verify, the ordered plan, and warnings.
 * Pure (no I/O) so it is fully unit-testable; the CLI layer optionally fetches the
 * endpoints to check reachability.
 */

export interface DoctorEndpoint {
  name: string;
  url: string;
}

export interface DoctorReport {
  node: string;
  secretRefs: string[];
  endpoints: DoctorEndpoint[];
  plan: Step[];
  /** Hard failures: the manifest's own shape is inconsistent (e.g. selfHosted
   * AI with nothing local behind it). Unlike warnings, these are not a
   * judgment call — the render output would be broken or the claim false. */
  errors: string[];
  warnings: string[];
  sovereignty: SovereigntyLayer[];
}

/**
 * One layer of the stack and whether this node actually controls it.
 *
 * Sovereignty is otherwise argued about in prose. This turns it into a number
 * you can watch move: an agent (or a human) reads the same manifest and gets the
 * same verdict, so "are we more sovereign than last month" has an answer.
 */
export interface SovereigntyLayer {
  layer: string;
  /** Who runs it today. "self" means on infrastructure the community owns. */
  provider: string;
  /** True only when losing the vendor would NOT take the node down. */
  sovereign: boolean;
  note: string;
}

/**
 * Facts that CANNOT be learned from the manifest, only by reading the running node.
 *
 * The manifest deliberately holds no secrets, so anything whose truth depends on
 * what is in the box's own `.env` is unknowable here by construction. Rather than
 * guess, the scorer takes those facts as input and says "unverified" when it has
 * none — see `readNodeStatus` in executor.ts for where they come from.
 */
export interface LiveNodeFacts {
  /** `ops/status.json` → `offsite`: what the last real backup run actually did. */
  offsiteBackup?: "ok" | "failed" | "unconfigured" | "disabled-by-manifest";
}

/**
 * Derive the vendor-dependency posture from the manifest, plus whatever live
 * facts the caller managed to read off the node.
 *
 * Deliberately pessimistic: a layer counts as sovereign only when the community
 * could keep running it after a vendor withdrew. "We could migrate" is not
 * sovereignty; "it already runs on our hardware" is. The same pessimism applies
 * to measurement itself — a layer this function cannot verify is never scored
 * sovereign, because a check that cannot measure must say so rather than assume
 * compliance.
 */
export function sovereigntyReport(m: NetizenManifest, live: LiveNodeFacts = {}): SovereigntyLayer[] {
  const out: SovereigntyLayer[] = [];

  out.push({
    layer: "hosting",
    provider: m.services.host.provider,
    // Rented hardware you can re-provision from a manifest is as sovereign as
    // infrastructure gets short of owning the building.
    sovereign: true,
    note: `own box, ${m.services.host.region}; the installer can rebuild it elsewhere`,
  });

  // Identity is optional: a relay-only node has no issuer and no account minter.
  // Such layers are OMITTED rather than scored false — the score is "layers under
  // own control", so counting a layer the node never claimed to run would penalise
  // it for a choice it made deliberately. Contrast `durability` below, where
  // absence IS the finding.
  if (m.identity) {
    const idpExternal = m.identity.idp.hosted === "external";
    out.push({
      layer: "identity-issuer",
      provider: idpExternal ? "external keystone" : "self",
      sovereign: true,
      note: `${m.identity.idp.issuer} — the node owns its own OIDC issuer`,
    });

    // The account minter is the deepest lock-in: it determines every citizen's
    // ADDRESS, and an address change orphans soulbound memberships and balances.
    const bridge = m.identity.authBridge.provider;
    out.push({
      layer: "identity-keys",
      provider: bridge,
      sovereign: bridge !== "thirdweb",
      note:
        bridge === "thirdweb"
          ? "a third party mints citizen accounts; changing it changes addresses (soulbound NFTs, Circles balances, MACI signups)"
          : "the node mints its own accounts",
    });
  }

  const backend = m.services.backend?.provider;
  out.push({
    layer: "data",
    provider: backend ?? "undeclared",
    sovereign: backend === "postgres",
    note:
      backend === "supabase"
        ? "community data lives in managed SaaS — the spine of the app is not on the node"
        : backend === "postgres"
          ? "data on the node's own Postgres"
          : "no backend declared",
  });

  out.push({
    layer: "workspace",
    provider: m.services.workspace?.nextcloud ? "self" : "none",
    sovereign: !!m.services.workspace?.nextcloud,
    note: m.services.workspace?.nextcloud ? "Nextcloud/Collabora on the node" : "no workspace declared",
  });

  const relay = m.services.chat?.nostr?.relay;
  // A workspace relay you run yourself counts toward comms sovereignty the same
  // way the civic relay does — both die with nobody but the community.
  const buzzUrl = m.services.buzz?.url;
  out.push({
    layer: "comms",
    provider: relay || buzzUrl ? "self" : "none",
    sovereign: !!relay || !!buzzUrl,
    note: relay
      ? buzzUrl
        ? `own relay at ${relay} + agentic workspace relay at ${buzzUrl}`
        : `own relay at ${relay}`
      : buzzUrl
        ? `agentic workspace relay at ${buzzUrl} (no public civic relay declared)`
        : "no self-hosted relay declared",
  });

  const aiSelf = m.ai?.selfHosted === true;
  const pinnedRoles = m.ai?.sovereignty?.pinnedRoles ?? [];
  out.push({
    layer: "ai",
    provider: aiSelf ? "self" : (m.ai?.gateway ?? "none"),
    sovereign: aiSelf,
    note: aiSelf
      ? `gateway on the node (${m.ai?.sovereignty?.tier ?? "tier unset"}); pinned local: ${pinnedRoles.length ? pinnedRoles.join(", ") : "none"}`
      : `model calls egress off-node; egress policy: ${m.ai?.sovereignty?.dataEgressPolicy ?? "unset"}`,
  });

  // Durability is a sovereignty layer, not an ops afterthought: a node you
  // cannot restore from is less sovereign than the SaaS it replaced.
  //
  // Scored from REALITY, not from the declaration. `offsite: "restic-sftp"` says
  // only that the operator intends off-box backups; whether any dump has ever
  // left the machine depends on BACKUP_RESTIC_REPOSITORY / _PASSWORD living in
  // the box's own .env — which the manifest, by design, cannot see. Röbel is the
  // worked example of why this matters: it declared restic-sftp for weeks while
  // the node reported "unconfigured", so a declaration-scored ✓ here was telling
  // the operator their data was safe when it was one disk failure from gone.
  const backup = m.operations?.backup;
  const offsite = backup?.offsite && backup.offsite !== "none";
  const observed = live.offsiteBackup;
  const durable = !!backup && !!offsite && observed === "ok";
  out.push({
    layer: "durability",
    provider: !backup
      ? "none"
      : !offsite
        ? "self (on-box only)"
        : observed === "ok"
          ? "self+offsite"
          : `self+offsite (${observed ?? "unverified"})`,
    sovereign: durable,
    note: !backup
      ? "NO BACKUPS DECLARED — one disk failure from losing everything"
      : !offsite
        ? "backups exist but never leave the box; a snapshot on the same provider dies with the account"
        : observed === "ok"
          ? `nightly ${backup.schedule ?? "02:30"}, ${backup.offsite}; last run confirmed off-box by ops/status.json`
          : observed === undefined
            ? `declares ${backup.offsite} but NOT VERIFIED — the restic credentials live in the box's .env, which this manifest cannot see. Run \`netizen doctor --host user@ip\` to read ops/status.json`
            : `declares ${backup.offsite} but the node reports offsite "${observed}" — dumps are NOT leaving the box`,
  });

  return out;
}

/**
 * Static shape checks for the AI layer — the manifest-only rules `up` and
 * `render` implicitly rely on. Errors, not warnings: each of these describes a
 * declaration that renders broken output or asserts a sovereignty claim the
 * manifest cannot back up, rather than a judgment call an operator might
 * reasonably accept.
 */
function aiErrors(m: NetizenManifest): string[] {
  const errors: string[] = [];
  if (m.ai?.selfHosted !== true) return errors;

  if (!m.ai.gpuHost)
    errors.push("selfHosted requires gpuHost — a gateway with nothing local behind it is not sovereign");
  if (!m.ai.gatewayHost)
    errors.push("selfHosted requires gatewayHost — the gateway vhost only renders when declared");

  const pinnedRoles = m.ai.sovereignty?.pinnedRoles ?? [];
  if (!pinnedRoles.length) {
    errors.push(
      "selfHosted requires sovereignty.pinnedRoles — without at least one pinned role, nothing is guaranteed to stay on the node",
    );
  } else {
    // The `embed` role's backend model is a fixed constant (bge-m3) baked into
    // the renderer, not `sovereignty.model` — only a pinned NON-embed role
    // (e.g. "sovereign-chat") actually depends on it being set.
    const pinnedNonEmbed = pinnedRoles.filter((r) => r !== "embed");
    if (pinnedNonEmbed.length && !m.ai.sovereignty?.model) {
      errors.push(
        `sovereignty.model must be set when pinnedRoles include a non-embed role (${pinnedNonEmbed.join(", ")}) — render would otherwise emit hosted_vllm/undefined`,
      );
    }
  }

  return errors;
}

export function doctor(m: NetizenManifest, live: LiveNodeFacts = {}): DoctorReport {
  const endpoints: DoctorEndpoint[] = [];
  const add = (name: string, url?: string) => {
    if (url) endpoints.push({ name, url });
  };
  add("idp discovery", m.identity?.idp.discovery);
  add("nextcloud", m.services.workspace?.nextcloud);
  add("matrix homeserver", m.services.chat?.matrix?.homeserver);
  add("mas", m.services.chat?.matrix?.mas);
  add("element", m.services.chat?.matrix?.element);
  add("buzz", m.services.buzz?.url);

  const errors: string[] = [...aiErrors(m)];
  const warnings: string[] = [];
  if (!m.services.backend) warnings.push("no data backend declared (services.backend) — the community data layer is unmanaged");
  if (m.ai && m.ai.selfHosted === false)
    warnings.push("AI is not self-hosted — model calls egress off-node; confirm ai.sovereignty.dataEgressPolicy");
  if (m.identity?.authBridge.provider === "thirdweb")
    warnings.push("authBridge.provider is 'thirdweb' — a third-party mints accounts; flip to 'netizen' for full wallet sovereignty");
  // A node that mints its own accounts (provider: "netizen") but declares no
  // signer has accounts with nobody behind them to sign — the account minter
  // changed, but nothing took over the signing that used to happen elsewhere.
  if (m.identity?.authBridge.provider === "netizen") {
    const signer = m.identity.authBridge.signer;
    if (!signer) {
      warnings.push(
        "provider is netizen but no signer service is declared (authBridge.signer) — these accounts have no signing service behind them",
      );
    } else if (signer.enabled === false) {
      warnings.push(
        "provider is netizen but authBridge.signer.enabled is false — signing is currently disabled for these accounts",
      );
    }
    // Declared chains with nothing to carry a UserOp on. `chains[]` alone is a
    // list of chain IDs: accounts exist there, and the gasless path has no rail.
    // An external `bundlerRpc` counts — doctor asks for A rail, not for ours.
    const bundler = m.identity.authBridge.bundler;
    if (m.identity.authBridge.chains?.length && !m.identity.authBridge.bundlerRpc) {
      if (!bundler) {
        warnings.push(
          "chains are declared but no bundler declared — gasless path has no rail (set authBridge.bundler to render one Alto per chain, or authBridge.bundlerRpc to use an external one)",
        );
      } else if (bundler.enabled === false) {
        warnings.push(
          "authBridge.bundler.enabled is false, so no bundler declared for the chains this node runs — gasless path has no rail",
        );
      }
    }
  }
  // C3: a rendered bundler with nothing behind /v1/sponsor is a rail with no
  // way to actually pay for what it carries — the node still has a working
  // bundler, but nobody is covering gas, so every UserOp needs its own funded
  // sender. `bundlerChainIds` is the same non-throwing rail list `render.ts`
  // uses elsewhere, so this warning tracks exactly what would be rendered.
  if (bundlerChainIds(m).length) {
    const sponsorship = m.identity?.authBridge.sponsorship;
    if (!sponsorship || sponsorship.enabled === false) {
      warnings.push(
        "bundler rendered but no sponsorship declared — transactions will not be gasless (set authBridge.sponsorship to enable /v1/sponsor)",
      );
    }
    // I3: Alto's safe mode (on by default) calls debug_traceCall against the
    // declared RPC to enforce ERC-4337's validation rules. A common public RPC
    // has no `debug` namespace — the rail then looks healthy (container up,
    // endpoint answering) while every UserOp silently fails validation. Doctor
    // cannot probe the live RPC (it is pure, no I/O), so this is a standing
    // reminder rather than a live check — see bundler/README.md's "Safe mode"
    // section for how to verify it by hand.
    warnings.push(
      "bundler rendered with Alto's default safe mode — the declared chain RPC must support debug_traceCall or UserOps will silently fail validation (see bundler/README.md)",
    );
  }
  if (m.services.chat?.matrix && !m.services.chat?.nostr)
    warnings.push("Matrix present but no Nostr relay — agents-as-members transport unavailable");
  if (m.services.buzz && !(m.services.buzz.agentPubkeys ?? []).length)
    warnings.push(
      "buzz declared without agentPubkeys — a human-only workspace; declare each agent's key to authorize it (the manifest diff IS the grant)",
    );
  // Durability warnings rank first in severity: everything else is recoverable.
  if (!m.operations?.backup)
    warnings.push("no backups declared (operations.backup) — a node you cannot restore from is less sovereign than the SaaS it replaced");
  else if (!m.operations.backup.offsite || m.operations.backup.offsite === "none")
    warnings.push("backups never leave the box (operations.backup.offsite) — a snapshot on the same provider dies with the account");
  else if (live.offsiteBackup && live.offsiteBackup !== "ok")
    // Declared off-box, but the node itself says otherwise. This outranks the
    // "not declared" cases in severity: the operator believes they are covered.
    warnings.push(
      `operations.backup.offsite declares "${m.operations.backup.offsite}" but the node reports offsite "${live.offsiteBackup}" — every dump still shares the fate of the box`,
    );
  if (!m.operations?.hardening)
    warnings.push("no hardening declared (operations.hardening) — SSH policy and fail2ban are left to whoever remembers");

  const ws = m.services.workspace;
  if (ws?.collabora && (ws.wopiHosts ?? []).length === 0) {
    warnings.push(
      "workspace declares collabora but no wopiHosts — Collabora will refuse to render documents for the app",
    );
  }
  if (ws?.nextcloud && !ws.bearerValidation) {
    warnings.push(
      "workspace declares nextcloud without bearerValidation — the app cannot read files through the API",
    );
  }
  if (ws?.nextcloud && !ws.groupFolders) {
    warnings.push(
      "workspace declares nextcloud without groupFolders — org scope has nowhere to mount",
    );
  }

  return {
    node: m.id,
    secretRefs: collectSecretRefs(m),
    endpoints,
    plan: plan(m),
    errors,
    warnings,
    sovereignty: sovereigntyReport(m, live),
  };
}

/** Render a DoctorReport as human-readable text for the CLI. */
export function formatDoctorReport(r: DoctorReport): string {
  const lines = [`node: ${r.node}`, ""];
  lines.push(`errors (${r.errors.length}):`, ...r.errors.map((e) => `  ✗ ${e}`), "");
  lines.push(`secrets to supply (${r.secretRefs.length}):`, ...r.secretRefs.map((s) => `  - ${s}`), "");
  lines.push(`endpoints to verify (${r.endpoints.length}):`, ...r.endpoints.map((e) => `  - ${e.name}: ${e.url}`), "");
  lines.push(`plan (${r.plan.length} steps):`, ...r.plan.map((s, i) => `  ${i + 1}. [${s.phase}] ${s.title}`), "");
  const own = r.sovereignty.filter((s) => s.sovereign).length;
  lines.push(
    `sovereignty (${own}/${r.sovereignty.length} layers under own control):`,
    ...r.sovereignty.map((s) => `  ${s.sovereign ? "✓" : "✗"} ${s.layer}: ${s.provider} — ${s.note}`),
    "",
  );
  lines.push(`warnings (${r.warnings.length}):`, ...r.warnings.map((w) => `  ! ${w}`));
  return lines.join("\n") + "\n";
}

/** A discrepancy between what the manifest declares and what the keystone serves. */
export interface DriftFinding {
  field: string;
  expected: string;
  actual: string;
}

/** The subset of an OIDC discovery document we compare against the manifest. */
export interface LiveDiscovery {
  issuer?: string;
  authorization_endpoint?: string;
  scopes_supported?: string[];
  claims_supported?: string[];
}

/**
 * Compare live OIDC discovery against the manifest.
 *
 * Pure, so it is testable without a network. This catches the class of failure
 * that bit the Röbel node twice — the keystone advertising a different `issuer`
 * than the manifest declares, and a stale registered redirect URI. Both surfaced
 * only as an opaque login error AFTER a human clicked a button; both are visible
 * here in one request.
 */
export function detectIdpDrift(m: NetizenManifest, live: LiveDiscovery | null): DriftFinding[] {
  // A node without an IdP cannot drift from one. Nothing declared, nothing to check.
  if (!m.identity) return [];
  if (!live) return [{ field: "discovery", expected: m.identity.idp.discovery, actual: "unreachable" }];
  const findings: DriftFinding[] = [];

  if (live.issuer && live.issuer !== m.identity.idp.issuer) {
    findings.push({ field: "issuer", expected: m.identity.idp.issuer, actual: live.issuer });
  }
  // A relying party whose redirect URI the keystone does not know fails with
  // `invalid_redirect_uri` at login time.
  const authHost = live.authorization_endpoint ? safeHost(live.authorization_endpoint) : "";
  const issuerHost = safeHost(m.identity.idp.issuer);
  if (authHost && issuerHost && authHost !== issuerHost) {
    findings.push({ field: "authorization_endpoint host", expected: issuerHost, actual: authHost });
  }
  for (const scope of m.identity.idp.scopes) {
    if (live.scopes_supported && !live.scopes_supported.includes(scope)) {
      findings.push({ field: `scope:${scope}`, expected: "supported", actual: "missing" });
    }
  }
  // `groups` drives workspace authorisation (org:<id>:<role> -> group folders and
  // rooms). If the keystone stops emitting it, access silently degrades.
  for (const claim of m.identity.idp.claims) {
    if (live.claims_supported && !live.claims_supported.includes(claim)) {
      findings.push({ field: `claim:${claim}`, expected: "supported", actual: "missing" });
    }
  }
  return findings;
}

function safeHost(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
}

/** Fetch discovery and report drift. Network-touching wrapper around detectIdpDrift. */
export async function checkIdpDrift(m: NetizenManifest): Promise<DriftFinding[]> {
  let live: LiveDiscovery | null = null;
  try {
    if (!m.identity) throw new Error("no idp declared");
    const res = await fetch(m.identity.idp.discovery, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) live = (await res.json()) as LiveDiscovery;
  } catch {
    live = null;
  }
  return detectIdpDrift(m, live);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Live probes against the actual gateway (Proof 0, spec §9/§10) — the
 * difference between "the manifest claims selfHosted" and "the box answers".
 * Static `doctor()` can only check the declaration is internally consistent;
 * this is the only check that a rendered gateway is actually serving the
 * pinned model it claims to.
 *
 * Every probe URL is built from the manifest's DECLARED `ai.gatewayHost` —
 * never derived — because two nodes can share one GPU rail and only the
 * gateway hostname the operator named is authorised to answer for this node.
 *
 * `fetchImpl` is injectable so this is testable without a network; it never
 * throws — every failure (HTTP, network, or missing precondition) becomes one
 * plain-language string in the returned array, so a caller can just print
 * whatever comes back.
 */
export async function doctorLive(m: NetizenManifest, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const gatewayHost = m.ai?.gatewayHost;
  if (m.ai?.selfHosted !== true || !gatewayHost) {
    return [
      "ai.selfHosted is not true, or ai.gatewayHost is not declared — nothing to probe live (run `netizen doctor` without --live to see the static rules first)",
    ];
  }

  const masterKey = process.env.LITELLM_MASTER_KEY;
  if (!masterKey) {
    return ["LITELLM_MASTER_KEY is not set — export it in this shell before running `netizen doctor --live`"];
  }

  const failures: string[] = [];
  const authHeaders = { "content-type": "application/json", authorization: `Bearer ${masterKey}` };

  // 1. Liveliness — is the gateway answering at all.
  try {
    const res = await fetchImpl(`https://${gatewayHost}/health/liveliness`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      failures.push(`GET /health/liveliness on ${gatewayHost} returned ${res.status} — expected 200`);
    }
  } catch (err) {
    failures.push(`GET /health/liveliness on ${gatewayHost} failed: ${errMsg(err)}`);
  }

  // 2. A real completion from the pinned, node-controlled chat model — the
  // role that must never silently fall back to a frontier provider.
  const pinnedRoles = m.ai.sovereignty?.pinnedRoles ?? [];
  const chatRole = pinnedRoles.find((r) => r !== "embed");
  const servedModel = m.ai.sovereignty?.model;
  if (!chatRole) {
    failures.push("no pinned non-embed role declared (ai.sovereignty.pinnedRoles) — nothing to probe for a sovereign completion");
  } else {
    try {
      const res = await fetchImpl(`https://${gatewayHost}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: chatRole,
          messages: [{ role: "user", content: "Antworte mit OK" }],
          max_tokens: 4,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        failures.push(`POST /v1/chat/completions (model: ${chatRole}) returned ${res.status} — expected 200`);
      } else {
        const body = (await res.json()) as { model?: string };
        if (!servedModel) {
          failures.push("ai.sovereignty.model is not set — cannot verify the completion was served by the pinned model");
        } else if (!body.model || !body.model.includes(servedModel)) {
          failures.push(
            `POST /v1/chat/completions returned model "${body.model ?? "unset"}" — expected it to contain the served model "${servedModel}"`,
          );
        }
      }
    } catch (err) {
      failures.push(`POST /v1/chat/completions (model: ${chatRole}) failed: ${errMsg(err)}`);
    }
  }

  // 3. Embeddings — only meaningful when the node actually pinned "embed";
  // an unpinned embed role means embeddings still egress off-node by design.
  if (pinnedRoles.includes("embed")) {
    try {
      const res = await fetchImpl(`https://${gatewayHost}/v1/embeddings`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ model: "embed", input: "probe" }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        failures.push(`POST /v1/embeddings returned ${res.status} — expected 200`);
      } else {
        const body = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const vector = body.data?.[0]?.embedding;
        if (!vector || vector.length !== 1024) {
          failures.push(`POST /v1/embeddings returned a ${vector?.length ?? 0}-length vector — expected 1024`);
        }
      }
    } catch (err) {
      failures.push(`POST /v1/embeddings failed: ${errMsg(err)}`);
    }
  }

  return failures;
}
