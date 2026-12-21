import { z } from "zod";
import { parseManifest, type NetizenManifest } from "./manifest.js";

/**
 * Manifest presets — the template half of "template selection + a few clicks →
 * a live governance + identity system" (Conduit study §3.4; design spec
 * 2026-07-31-community-registry-and-manifest-presets-design.md).
 *
 * A preset is INTENT, not deployment output: it yields a schema-valid
 * pre-deploy manifest skeleton (no `chain`, no `contracts` — the factory
 * writes those INTO the manifest after deploying) plus a typed DeployPlan,
 * the contract between template selection and the TenantFactory script.
 */

/** Threshold band [bps, floor, cap] — the ThresholdBands vocabulary from CitizenNFTv2. */
export const NO_CAP = 65535;
const band = z.tuple([
  z.number().int().min(0).max(10000), // basis points of the eligible set
  z.number().int().min(0), // absolute floor
  z.number().int().min(0).max(NO_CAP), // absolute cap; NO_CAP = uncapped
]);
export type ThresholdBand = z.infer<typeof band>;

export const DeployPlanSchema = z
  .object({
    membership: z.object({
      attestationAttester: band,
      attestationCitizen: band,
      revocationAttester: band,
      revocationCitizen: band,
      rejectionAttester: band,
      rejectionCitizen: band,
      /** AttesterNFTv2's own mint/revoke bands (approval, rejection). */
      attesterBands: z.object({ approval: band, rejection: band }),
      /** CitizenNFTv2 re-attestation dormancy; 0 = off (launch posture). */
      validityPeriodSeconds: z.number().int().min(0),
    }),
    governance: z.object({
      engine: z.enum(["maci", "simple"]),
      coordinator: z.enum(["shamir", "single", "none"]),
      quorumBps: z.number().int().min(0).max(10000),
      /** Absolute quorum floor (participants), applied under the percentage. */
      quorumAbsolute: z.number().int().min(0),
      timelockMinDelaySeconds: z.number().int().positive(),
    }),
    treasury: z.object({
      safeThreshold: z.number().int().positive(),
      /** Owner slots the guided flow collects before deploying the Safe. */
      safeOwners: z.number().int().positive(),
      splits: z
        .record(z.number())
        .refine(
          (s) => Object.values(s).reduce((a, b) => a + b, 0) === 100,
          "treasury splits must sum to 100",
        )
        .optional(),
    }),
    /** Register the deployment in the chain's CommunityRegistry. */
    registry: z.boolean(),
  })
  .refine(
    (p) => p.treasury.safeThreshold <= p.treasury.safeOwners,
    "safe threshold cannot exceed owner count",
  );
export type DeployPlan = z.infer<typeof DeployPlanSchema>;

export type PresetId = "town" | "verein" | "genossenschaft" | "company";

export interface NetizenPreset {
  id: PresetId;
  label: { de: string; en: string };
  /** Schema-valid pre-deploy manifest skeleton. Throws (via parseManifest) on drift. */
  manifest: (opts: { id: string; name: string }) => NetizenManifest;
  deploy: DeployPlan;
}

/** Shared skeleton: the minimum viable node plus per-preset civic intent. */
function base(
  opts: { id: string; name: string },
  type: NonNullable<NetizenManifest["type"]>,
  governance: { engine: "maci" | "simple"; coordinator: "shamir" | "single" | "none" },
  modules: Record<string, boolean>,
): NetizenManifest {
  return parseManifest({
    nsp: "0",
    manifestVersion: "1.0.0",
    id: opts.id,
    name: opts.name,
    type,
    services: { host: { provider: "hetzner", region: "eu-central" } },
    governance: {
      engine: governance.engine,
      coordinator: { type: governance.coordinator },
    },
    modules,
  });
}

// Production Röbel bands (AttesterNFTv2 + CitizenNFTv2 on Gnosis, live since 2026-06-25).
const TOWN_MEMBERSHIP: DeployPlan["membership"] = {
  attestationAttester: [3000, 2, 7],
  attestationCitizen: [0, 1, 1],
  revocationAttester: [6700, 3, NO_CAP],
  revocationCitizen: [0, 1, 1],
  rejectionAttester: [2500, 2, 5],
  rejectionCitizen: [2500, 2, 5],
  attesterBands: { approval: [5000, 3, 7], rejection: [5000, 3, 7] },
  validityPeriodSeconds: 0,
};

