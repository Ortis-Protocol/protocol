import type { NetizenManifest } from "@ortis-protocol/protocol";
import { bundlerHostnames, nodeDomain, signerHostname } from "./render.js";

/**
 * `netizen dns` — reconciles the zone's A records with what the manifest
 * declares. Spec: docs/superpowers/specs/2026-07-31-netizen-dns-design.md.
 *
 * Standing rules (roadmap item B, fixed): plan before apply, always; NEVER
 * delete or modify a record this tool did not create — mismatches are
 * reported and left alone; configuration only, registration stays human.
 * The needed-hostname set mirrors the URLs the Caddy renderer builds vhosts
 * from — the renderer is the reference; drift between the two is a bug.
 */

export type DnsRecord = { id?: string; name: string; type: string; content: string; ttl?: number };

export type DnsPlan = {
  create: string[];
  ok: string[];
  mismatch: { name: string; current: string; wanted: string }[];
  outsideZone: string[];
};

function hostnameOf(u: string): string | undefined {
  try {
    return new URL(u).hostname;
  } catch {
    return undefined;
  }
}

/** Every hostname the node's declared services need — same set the Caddy renderer serves. */
export function hostnamesFor(m: NetizenManifest): string[] {
  const out = new Set<string>();
  const add = (u?: string) => {
    const h = u ? hostnameOf(u) : undefined;
    if (h) out.add(h);
  };
  if (m.identity && (m.identity.idp.hosted ?? "node") === "node") add(m.identity.idp.issuer);
  add(m.services.chat?.matrix?.homeserver);
  add(m.services.chat?.matrix?.mas);
  add(m.services.chat?.matrix?.element);
  add(m.services.chat?.nostr?.relay);
  const ws = m.services.workspace;
  for (const u of [ws?.nextcloud, ws?.mail, ws?.wiki, ws?.video, ws?.project, ws?.portal]) add(u);
  add(m.services.indexer?.publicRead);
  // Line B: the agentic workspace's single vhost (WebSocket + REST + media).
  add(m.services.buzz?.url);
  if (m.ai?.gatewayHost) out.add(m.ai.gatewayHost); // already a hostname, not a URL
  // Node signer + bundler rails (OSP-1, Accounts spec §3.2/§3.3): the exact
  // hostnames `renderCaddyfile` builds vhosts for, derived through the SAME
  // shared functions it uses, so this list cannot drift from the Caddyfile's.
  //
  // The signer is zone-gated on purpose, unlike everything else above: a
  // signer delegated to an externally hosted service sits on a DIFFERENT
  // apex domain, already resolves via that service's own DNS, and this zone
  // has no business minting an A record for somebody else's domain — worse,
  // pointing that name at THIS box's IP would be actively wrong. Bundler
  // hosts need no such check: they are always synthesized as
  // `bundler-<chainId>.<nodeDomain>`, so they are in-zone by construction.
  const domain = nodeDomain(m);
  const signerHost = signerHostname(m);
  if (signerHost && domain && inZone(signerHost, domain)) out.add(signerHost);
  for (const h of bundlerHostnames(m)) out.add(h);
  return [...out].sort();
}

const inZone = (name: string, zone: string) => name === zone || name.endsWith(`.${zone}`);

/** Pure diff: needed hostnames vs the zone's current A records. */
export function planDns(hostnames: string[], zone: string, ip: string, records: DnsRecord[]): DnsPlan {
  const current = new Map(
    records.filter((r) => r.type === "A").map((r) => [r.name.toLowerCase(), r.content]),
  );
  const plan: DnsPlan = { create: [], ok: [], mismatch: [], outsideZone: [] };
  for (const h of hostnames) {
    if (!inZone(h, zone)) {
      plan.outsideZone.push(h);
      continue;
    }
    const existing = current.get(h.toLowerCase());
    if (existing === undefined) plan.create.push(h);
    else if (existing === ip) plan.ok.push(h);
    else plan.mismatch.push({ name: h, current: existing, wanted: ip });
  }
  return plan;
}

