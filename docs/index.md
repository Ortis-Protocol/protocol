# Ortis Protocol docs

The Ortis Protocol lets a town, a village or any other local community run its own public online space: who belongs to it, what members say in public, what is going on, and how the community decides. Anyone can build an app on it, without asking for permission.

New here? Read these two first:

1. [What is the Ortis Protocol?](what-is-ortis.md) The idea, the parts, and what happens when somebody posts.
2. [What is an OSP?](what-is-an-osp.md) How the rules are written down, and which ones exist.

Then pick what you want to do:

| I want to | Go to |
|---|---|
| Look up a word | [Glossary](glossary.md) |
| Know what is public, what is private, and how that is ensured | [Privacy](privacy/index.md) |
| Read a community's public data, in any language, without a library | [Read the record over HTTP](read-over-http.md) |
| Build an app that reads and posts | [Build an app](build-an-app.md) |
| Send something only one member or one group can read | [Sealed events and groups](privacy/sealed-events.md) |
| Use an AI agent to build, or build an AI agent | [For AI agents](ai-agents.md) |
| Build a small app that runs inside the Röbel app | [Mini-apps](https://github.com/Ortis-Protocol/miniapps) |
| Look up a function | [`nostr`](reference/nostr.md), [`record-client`](reference/record-client.md) |

## Try it now

This needs no key and no account. It returns the three newest posts of the first community, the German town of Röbel/Müritz:

```bash
curl "https://index.roebel.app/events?kinds=1&limit=3"
```

To see what an app can look like, open [Ortis Lite](https://ortis-lite.vercel.app). It shows the same public data in the browser, in German, and its [source code](https://github.com/Ortis-Protocol/Roebel-App/tree/main/apps/lite) is open.

## How finished is this?

It is early. One community runs on the protocol. The libraries are at version 0.x and will change. Eight of the twenty-one specs are only sketches. Where something does not work yet, these docs say so.