// Small-org bands: a board of 1-3 admits; removal still needs a supermajority.
const SMALL_ORG_MEMBERSHIP: DeployPlan["membership"] = {
  attestationAttester: [5000, 1, 3],
  attestationCitizen: [0, 1, 1],
  revocationAttester: [6700, 2, NO_CAP],
  revocationCitizen: [0, 1, 1],
  rejectionAttester: [5000, 1, 3],
  rejectionCitizen: [5000, 1, 3],
  attesterBands: { approval: [5000, 1, 3], rejection: [5000, 1, 3] },
  validityPeriodSeconds: 0,
};

export const PRESETS: readonly NetizenPreset[] = [
  {
    id: "town",
    label: { de: "Stadt / Gemeinde", en: "Town" },
    manifest: (o) =>
      base(o, "town", { engine: "maci", coordinator: "shamir" }, {
        governance: true,
        treasury: true,
        workspace: true,
        chat: true,
        ai: true,
      }),
    deploy: {
      membership: TOWN_MEMBERSHIP,
      governance: {
        engine: "maci",
        coordinator: "shamir",
        quorumBps: 400, // 4% — the Röbel production quorum shape
        quorumAbsolute: 2,
        timelockMinDelaySeconds: 3600,
      },
      treasury: {
        safeThreshold: 3,
        safeOwners: 5,
        splits: { dividend: 50, endowment: 30, reinvest: 20 },
      },
      registry: true,
    },
  },
  {
    id: "verein",
    label: { de: "Verein", en: "Association" },
    manifest: (o) =>
      base(o, "club", { engine: "maci", coordinator: "single" }, {
        governance: true,
        treasury: true,
      }),
    deploy: {
      membership: SMALL_ORG_MEMBERSHIP,
      governance: {
        engine: "maci",
        coordinator: "single",
        quorumBps: 2500, // Vereine quora are high — 25% of members
        quorumAbsolute: 2,
        timelockMinDelaySeconds: 3600,
      },
      treasury: { safeThreshold: 2, safeOwners: 3 },
      registry: true,
    },
  },
  {
    id: "genossenschaft",
    label: { de: "Genossenschaft", en: "Cooperative" },
    manifest: (o) =>
      base(o, "community", { engine: "maci", coordinator: "shamir" }, {
        governance: true,
        treasury: true,
        workspace: true,
        chat: true,
        ai: true,
      }),
    deploy: {
      membership: {
        ...SMALL_ORG_MEMBERSHIP,
        attestationAttester: [5000, 2, 5],
        revocationAttester: [6700, 3, NO_CAP],
      },
      governance: {
        engine: "maci", // 1-member-1-vote with a secret ballot is the legal point
        coordinator: "shamir",
        quorumBps: 2500,
        quorumAbsolute: 2,
        timelockMinDelaySeconds: 3600,
      },
      treasury: {
        safeThreshold: 3,
        safeOwners: 5,
        splits: { dividend: 50, endowment: 30, reinvest: 20 },
      },
      registry: true,
    },
  },
  {
    id: "company",
    label: { de: "Unternehmen", en: "Company" },
    manifest: (o) =>
      base(o, "business", { engine: "simple", coordinator: "none" }, {
        governance: true,
        treasury: true,
        workspace: true,
        ai: true,
      }),
    deploy: {
      membership: SMALL_ORG_MEMBERSHIP,
      governance: {
        engine: "simple", // public voting; MACI opt-in comes later
        coordinator: "none",
        quorumBps: 5000,
        quorumAbsolute: 2,
        timelockMinDelaySeconds: 3600,
      },
      treasury: { safeThreshold: 2, safeOwners: 3 },
      registry: true,
    },
  },
];

export function getPreset(id: PresetId): NetizenPreset {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`unknown preset: ${id}`);
  return preset;
}