/** Thin IONOS DNS API client (endpoints per go-acme/lego's production client). */
export class IonosClient {
  constructor(
    private apiKey: string,
    private baseUrl = "https://api.hosting.ionos.com/dns",
  ) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { "X-API-Key": this.apiKey, "Content-Type": "application/json", ...init?.headers },
    });
    if (!res.ok) throw new Error(`IONOS API ${init?.method ?? "GET"} ${path} → ${res.status}: ${await res.text()}`);
    return res.status === 200 ? ((await res.json()) as T) : (undefined as T);
  }

  async zoneId(zone: string): Promise<string> {
    const zones = await this.call<{ id: string; name: string }[]>("/v1/zones");
    const match = zones.find((z) => z.name === zone);
    if (!match) throw new Error(`zone "${zone}" not found in this IONOS account (zones: ${zones.map((z) => z.name).join(", ")})`);
    return match.id;
  }

  async aRecords(zoneId: string): Promise<DnsRecord[]> {
    const z = await this.call<{ records?: DnsRecord[] }>(`/v1/zones/${zoneId}?recordType=A`);
    return z.records ?? [];
  }

  async createRecords(zoneId: string, records: DnsRecord[]): Promise<void> {
    await this.call(`/v1/zones/${zoneId}/records`, { method: "POST", body: JSON.stringify(records) });
  }
}

function resolveSecret(ref: string): string {
  if (!ref.startsWith("$")) throw new Error("dns.apiKey must be a $ENV_VAR reference");
  const v = process.env[ref.slice(1)];
  if (!v) throw new Error(`${ref} is not set in the environment — export the IONOS API key first`);
  return v;
}

export async function runDns(
  m: NetizenManifest,
  opts: { apply: boolean },
  log: (msg: string) => void = console.log,
): Promise<number> {
  const dns = m.services.dns;
  if (!dns) {
    log("manifest declares no services.dns block — nothing to reconcile.");
    return 1;
  }
  const ip = m.services.host.ip;
  if (!ip) {
    log("services.host.ip is not declared — netizen dns needs the box's public IPv4 in the manifest.");
    return 1;
  }

  const hostnames = hostnamesFor(m);
  const client = new IonosClient(resolveSecret(dns.apiKey));
  const zoneId = await client.zoneId(dns.zone);
  const plan = planDns(hostnames, dns.zone, ip, await client.aRecords(zoneId));

  log(`Zone ${dns.zone} (${zoneId}) → ${ip}`);
  for (const h of plan.ok) log(`  ok        ${h}`);
  for (const h of plan.create) log(`  create    ${h} → A ${ip}`);
  for (const x of plan.mismatch) log(`  MISMATCH  ${x.name} points at ${x.current}, manifest wants ${x.wanted} — left alone, yours to change`);
  for (const h of plan.outsideZone) log(`  outside   ${h} (not under ${dns.zone} — not managed)`);

  if (!opts.apply) {
    if (plan.create.length) log(`\nPlan only. Run with --apply to create ${plan.create.length} record(s).`);
    return 0;
  }
  if (plan.create.length === 0) {
    log("Nothing to create.");
    return 0;
  }

  await client.createRecords(
    zoneId,
    plan.create.map((name) => ({ name, type: "A", content: ip, ttl: 3600 })),
  );
  // Trust nothing: re-read the zone and report what actually landed.
  const after = planDns(hostnames, dns.zone, ip, await client.aRecords(zoneId));
  const landed = plan.create.filter((h) => after.ok.includes(h));
  const missing = plan.create.filter((h) => !after.ok.includes(h));
  log(`\nCreated ${landed.length}/${plan.create.length} record(s).`);
  for (const h of missing) log(`  ! ${h} still not resolving to ${ip} in the zone — check the IONOS panel`);
  return missing.length === 0 ? 0 : 1;
}
