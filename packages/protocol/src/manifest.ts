import { z } from "zod";
import { AUDIENCES, DECISION_KINDS } from "./decisions.js";

/**
 * OSP-0 v2 — the Netizen Node Manifest.
 *
 * One signed JSON document = a sovereign node. Chain-agnostic, secrets by
 * reference (never inline), modular under a single validated root. See
 * docs/superpowers/specs/2026-07-26-netizen-node-manifest.md.
 */

const address = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "expected a 20-byte EVM address");

/**
 * A reference to a secret — NEVER an inline value. `$ENV_VAR` (resolved from the
 * environment / Fly secrets) or `vault:<path>`. This is what makes the manifest
 * safe to publish, sign, and anchor on-chain.
 */
const secretRef = z
  .string()
  .regex(
    /^(\$[A-Z0-9_]+|vault:[\w./-]+)$/,
    "must be a secret reference ($ENV_VAR or vault:path), not an inline value",
  );

/**
 * OSP-20 section 4: kinds whose content is encrypted for named readers (old
 * direct messages, seals, chat rumors, gift wraps, remote signing). A relay
 * carries them. An index and a federation link never do: copying them to more
 * places helps nobody who can read them and gives everybody else more to study.
 */
export const RESTRICTED_KINDS: readonly number[] = [4, 13, 14, 1059, 24133];
const publicKinds = z
  .array(z.number().int().nonnegative())
  .min(1)
  .refine(
    (kinds) => !kinds.some((k) => RESTRICTED_KINDS.includes(k)),
    `kinds ${RESTRICTED_KINDS.join(", ")} are readable by named readers only and may not be indexed or federated (OSP-20)`,
  );

const urlOrSecret = z.union([z.string().url(), secretRef]);

/** A chainId used as an object key — object keys are always strings in JSON,
 * so this is what keeps `authBridge.rpc` / `authBridge.paymaster` from
 * silently accepting a typo'd, non-numeric key that render would then just
 * never look up. */
const chainIdKey = z.string().regex(/^[0-9]+$/, "must be a numeric chain id string");

const RelyingParty = z.object({
  id: z.string().min(1),
  redirectUris: z.array(z.string().url()).min(1),
  scopes: z.array(z.string()).optional(),
});

