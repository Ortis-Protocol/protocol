import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  getPreset,
  parseManifest,
  safeParseManifest,
  type DeployPlan,
  type NetizenManifest,
  type PresetId,
} from "@ortis-protocol/protocol";

/**
 * `netizen deploy` — the CLI half of "preset + a few clicks → live governance".
 *
 * The chain transactions run in the Hardhat workspace where the contracts and
 * the deployer key live (community-factory.cjs in the Röbel repo). This module
 * owns everything around that transaction: preset → factory input (plan), and
 * factory output → valid node manifest (merge). Spec:
 * docs/superpowers/specs/2026-07-31-netizen-deploy-design.md.
 */

export interface CommunityInput {
  preset: PresetId;
  slug: string;
  name: string;
  domain: string;
  chainId: number;
  rpc: string;
  attesterFounders: string[];
  citizenFounders: string[];
  safe: string;
  coordinator: { address: string; pubKey: { x: string; y: string } };
  votingPeriodSeconds?: number;
  registry?: string;
  manifestURI?: string;
}

export interface FactoryConfig {
  slug: string;
  name: string;
  manifestURI: string;
  deployPlan: DeployPlan;
  attesterFounders: string[];
  citizenFounders: string[];
  safe: string;
  coordinator: CommunityInput["coordinator"];
  votingPeriodSeconds: number;
  registry?: string;
  skipVk: boolean;
}

export interface FactoryResult {
  slug: string;
  chainId: number;
  maciVersion: string;
  communityId: string;
  contracts: Record<string, string>;
}

const ADDR = /^0x[a-fA-F0-9]{40}$/;
const SLUG = /^[a-z0-9-]+$/;
const RPC = /^(\$[A-Z0-9_]+|https?:\/\/\S+)$/;
/** Manifest `contracts` keys the factory must have produced. */
const REQUIRED_CONTRACTS = ["citizenNft", "attesterNft", "governor", "timelock", "maci", "safe"] as const;
const OPTIONAL_CONTRACTS = ["gatekeeper", "circlesGroup"] as const;

function fail(msg: string): never {
  throw new Error(`netizen deploy: ${msg}`);
}

function assertAddress(value: unknown, label: string): void {
  if (typeof value !== "string" || !ADDR.test(value)) fail(`${label} must be a 20-byte 0x address`);
}

function validateInput(input: CommunityInput): void {
  if (!SLUG.test(input.slug)) fail("slug must be lowercase kebab-case (it becomes the communityId)");
  if (!input.name) fail("name is required");
  if (!input.domain && !input.manifestURI) fail("domain (or manifestURI) is required");
  if (!Number.isInteger(input.chainId) || input.chainId <= 0) fail("chainId must be a positive integer");
  if (!RPC.test(input.rpc)) fail("rpc must be a URL or a $SECRET_REF");
  if (input.attesterFounders.length < 3) fail("need >=3 attesterFounders");
  if (input.citizenFounders.length < 3) fail("need >=3 citizenFounders");
  for (const a of [...input.attesterFounders, ...input.citizenFounders]) assertAddress(a, "founder");
  assertAddress(input.safe, "safe");
  assertAddress(input.coordinator?.address, "coordinator.address");
  if (!input.coordinator.pubKey?.x || !input.coordinator.pubKey?.y) fail("coordinator.pubKey{x,y} is required");
  if (input.registry !== undefined) assertAddress(input.registry, "registry");
}

export function planDeployment(input: CommunityInput): {
  factoryConfig: FactoryConfig;
  manifest: NetizenManifest;
  hardhatCommand: string;
} {
  validateInput(input);
  const preset = getPreset(input.preset);
  const manifestURI = input.manifestURI ?? `https://${input.domain}/.well-known/netizen.json`;
  const factoryConfig: FactoryConfig = {
    slug: input.slug,
    name: input.name,
    manifestURI,
    deployPlan: preset.deploy,
    attesterFounders: input.attesterFounders,
    citizenFounders: input.citizenFounders,
    safe: input.safe,
    coordinator: input.coordinator,
    votingPeriodSeconds: input.votingPeriodSeconds ?? 3600,
    ...(input.registry ? { registry: input.registry } : {}),
    skipVk: false,
  };
  return {
    factoryConfig,
    manifest: preset.manifest({ id: input.slug, name: input.name }),
    hardhatCommand:
      `COMMUNITY_CONFIG=<out>/${input.slug}.factory-config.json ` +
      `npx hardhat run scripts/community-factory.cjs --network gnosis`,
  };
}

