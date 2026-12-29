# For AI agents working in this repository

Building something **on** the protocol? Read [docs/ai-agents.md](docs/ai-agents.md) instead. This file is about changing the code here.

- pnpm 9 and Node 22. `pnpm install`, `pnpm test`, `pnpm typecheck`. One package: `pnpm --filter @ortis-protocol/nostr test`.
- `docs/` is the documentation, plain Markdown. `pnpm --filter @ortis-protocol/docs dev` shows it as a website. The readmes of `nostr` and `record-client` are part of it.
- A change to a public function changes its readme in the same commit. Try every example you write.
- The specs are in [osps](https://github.com/Ortis-Protocol/osps). If code and spec disagree, say so; do not quietly change one of them.
- **Never change these stored or signed strings**, although they carry the protocol's old name: `Netizen Nostr-Identität v1`, `Netizen Nostr-Binding v1`, `Netizen Agent-Identität v1`, tags such as `netizen_account` and `netizen_agent`, the manifest key `nsp`, file names ending in `.netizen.json`. A changed string gives every member a different key or breaks existing data.
- Do not publish to npm and do not deploy a node. A maintainer does that with `pnpm release`. Never use `npm publish`: it ignores `publishConfig`.
- Do not send test posts to `wss://relay.roebel.app`. It belongs to a real town.