/** OSP-1 — Identity & SSO. The node's own sovereign OIDC IdP + membership + federation. */
const Identity = z.object({
  idp: z.object({
    issuer: z.string().url(),
    discovery: z.string().url(),
    /**
     * Where the identity provider RUNS. "node" = provisioned by the installer on
     * this node's box. "external" = already hosted elsewhere (e.g. Fly), so the
     * installer must NOT start a second keystone or route to a local one — it
     * only points the other services at `issuer`. Defaults to "node".
     */
    hosted: z.enum(["node", "external"]).optional(),
    jwks: secretRef,
    authMethods: z
      .array(z.enum(["wallet-siwe", "google", "apple", "facebook", "email"]))
      .min(1),
    scopes: z.array(z.string()).min(1),
    claims: z.array(z.string()).min(1),
  }),
  // The swappable wallet→account seam (MISSION G2). Flipping providers is a manifest edit.
  // The ERC-4337 fields are what "Netizen mints accounts on its own rails" needs.
  authBridge: z.object({
    provider: z.enum(["thirdweb", "netizen"]),
    chain: z.number().int().positive(),
    accountType: z.literal("erc4337-smart"),
    bundlerRpc: secretRef.optional(),
    /**
     * Kernel account-derivation overrides — `entryPoint`, `factory`,
     * `implementation`, `validator`. CONSUMED since Phase B: `netizen
     * render` passes them to the signer as `SIGNER_ENTRYPOINT` /
     * `SIGNER_ACCOUNT_*`, where they change every member's derived
     * smart-account ADDRESS. Omit them all to get the audited Kernel v3.1
     * pins (verified bytecode-identical on Gnosis + Base — see
     * `@ortis-protocol/signer`'s `KERNEL_DEFAULTS`); set them only for a
     * sovereign deployment running its own account contracts, and never
     * change them on a node that has already minted accounts.
     */
    entryPoint: address.optional(),
    factory: address.optional(),
    implementation: address.optional(),
    validator: address.optional(),
    /**
     * Community guardian recovery at account GENESIS (Accounts spec
     * recovery Layer 2; Phase B spec D3): when set, every NEW account's
     * initConfig installs the recovery executor with this guardian — which
     * bakes it into the account's address. DECLARED BUT NOT YET RENDERED:
     * `netizen render` fails loudly on this field until the
     * recovery-executor tranche lands, because silently ignoring it would
     * mint addresses without the guardian the operator asked for,
     * permanently.
     */
    recovery: z
      .object({
        /** The community guardian (e.g. the attester Safe) that may rotate
         * a member's root signer after the timelock, with member veto. */
        guardian: address,
        /** Timelock before a guardian-initiated rotation executes. */
        delaySeconds: z.number().int().positive().optional(),
      })
      .optional(),
    /**
     * The deployed `NetizenVerifyingPaymaster` contract's address, per
     * chain, keyed by chainId as a STRING (same convention as `rpc` below) —
     * a single global address cannot be right, since a paymaster is
     * deployed separately per chain. CONSUMED by the signer today
     * (`packages/signer/src/cli-env.ts`'s `parsePaymasters`, read by
     * `api.ts`): it is the EIP-712 domain's `verifyingContract` for
     * `POST /v1/sponsor` on that chain, and a chain present in
     * `authBridge.sponsorship`'s budgets but absent here answers
     * `404 NOT_FOUND` rather than signing a voucher no on-chain contract
     * could redeem. `netizen render` passes this through as
     * `SIGNER_PAYMASTERS` JSON on the signer service.
     */
    paymaster: z.record(chainIdKey, address).optional(),
    /**
     * Enabled chain IDs for this node's accounts. Lowest index is the primary chain
     * (where the smart account is deployed). Chain-agnostic account systems (e.g.
     * Circles on multiple chains) declare them here instead of picking one canonical
     * chain. OSP-1, Accounts spec §3.1.
     */
    chains: z
      .array(z.number().int().positive())
      .min(1)
      .refine(
        (arr) => new Set(arr).size === arr.length,
        "authBridge.chains must not contain duplicate chain IDs — a duplicate renders a duplicate compose service key",
      )
      .optional(),
    /**
     * Per-chain RPC for every entry in `chains[]` beyond the primary chain.
     * The primary chain's RPC is the manifest's own top-level `chain.rpc`;
     * this fills in the rest, keyed by chainId as a STRING (object keys are
     * always strings in JSON). Same value rule as every other RPC endpoint
     * here: a URL or a secret reference, never an inline secret. Without an
     * entry for a non-primary chain, `netizen render` cannot resolve that
     * chain's bundler RPC and fails loudly rather than emitting a broken
     * service.
     */
    rpc: z.record(chainIdKey, urlOrSecret).optional(),
    /**
     * Per-chain Myotis (verifying light client) RPC — proof-served state so
     * no trusted RPC provider sits in the community's loop (Phase B spec
     * §9). Keyed by chainId as a STRING. Rendered as `SIGNER_VERIFIED_RPC`
     * and consumed by the SDK's `ChainReader` for its `eth_` reads
     * (getCode / EntryPoint nonce / fees); bundler methods stay on the raw
     * rail. Optional and additive — absent, reads use `rpc`/`chain.rpc`.
     * The operator runs the Myotis node (its repo ships `deploy/` units);
     * auto-rendering a Myotis container waits on a pinned image.
     */
    verifiedRpc: z.record(chainIdKey, urlOrSecret).optional(),
    /**
     * The node's signing service — OSP-1, Accounts spec §3.2. Manages signing keys
     * and signing operations for off-chain authentication and on-chain proposals.
     * A node may run its own signer or delegate to an external one; this block
     * declares which services are running.
     */
    signer: z.object({
      /**
       * The signer service URL. Omitted if the signer runs only locally (on the
       * same machine as the node). Required if delegating to an external signer
       * service on another host.
       */
      url: z.string().url().optional(),
      /**
       * The signer's master key — ALWAYS a secret reference ($ENV_VAR or vault:path),
       * never an inline value. This key is the root secret for all derived keys
       * used to sign proposals and transactions.
       */
      masterKey: secretRef.optional(),
      /**
       * Whether this signer is currently enabled. Defaults to true; set false
       * to temporarily disable signing without removing the config.
       */
      enabled: z.boolean().optional(),
    }).strict().optional(),
    /**
     * One ERC-4337 bundler (Alto) per declared chain — OSP-1, Accounts spec
     * §3.3/§3.4. Same "gasless path" story as `signer` above: declaring this
     * IS what turns `chains[]` into a rendered rail rather than a chain-ID
     * list nobody backs with infrastructure. `netizen render` emits one
     * compose service (`bundler-<chainId>`) per `chains[]` entry; a node
     * that declares `chains` but no bundler rail gets flagged by `doctor`.
     */
    bundler: z.object({
      /** Defaults to true once declared, same convention as `signer.enabled`. */
      enabled: z.boolean().optional(),
      /** Overrides the default Alto image (a pinned tag, never `:latest` — a
       * container holding a funded executor key must not float). */
      image: z.string().optional(),
    }).strict().optional(),
    /**
     * Sponsorship — OSP-1, Accounts spec §3.2/§3.4: the signer's
     * `POST /v1/sponsor` endpoint (fail-closed per-chain gas budgets +
     * EIP-712 vouchers, `packages/signer`'s Task 2/3). Declaring this is
     * what turns that policy plane into a reachable rendered node — without
     * it, `netizen render` never emits `SIGNER_BUDGETS`/`SIGNER_SPONSOR_KEY`
     * and `/v1/sponsor` 404s forever on every installer-rendered node.
     */
    sponsorship: z
      .object({
        /** Defaults to true once declared, same convention as `signer.enabled` / `bundler.enabled`. */
        enabled: z.boolean().optional(),
        /**
         * The key that signs sponsorship vouchers — ALWAYS a secret
         * reference, never the vault master key (a compromised sponsor key
         * can only mint bounded-cost vouchers, never touch a member's own
         * funds). `netizen render` fails loudly if `enabled` and this is
         * absent, rather than standing up a budget with no key to sign it.
         */
        signerKey: secretRef.optional(),
        /**
         * Per-chain daily gas budgets this node is willing to sponsor.
         * `dailyCapWei` is a decimal wei STRING (JSON has no bigint). Every
         * `chainId` here must also appear in `authBridge.chains` (or be the
         * manifest's own top-level chain) — `netizen render` fails loudly
         * on a budget for a chain this node has no rail for.
         */
        budgets: z
          .array(
            z
              .object({
                chainId: z.number().int().positive(),
                dailyCapWei: z.string().regex(/^[0-9]+$/, "dailyCapWei must be a decimal wei string"),
              })
              .strict(),
          )
          .optional(),
        /** Per-voucher cost ceiling, decimal wei string. The signer's own
         * default (0.03 native token) applies when omitted. */
        maxVoucherWei: z.string().regex(/^[0-9]+$/, "maxVoucherWei must be a decimal wei string").optional(),
      })
      .strict()
      .optional(),
  }),
  // Drives the keystone's first-party client list (apps/roebel-id firstPartyClientIds).
  relyingParties: z.array(RelyingParty),
  membership: z.object({
    credential: z.string(),
    admission: z.object({
      attesterBand: z.string(),
      sybilTier: z.string(),
    }),
    portable: z.boolean(),
    exitable: z.boolean(),
  }),
  // OSP-6 agent principals from the same IdP.
  agentIdentity: z.object({
    grant: z.literal("client_credentials"),
    delegation: z.literal("rfc8693-act"),
    killSwitch: z.boolean(),
  }),
  // "Sign in with <node>" — peer-to-peer, never central.
  federation: z.object({
    trustedIssuers: z.array(z.string().url()),
    registry: z.string().optional(),
  }),
});