export function mergeDeployment(
  manifest: NetizenManifest,
  result: FactoryResult,
  input: CommunityInput,
): NetizenManifest {
  if (result.slug !== input.slug || manifest.id !== input.slug) {
    fail(`slug mismatch: manifest "${manifest.id}", input "${input.slug}", factory output "${result.slug}"`);
  }
  if (result.chainId !== input.chainId) {
    fail(`chainId mismatch: input declares ${input.chainId}, factory output ran on ${result.chainId}`);
  }
  if (!result.maciVersion) fail("factory output is missing maciVersion");
  const contracts: Record<string, string> = {};
  for (const k of REQUIRED_CONTRACTS) {
    if (!result.contracts[k]) fail(`factory output contracts block is missing ${k}`);
    assertAddress(result.contracts[k], `contracts.${k}`);
    contracts[k] = result.contracts[k];
  }
  for (const k of OPTIONAL_CONTRACTS) {
    if (result.contracts[k]) {
      assertAddress(result.contracts[k], `contracts.${k}`);
      contracts[k] = result.contracts[k];
    }
  }
  if (!manifest.governance) fail("manifest has no governance block to stamp maciVersion into");
  const merged = {
    ...manifest,
    chain: { chainId: result.chainId, rpc: input.rpc },
    // Safe: the REQUIRED_CONTRACTS loop above guarantees every non-optional key.
    contracts: contracts as NonNullable<NetizenManifest["contracts"]>,
    governance: { ...manifest.governance, maciVersion: result.maciVersion },
  } as NetizenManifest;
  const check = safeParseManifest(merged);
  if (!check.success) fail(`merged manifest fails schema validation: ${check.error.message}`);
  // Return the raw merged object, not check.data: the schema does not yet type
  // governance.maciVersion, and zod strips unknown keys — the stamp must reach
  // the written file. Formalizing the field in OSP-2 is a queued follow-up.
  return merged;
}

export function runDeploy(
  communityPath: string,
  opts: { merge?: string; out: string },
  log: (msg: string) => void = console.log,
): void {
  const input = JSON.parse(readFileSync(resolve(communityPath), "utf8")) as CommunityInput;
  mkdirSync(opts.out, { recursive: true });
  const manifestFile = join(opts.out, `${input.slug}.netizen.json`);

  if (opts.merge) {
    const result = JSON.parse(readFileSync(resolve(opts.merge), "utf8")) as FactoryResult;
    const manifest = existsSync(manifestFile)
      ? parseManifest(JSON.parse(readFileSync(manifestFile, "utf8")))
      : planDeployment(input).manifest;
    const merged = mergeDeployment(manifest, result, input);
    writeFileSync(manifestFile, JSON.stringify(merged, null, 2) + "\n");
    log(`Merged factory output into ${manifestFile} (chain ${result.chainId}, MACI ${result.maciVersion})`);
    log(`Next: netizen render ${manifestFile}   — then netizen up`);
    return;
  }

  const { factoryConfig, manifest, hardhatCommand } = planDeployment(input);
  const configFile = join(opts.out, `${input.slug}.factory-config.json`);
  writeFileSync(configFile, JSON.stringify(factoryConfig, null, 2) + "\n");
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  log(`Planned deployment for "${input.name}" (${input.preset} preset):`);
  log(`  ${configFile}   — input for community-factory.cjs`);
  log(`  ${manifestFile}   — pre-deploy manifest (no chain/contracts yet)`);
  log(`Next, in the contracts workspace (holds artifacts + deployer key):`);
  log(`  ${hardhatCommand.replace("<out>", opts.out)}`);
  log(`Then fold the output back in:`);
  log(`  netizen deploy ${communityPath} --merge <deployments/communities/${input.slug}.json> --out ${opts.out}`);
}
