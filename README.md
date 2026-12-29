# Ortis Protocol

The Ortis Protocol is an open protocol for sovereign local communities: verified membership, private voting, a shared treasury and a public record that every member signs themselves. Anyone can build a client on it.

This repository holds the protocol's libraries and node software. The specs are in [osps](https://github.com/Ortis-Protocol/osps). The reference client and the contracts are in [Roebel-App](https://github.com/Ortis-Protocol/Roebel-App).

## Packages

Client libraries:

| Package | What it does |
|---|---|
| `@ortis-protocol/protocol` | The specs as zod schemas and TypeScript types: node manifest, decision record, organisations, follow graph, presets |
| `@ortis-protocol/nostr` | Member identity (wallet to Nostr key), event building and signing, relay client |
| `@ortis-protocol/record-client` | Read a community's public record |
| `@ortis-protocol/org-registry` | Read organisations from the OrgRegistry contract |
| `@ortis-protocol/credential-registry` | Encodings for roles, memberships and badges, matching the CredentialRegistry contract byte for byte |
| `@ortis-protocol/accounts` | Member accounts without a third-party wallet provider |
| `@ortis-protocol/connect-react` | Sign-in component for React |
| `@ortis-protocol/workspace` | Workspace primitives: file access, provisioning and document editing against a node |

Node software:

| Package | What it does |
|---|---|
| `@ortis-protocol/cli` | The installer: renders one manifest into a deployable node and applies it |
| `@ortis-protocol/relay-sync` | Keeps the relay's write allow-list in step with onchain membership |
| `@ortis-protocol/publisher` | Publishes a node's public datasets as signed events |
| `@ortis-protocol/indexer` | Queryable index over the public record |
| `@ortis-protocol/gateway`, `@ortis-protocol/facilitator` | Paid machine-scale access to the index |
| `@ortis-protocol/signer` | Node-side signing service for member accounts |
| `@ortis-protocol/router` | Routes AI requests between engines by sensitivity and cost |
| `@ortis-protocol/agent-watcher` | Runs a node's mention-answering agent |

## Documentation

As a website: [ortis-docs.vercel.app](https://ortis-docs.vercel.app). AI agents can read [everything in one file](https://ortis-docs.vercel.app/llms-full.txt).

| Page | For |
|---|---|
| [What is the Ortis Protocol?](docs/what-is-ortis.md) | Everyone. No technical knowledge needed |
| [What is an OSP?](docs/what-is-an-osp.md) | How the rules are written down |
| [Build an app](docs/build-an-app.md) | Read a community's record, ask a member for a key, post in their name |
| [Read over HTTP](docs/read-over-http.md) | Any language, without a library |
| [For AI agents](docs/ai-agents.md) | AI agents, and people who use or build one |
| [Glossary](docs/glossary.md) | Looking up a word |

Working on this repository with an AI agent? It should read [AGENTS.md](AGENTS.md).

## Develop

```bash
pnpm install
pnpm test
```

Node 22 or newer, pnpm 9.

## Status

The client libraries are on npm in early versions (0.x). The APIs will change.

The packages were developed inside the first deployment (the town of Röbel/Müritz, Germany) and in a second repository, and were merged here in December 2026. Some names still show that history: the installer command is `netizen`, manifests are `*.netizen.json`, and a few stored identifiers keep the word "Netizen" because changing them would break existing data.

## Licence

MIT, see [LICENSE](LICENSE).

## Publishing

Nine libraries are published to npm under `@ortis-protocol`: `protocol`, `nostr`, `record-client`,
`org-registry`, `credential-registry`, `accounts`, `router`, `workspace`, `connect-react`. Inside this
repo they resolve to `src`; on publish, `publishConfig` points them at the `dist` build (ESM plus type
declarations, built by `prepack`).

```sh
npm login                 # a member of the ortis-protocol npm org
pnpm release              # publishes every public package whose version is not on npm yet
```

The node services (`indexer`, `publisher`, `gateway`, `facilitator`, `relay-sync`, `signer`,
`agent-watcher`) and `cli` stay `private`: they are deployed from this repo as bundles, and `cli`
reaches into sibling packages by path.