/** OSP-2 — on-chain governance (MACI + coordinator). */
const Governance = z.object({
  engine: z.enum(["maci", "simple", "none"]),
  /**
   * Protocol version the community's votes run on (e.g. "2.5.0"). Stamped by
   * `netizen deploy --merge` from the factory output — an upgrade is an
   * explicit, per-community manifest change, never a silent global assumption.
   */
  maciVersion: z.string().optional(),
  quorum: z.record(z.unknown()).optional(),
  coordinator: z.object({
    type: z.enum(["shamir", "single", "none"]),
    threshold: z.string().optional(),
    pubkey: secretRef.optional(),
  }),
  executionMatrix: z.record(z.unknown()).optional(),
});

/** OSP-3 — treasury / fiscal constitution. Signers are authoritative ON-CHAIN (the Safe). */
const Treasury = z.object({
  safe: address,
  threshold: z.number().int().positive().optional(),
  signers: z.array(address).optional(),
  splits: z
    .record(z.number())
    .refine(
      (s) => Object.values(s).reduce((a, b) => a + b, 0) === 100,
      "treasury.splits must sum to 100",
    )
    .optional(),
  agentBudgets: z
    .array(z.object({ role: z.string(), cap: z.string(), token: z.string() }))
    .optional(),
});

/** OSP-7 (new) — the deployable infrastructure layer. */
const Services = z.object({
  /** `ip` = the box's public IPv4 — declarative like everything else; `netizen dns` targets it. */
  host: z.object({ provider: z.string(), region: z.string(), ip: z.string().ip({ version: "v4" }).optional() }),
  /**
   * DNS reconciliation (`netizen dns plan|apply`). The installer already knows
   * every hostname the node needs; this block names the zone it may manage.
   * Configuration only — domain registration stays a human act. The apiKey is
   * a secret REFERENCE, never an inline value (same rule as every secret here).
   */
  dns: z
    .object({
      provider: z.literal("ionos"),
      zone: z.string().min(1),
      apiKey: secretRef,
    })
    .optional(),
  // The openDesk-equivalent office suite. Nextcloud/Collabora + Matrix are provisioned
  // by the installer today; mail/wiki/video/project/portal are modeled here and
  // provisioned on the roadmap. Each lights up its dashboard tile only when set.
  workspace: z
    .object({
      nextcloud: z.string().url().optional(), // files
      collabora: z.boolean().optional(), // collaborative docs
      groupFolders: z.boolean().optional(), // shared folder per org
      /**
       * Origins allowed to act as a WOPI host against this node's Collabora —
       * i.e. the app that embeds the editor. Without the app's own origin here,
       * Collabora refuses to render its documents.
       */
      wopiHosts: z.array(z.string().url()).optional(),
      /**
       * Enable user_oidc bearer-token validation, which lets the app call
       * WebDAV/OCS with the citizen's access token instead of a password.
       * Needs user_oidc >= 7.4.0.
       */
      bearerValidation: z.boolean().optional(),
      mail: z.string().url().optional(), // Open-Xchange (mail/calendar/contacts)
      wiki: z.string().url().optional(), // XWiki
      video: z.string().url().optional(), // Jitsi
      project: z.string().url().optional(), // OpenProject
      portal: z.string().url().optional(), // openDesk-style launcher
    })
    .optional(),
  // The community data backend (Netizen Node). Modeled here; provisioning is roadmap.
  backend: z
    .object({
      provider: z.enum(["supabase", "postgres"]),
      url: urlOrSecret.optional(),
      realtime: z.boolean().optional(),
      edgeFunctions: z.boolean().optional(),
    })
    .optional(),
  chat: z
    .object({
      matrix: z
        .object({
          homeserver: z.string().url(),
          mas: z.string().url(),
          element: z.string().url(),
        })
        .optional(),
      nostr: z
        .object({
          relay: z.string().regex(/^wss:\/\//, "nostr relay must be a wss:// url"),
          groupsRelay: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * OSP-10 — the cross-node query layer.
   *
   * Federation gives a node two stores (its own relay and its peers' mirror) and
   * no way to ask a question across them. The indexer is that: search, time
   * ranges, per-author history, and provenance — which node did this come from.
   *
   * `publicRead` exposes it at a hostname. Everything it serves already came off
   * world-readable relays, so publishing leaks nothing new, and it is what lets a
   * PEER's agent query this node. A community that wants it internal-only omits it.
   */
  indexer: z
    .object({
      publicRead: z.string().url().optional(),
      /** Event kinds to index. No implicit "all" — widening is a visible edit. */
      kinds: publicKinds,
      ingestIntervalSeconds: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * Open sign-up: anyone may bind an account they made themselves and then write
   * to the relay (OSP-4 section 3.2). Declaring it IS the decision to let people
   * who are not citizens publish. The limits bound what a script can do with
   * free accounts; clients read `url` to know where to register.
   */
  signup: z
    .object({
      url: z.string().url().startsWith("https://"),
      /** New accounts per connection and day. Default 5. */
      perConnection: z.number().int().positive().optional(),
      /** New accounts per day, all connections together. Default 50. */
      perDay: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * The public-data publisher: mirrors the node's public datasets onto its own
   * relay as signed replaceable events, each under a node-held per-organisation
   * identity. Naming a dataset here IS the decision to make it open data —
   * which is exactly the kind of decision that belongs in a reviewable diff.
   */
  publisher: z
    .object({
      datasets: z.array(z.enum(["events", "cinema", "orgs", "articles", "marketplace", "deals", "news", "businesses", "notices", "menus", "proposals", "forum", "vorhaben", "orgtools", "listings"])).min(1),
      intervalSeconds: z.number().int().positive().optional(),
      /**
       * The reverse direction: posts and interactions signed by bound citizens
       * in ANY Nostr client flow back into the app's own tables. This is what
       * makes multi-client true rather than half-true.
       */
      backfeed: z.boolean().optional(),
      /**
       * Public https base of the node's web app. `orgtools` events (OSP-17) use it
       * to link to the join route and the campaign page; without it they carry no links.
       */
      publicBase: z.string().url().startsWith("https://").optional(),
    })
    .optional(),
  /**
   * Metered machine-scale access to the public record (x402).
   *
   * Human-scale reads stay free; /bulk, /export and /firehose on the index
   * host answer 402 until paid. Every settlement lands in `payTo` (the
   * treasury Safe) on this node's own chain; `split` fixes the author share
   * recorded per sale. Spec: docs/superpowers/specs/2026-08-05-x402-*.md
   */
  metering: z
    .object({
      payTo: address,
      /** CAIP-2 chain id, e.g. "eip155:100". Must match `chain.chainId`. */
      network: z.string().regex(/^eip155:\d+$/, "network must be a CAIP-2 eip155 id"),
      /** Settlement token — must implement EIP-3009 (probe before declaring). */
      asset: address,
      /** The token's EIP-712 domain, needed by payers to sign authorizations. */
      assetName: z.string().min(1),
      assetVersion: z.string().min(1),
      assetDecimals: z.number().int().min(0).max(36),
      /** Atomic-unit integer strings — a price with a decimal point is a bug. */
      prices: z.object({
        bulk: z.string().regex(/^\d+$/),
        export: z.string().regex(/^\d+$/),
        firehoseDay: z.string().regex(/^\d+$/),
      }),
      split: z
        .record(z.number())
        .refine(
          (s) => Object.values(s).reduce((a, b) => a + b, 0) === 100,
          "metering.split must sum to 100",
        ),
      /** Months until unclaimed author accruals roll to the treasury. */
      unclaimedMonths: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * Line B: the agentic workspace — stock `block/buzz`, deployed as upstream's
   * own bundle (relay + dedicated Postgres 17 + Redis + MinIO). Dedicated on
   * purpose: upstream pins postgres:17 while the node's shared Postgres is 16,
   * and isolation keeps a fast-moving v0.5.x upstream away from civic data.
   * Channels are relay-gated (NIP-42 auth + NIP-43 membership), NOT E2EE —
   * nothing downstream may claim otherwise. FORK-LAST: this block configures
   * upstream, it never patches it.
   */
  buzz: z
    .object({
      /** Public hostname — one vhost serves WebSocket, REST and media. */
      url: z.string().url(),
      /**
       * Build tag on ghcr.io/block/buzz. Upstream publishes no semver image
       * tags — pin a `sha-<7>` (B0.1 notes record the matching digest);
       * `main` would make every deploy a different Buzz.
       */
      imageTag: z.string().regex(/^sha-[0-9a-f]{7}$/, "pin ghcr.io/block/buzz:sha-<7> — never main/latest"),
      /**
       * Bootstrap owner of the closed relay, a 64-hex Nostr pubkey (not npub).
       * For Röbel this is the operator's wallet-derived key, so relay ownership
       * is provable against the same identity that owns everything else.
       */
      ownerPubkey: z.string().regex(/^[0-9a-f]{64}$/, "owner must be a 64-hex nostr pubkey (hex, not npub)"),
      /**
       * Agent members this manifest authorizes on the workspace relay — the
       * same rule as agents.a2a.relayPubkeys: declaring the key IS the
       * authorization, and a revocation is a reviewable diff. Applied as
       * relay-signed kind:13534 membership events (buzz/add-members.sh).
       */
      agentPubkeys: z.array(z.string().regex(/^[0-9a-f]{64}$/, "agent keys are 64-hex nostr pubkeys")).optional(),
      /**
       * Resident agents — the runtime half of what `agentPubkeys` admits. Each
       * entry runs a 24/7 `buzz-acp` harness container ON the node under the
       * agent's canonical identity (Autar M1: schedules and memory survive
       * every human logging off). Removing an entry + `netizen up` stops the
       * runtime; relay-membership revocation stays a `buzz-admin remove-member`
       * step, recorded in the B0 notes. The image is built ONCE from the pinned
       * upstream tag (the installer applies, it never compiles).
       */
      acpAgents: z
        .array(
          z.object({
            /** Lowercase slug — the same name `deriveAgentIdentity` was given. */
            name: z.string().regex(/^[a-z0-9-]+$/, "agent name must be a lowercase slug"),
            /**
             * The agent's own key, derived ON the box from NODE_AGENT_SECRET
             * (recipe in the B0 notes). Reference only — an inline key here
             * would put an identity into git.
             */
            privateKey: secretRef,
            /** Model-provider key for the Claude ACP adapter. Reference only. */
            anthropicApiKey: secretRef,
            /**
             * Our runtime image: upstream `buzz-acp` + `buzz-cli` + the Claude
             * ACP adapter, built once per upstream tag. Pinned — never latest.
             */
            image: z.string().regex(/^netizen\/buzz-acp:v[0-9][a-z0-9.\-]*$/, "pin netizen/buzz-acp:v<upstream-tag> — never latest"),
          }),
        )
        .optional(),
      /**
       * Required by construction: declaring the workspace without its secrets
       * would render a bundle that crash-loops on first boot. References only.
       */
      secrets: z.object({
        postgresPassword: secretRef,
        redisPassword: secretRef,
        s3AccessKey: secretRef,
        s3SecretKey: secretRef,
        /** The relay's own signing key — membership events are signed with it. */
        relayPrivateKey: secretRef,
        gitHookHmac: secretRef,
      }),
    })
    .optional(),
  // Secret references only (guards the "secrets by reference" rule).
  secrets: z.record(secretRef).optional(),
});

/**
 * How sensitive a payload is. An engine may carry its own class or anything below it.
 *
 * THE ORDER OF THESE MEMBERS IS LOAD-BEARING, not cosmetic: the router derives
 * its sensitivity ranking from `.options` (see `@ortis-protocol/router`'s
 * `classificationRank`), so the array must stay sorted least- to most-sensitive.
 * Reordering it silently reorders the §9 invariant that keeps sensitive data on
 * hardware the operator controls. Adding a member is a deliberate act — decide
 * where it sits in the ordering before adding it.
 */
export const ClassificationSchema = z.enum(["public", "internal", "sensitive"]);

/**
 * How long the *surface* may wait — set by where the request arrives, not by the task.
 *
 * Same rule as `ClassificationSchema`: the order is the ranking, fastest first,
 * and `@ortis-protocol/router`'s `latencyRank` reads it from `.options`.
 */
export const LatencyClassSchema = z.enum(["flash", "interactive", "batch"]);

/**
 * A single model endpoint the router may dispatch to (Autar design §5.5).
 *
 * Declaring an engine here IS the authorisation to send data to it, so the
 * schema — not a code path — is where the §9 classification invariant lives:
 * a hosted endpoint can never carry `sensitive` data, because the data would
 * leave hardware we control. `measuredTtftMs` is a benchmark result, not an
 * aspiration; re-benchmarking a tier is a manifest change, not a code change.
 */
export const EngineSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/, "engine id must be a lowercase slug"),
    endpoint: z.string().url(),
    /** Wire protocol spoken at `endpoint`, not the vendor. Z.ai speaks anthropic. */
    api: z.enum(["anthropic", "openai"]),
    model: z.string().min(1),
    /** Omitted for a self-hosted endpoint that needs no credential. */
    apiKey: secretRef.optional(),
    selfHosted: z.boolean(),
    classificationCeiling: ClassificationSchema,
    latencyClass: LatencyClassSchema,
    measuredTtftMs: z.number().int().positive(),
    pricePerMTokIn: z.number().nonnegative(),
    pricePerMTokOut: z.number().nonnegative(),
    contextLimit: z.number().int().positive(),
  })
  .superRefine((engine, ctx) => {
    if (engine.classificationCeiling === "sensitive" && !engine.selfHosted)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `engine "${engine.id}": only a self-hosted engine may carry a sensitive ceiling`,
      });
  });

export type Engine = z.infer<typeof EngineSchema>;

/** OSP-8 (new) — sovereign AI: model routing, sovereignty tier, MCP, data-egress, agent workers. */
const Ai = z
  .object({
    gateway: z.string(), // e.g. "litellm"
    selfHosted: z.boolean().optional(), // does the gateway run on the node
    gpuHost: z.string().optional(), // EU GPU host for sovereignty-tier models
    /** The node's own public hostname for the AI gateway (e.g. "ai.roebel.app"). Declared, never derived: two nodes sharing one GPU rail must not share a gateway name, and declaring the hostname IS the authorisation to serve it. */
    gatewayHost: z.string().optional(),
    models: z.record(z.string()),
    /**
     * The router's engine registry (Autar design §5.5). Separate from `models`
     * on purpose: `models` maps a role to a bare model name for the gateway,
     * while an engine carries the routing facts — ceiling, latency, price.
     * Adding this as a new field keeps every existing manifest valid.
     */
    engines: z.array(EngineSchema).optional(),
    sovereignty: z
      .object({
        tier: z.string(),
        model: z.string().optional(),
        dataEgressPolicy: z.string(),
        /** Roles that MUST resolve to node-controlled backends. Render maps them to the gpuHost; doctor refuses selfHosted without them. */
        pinnedRoles: z.array(z.string()).optional(),
      })
      .optional(),
    /** Manifest-declared RAG corpus: naming a corpus here IS the decision about who may query it. */
    corpus: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]+$/, "corpus id must be a lowercase slug"),
          description: z.string().min(1),
          /** Manifest-declared visibility class (spec §5.2): naming a corpus here IS the decision about who may query it. */
          visibility: z.enum(["internal", "members", "public", "sellable-as-answers"]),
        }),
      )
      .optional(),
    mcp: z.object({ toolBus: z.string().url() }).optional(),
    contextGraph: z.boolean().optional(),
    /**
     * Fine-tuning — a committed-but-GATED roadmap item (spec §6.3). Declaring
     * this block early keeps the schema honest about intent rather than
     * inventing the shape later under deadline pressure. The gate has two
     * parts: AI Act deployer-vs-provider counsel (fine-tuning a model can flip
     * which role a node holds under the Act) and a leakage review (a model
     * tuned on a community's own data can memorise and later surface it).
     * `enabled` can only ever be `false` until both clear — there is
     * deliberately no path to `true` in this schema yet.
     */
    tuning: z.object({ enabled: z.literal(false) }).optional(),
    // Long-running agent workers (the "AI members" of the Buzz-like workspace).
    workers: z
      .array(z.object({ name: z.string(), model: z.string().optional(), transport: z.enum(["xmtp", "nostr"]).optional() }))
      .optional(),
  })
  .superRefine((ai, ctx) => {
    const roles = Object.keys(ai.models ?? {});
    for (const r of ai.sovereignty?.pinnedRoles ?? [])
      if (!roles.includes(r))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `pinnedRoles: "${r}" is not a declared model role` });
    const seen = new Set<string>();
    for (const e of ai.engines ?? []) {
      if (seen.has(e.id))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate engine id: "${e.id}"` });
      seen.add(e.id);
    }
  });

/**
 * OSP-9 — federation. Which OTHER nodes this one exchanges public data with.
 *
 * Deliberately top-level and NOT inside `identity.federation`: that block means
 * OIDC trusted issuers — *who may log in here*. Which nodes mirror each other's
 * public record is a different question, and two things called "federation" in
 * one manifest is a trap for whoever reads it next.
 *
 * Declaring a peer IS the authorisation — the same principle as `alwaysAllow`
 * agent keys: an operator putting it in the manifest is the decision, and it is
 * auditable in a git diff. A future `peerRegistry` can populate this same shape
 * from an on-chain contract without changing anything downstream.
 *
 * Federation is PULL-ONLY, so there is no direction to configure. A node reaches
 * out, reads a peer's public record, and stores it in its own federation mirror.
 * No node ever writes into another node's database — each decides what it
 * ingests, and both ends still converge on the same set. That is a sovereignty
 * property, not an implementation detail.
 */
const Peer = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "peer id must be a lowercase slug"),
  name: z.string().min(1),
  /**
   * The peer's relay.
   *
   * `wss://` always. Plaintext `ws://` is permitted ONLY for a host with no dot —
   * a container/service name or `localhost` — which cannot be routed off the
   * machine. The rule being encoded is "never plaintext across a network you do
   * not control", not "always TLS": demanding a public DNS name and a certificate
   * for a same-host test fixture would push people toward disabling the check.
   */
  relay: z
    .string()
    .refine(
      (u) =>
        /^wss:\/\/.+/.test(u) ||
        /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\]|[^./:]+)(:\d+)?(\/.*)?$/.test(u),
      "a peer relay must be wss://, or ws:// only for a same-host name (no dot)",
    ),
  /**
   * Event kinds this link carries. There is no implicit "all": a link that
   * declares nothing carries nothing, so widening what leaves the node is always
   * a visible edit.
   */
  kinds: publicKinds,
  /**
   * Why this peer is trusted, in plain language. Required: a trust decision with
   * no stated reason is one nobody can review later, and this is the file a
   * contributor reads to understand who this node talks to.
   */
  why: z.string().min(1, "state why this peer is trusted"),
});

/** OSP-6 — agent charter + agent-to-agent transport. */
const Agents = z.object({
  charter: z.object({
    scopes: z.array(z.string()),
    killSwitch: z.boolean(),
    auditSink: z.string().optional(),
    x402Bounds: z.record(z.unknown()).optional(),
  }),
  a2a: z
    .object({
      transport: z.enum(["xmtp", "nostr"]),
      nostrKey: z.string().optional(),
      /**
       * Nostr pubkeys (64-hex) of this node's own agents, which keep relay write
       * access across every allow-list sync.
       *
       * An agent's key is NIP-06 derived from an agent smart account that holds
       * no CitizenNFT, so the citizen-membership syncer would erase it on the
       * next pass. Declaring it here IS the authorisation — auditable in git,
       * rather than hand-added to a generated file that is about to be rewritten.
       */
      relayPubkeys: z
        .array(z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase 64-hex nostr pubkey"))
        .optional(),
    })
    .optional(),
  /**
   * The node's mention-answering agent, run as a rendered service.
   *
   * Declared here — not hand-started with `docker run` — because an agent that
   * exists outside the manifest undercuts the whole governance story: its
   * bounds, its model and its very existence should be a reviewable diff, and a
   * hand-started container is exactly how Röbel ended up with a stray duplicate
   * watcher burning tokens for a day.
   */
  watcher: z
    .object({
      /** Agent name slug — the identity is derived from (node secret, node id, this). */
      agent: z.string().regex(/^[a-z0-9-]+$/, "agent name must be a lowercase slug"),
      displayName: z.string().optional(),
      /** Model for answers. The watcher's own default applies when omitted. */
      model: z.string().optional(),
      perAuthorPerHour: z.number().int().positive().optional(),
      perDay: z.number().int().positive().optional(),
    })
    .optional(),
});

/**
 * OSP-9 — node operations: durability and host hardening.
 *
 * Sovereignty means owning the infrastructure AND the responsibility. A managed
 * SaaS quietly does this work for you; a sovereign node does not. **A node you
 * cannot restore from is less sovereign than the SaaS it replaced**, so this
 * block is declarative like everything else — node #2 inherits the durability,
 * it does not repeat the mistake.
 */
const Operations = z.object({
  backup: z
    .object({
      /** systemd OnCalendar expression. "02:30" = nightly at 02:30 local. */
      schedule: z.string().default("02:30"),
      /** Local dumps older than this are pruned. Offsite retention is restic's. */
      retentionDays: z.number().int().positive().default(14),
      /**
       * What to dump. Postgres is transaction-consistent (`pg_dump -Fc`);
       * Nextcloud's data dir is captured under maintenance mode so files and DB
       * agree; strfry is exported as JSONL because copying a live LMDB is not safe.
       */
      include: z.array(z.enum(["postgres", "nextcloud", "strfry"])).optional(),
      /**
       * Off-box destination. A snapshot on the same provider is NOT a backup
       * strategy — it dies with the account. `restic-sftp` targets e.g. a Hetzner
       * Storage Box; credentials come from .env, never from this manifest.
       */
      offsite: z.enum(["restic-sftp", "restic-s3", "none"]).default("none"),
    })
    .optional(),
  hardening: z
    .object({
      /** false ⇒ installer sets `PasswordAuthentication no` (keys only). */
      sshPasswordAuth: z.boolean().optional(),
      fail2ban: z.boolean().optional(),
    })
    .optional(),
  /**
   * Emit machine-readable health at a stable path so an AI agent can read node
   * state as data instead of scraping human prose. See `ops/status.json`.
   */
  agentReadableHealth: z.boolean().optional(),
});

/**
 * OSP-12 — the Public Decision Record: the proposal pipeline as public,
 * signed events. See docs/superpowers/specs/2026-07-31-nsp12-public-decision-record-design.md §7.
 *
 * Agents are referenced by watcher-style slug (identity derived from the node
 * secret, like `agents.watcher.agent`) — not by raw key, which would be a
 * second identity scheme in one manifest. Bodies name the publisher SCOPE
 * their notices are signed under, because notices are org-scope speech.
 */
const agentSlug = z.string().regex(/^[a-z0-9-]+$/, "agent name must be a lowercase slug");
const RecordBlock = z.object({
  decisions: z.object({
    kinds: z
      .object({
        head: z.number().int().positive().default(DECISION_KINDS.head),
        transition: z.number().int().positive().default(DECISION_KINDS.transition),
        meeting: z.number().int().positive().default(DECISION_KINDS.meeting),
        meinungsbild: z.number().int().positive().default(DECISION_KINDS.meinungsbild),
        impact: z.number().int().positive().default(DECISION_KINDS.impact),
        cycle: z.number().int().positive().default(DECISION_KINDS.cycle),
      })
      .default({}),
    agents: z
      .object({
        editor: z
          .object({
            agent: agentSlug,
            /** After this many days without activity the editor may park a draft (`ruhend`). */
            staleAfterDays: z.number().int().positive().default(180),
          })
          .optional(),
        impact: z
          .object({
            agent: agentSlug,
            audiences: z.array(z.enum(AUDIENCES)).min(1).default([...AUDIENCES]),
          })
          .optional(),
      })
      .optional(),
    /** Formal decision bodies whose signed notices gate beschlossen/abgelehnt. */
    bodies: z
      .array(z.object({ id: z.string().regex(/^[a-z0-9-]+$/), noticeScope: z.string().min(1) }))
      .optional(),
    cycle: z.object({ current: z.string().regex(/^[a-z0-9-]+$/) }).optional(),
  }),
});

export const NetizenManifestSchema = z.object({
  nsp: z.literal("0"),
  manifestVersion: z.string().regex(/^\d+\.\d+\.\d+$/, "expected semver"),
  id: z.string().regex(/^[a-z0-9-]+$/, "node id must be a lowercase slug"),
  name: z.string().min(1),
  // A node is ANY sovereign entity — not just a town. The stack empowers
  // individuals, businesses, clubs, institutions, communities, and AI agents
  // equally; each runs its own node (identity + wallet + governance + AI).
  type: z
    .enum(["community", "town", "individual", "business", "club", "institution", "agent"])
    .optional(),

  /**
   * Everything from here to `services` is OPTIONAL — the civic stack.
   *
   * The minimum viable Netizen node is an id, a name and some services: a relay
   * that federates is a legitimate node. Requiring a Safe, a MACI deployment, an
   * OIDC issuer and six contract addresses before anyone can run one turns "fork
   * this" into "reproduce a whole town first", which is the opposite of the point.
   *
   * Röbel declares all of it. A contributor's relay-only node declares none of it,
   * and the installer simply emits nothing for what is absent.
   */
  chain: z
    .object({
      chainId: z.number().int().positive(),
      rpc: urlOrSecret,
    })
    .optional(),
  contracts: z.object({
    citizenNft: address,
    attesterNft: address,
    governor: address,
    timelock: address,
    maci: address,
    safe: address,
    circlesGroup: address.optional(),
    gatekeeper: address.optional(),
    /** OSP-14 — the community's OrgRegistry. Absent means orgs are not yet onchain. */
    orgRegistry: address.optional(),
  }).optional(),

  identity: Identity.optional(),
  governance: Governance.optional(),
  treasury: Treasury.optional(),
  services: Services,
  ai: Ai.optional(),
  agents: Agents.optional(),
  operations: Operations.optional(),
  /** OSP-9 — nodes this one mirrors public events with. Absent means no federation. */
  peers: z.array(Peer).optional(),
  /** OSP-12 — the public decision record. Absent means the node does not run the pipeline. */
  record: RecordBlock.optional(),

  branding: z
    .object({
      primary: z.string(),
      logo: z.string().optional(),
      fonts: z.array(z.string()).optional(),
    })
    .optional(),
  /** Feature switches. A node that declares none simply runs none. */
  modules: z.record(z.boolean()).optional(),

  signature: z
    .object({
      signer: address,
      alg: z.literal("eip191"),
      sig: z.string(),
    })
    .optional(),
})
  .superRefine((m, ctx) => {
    const signup = m.services.signup;
    if (!signup) return;
    const index = m.services.indexer?.publicRead?.replace(/\/+$/, "");
    if (!index || signup.url !== `${index}/signup`) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["services", "signup", "url"], message: "signup.url must be services.indexer.publicRead followed by /signup" });
    }
    if (!m.services.chat?.nostr || !m.services.backend || !m.contracts) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["services", "signup"], message: "signup requires services.chat.nostr, services.backend and contracts: relay-sync serves it" });
    }
  })
  .superRefine((m, ctx) => {
    const met = m.services.metering;
    if (!met) return;
    if (!m.services.indexer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["services", "metering"],
        message: "metering requires services.indexer — the gateway reads the index database",
      });
    }
    if (!m.services.chat?.nostr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["services", "metering"],
        message: "metering requires services.chat.nostr — the gateway and facilitator render inside the relay stack and the exclusion file lives in strfry-policy",
      });
    }
    if (!m.chain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["services", "metering"],
        message: "metering requires chain — the facilitator needs the chain RPC to verify and settle EIP-3009 authorizations",
      });
    }
    if (!m.services.backend) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["services", "metering"],
        message: "metering requires services.backend — the gateway needs the backend Postgres to read the index and write the access ledger",
      });
    }
    if (m.chain && met.network !== `eip155:${m.chain.chainId}`) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["services", "metering", "network"],
        message: `metering.network must be eip155:${m.chain.chainId} to match the declared chain`,
      });
    }
  });

export type NetizenManifest = z.infer<typeof NetizenManifestSchema>;

/** Parse + validate a manifest. Throws a ZodError on drift. */
export function parseManifest(input: unknown): NetizenManifest {
  return NetizenManifestSchema.parse(input);
}

/** Non-throwing variant. */
export function safeParseManifest(input: unknown) {
  return NetizenManifestSchema.safeParse(input);
}
