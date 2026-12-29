# @ortis-protocol/record-client

Read a community's public record: posts, events, news, menus, listings and proposals. For the [Ortis Protocol](https://github.com/Ortis-Protocol/protocol/blob/main/docs/what-is-ortis.md).

It reads only. To write or to check signatures, use [`@ortis-protocol/nostr`](https://github.com/Ortis-Protocol/protocol/blob/main/packages/nostr/README.md).

```bash
npm install @ortis-protocol/record-client
```

ES modules only. Runs wherever there is `fetch`: browsers, React Native, Node. No dependencies, no key, no account. The filter `member` needs version 0.2.0 or newer.

## Start

```ts
import { RecordClient, listEvents, listPosts } from "@ortis-protocol/record-client";

const record = new RecordClient("https://index.roebel.app");

for (const post of await listPosts(record, { limit: 10 })) {
  console.log(post.author_name, post.content);
}

for (const event of await listEvents(record, { limit: 50 })) {
  console.log(event.date, event.time, event.title);
}
```

## Ready-made lists

Each function takes the `RecordClient` first. They return plain objects, so you do not have to know kinds and tags.

| Function | Returns |
|---|---|
| `listPosts(record, { limit?, until? })` | Posts with the author's name and picture, likes and number of replies |
| `getThread(record, eventId)` | The replies to a post |
| `listEvents(record, { limit?, until? })`, `getEventById(record, id)` | Calendar entries, without cinema and cancelled ones |
| `listMovies(record, { limit? })` | Cinema showings |
| `listNews(record, { limit? })`, `getNewsBySlug(record, slug)` | News, text in Markdown |
| `listArticles(record, { limit? })` | Articles by organisations |
| `listOrgs(record)`, `getOrgBySlug(record, slug)` | Organisations |
| `listListings(record, { limit? })` | Marketplace listings that are active |
| `listDeals(record, { limit? })` | Offers from businesses that are active |
| `getMenu(record, restaurantId)`, `getMenuBySlug(record, slug)` | A restaurant's menu |
| `listNotices(record)` | Alerts and announcements from the town |
| `listProposals(record, { limit? })` | Proposals |
| `listTasks`, `getContract`, `getContractLines`, `getActions` | What happens after a decision. See [OSP-13](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0013-vorhaben-record.md) |

Good to know:

- **`limit` counts what is read, not what you get.** `listPosts` reads that many entries and then leaves out replies, so fewer can come back. The most is 200.
- **Order is by publishing time, newest first.** `listEvents` does not sort by the date of the event and includes past ones. Sort and filter by `date` yourself.
- **Dates and times of events are in German local time** (Europe/Berlin).

## Ask for anything

```ts
import { RecordClient } from "@ortis-protocol/record-client";

const record = new RecordClient("https://index.roebel.app");

const found = await record.events({ kinds: [1], q: "Hafen", limit: 20 });
const lastDay = await record.events({ since: Math.floor(Date.now() / 1000) - 86_400 });
const node = await record.manifest();
```

| Filter | Finds |
|---|---|
| `kinds` | These kinds. `1` is a post, `7` a reaction. [All kinds](https://github.com/Ortis-Protocol/protocol/blob/main/docs/read-over-http.md#kinds-in-use) |
| `member` | Everything these people wrote, also through apps |
| `authors` | Only what these keys signed themselves |
| `ids`, `d` | Certain events |
| `e`, `p`, `a` | Events that refer to this event, person or address |
| `since`, `until` | A time range, in Unix **seconds** |
| `q` | Words that must all occur in the text |
| `node` | Events from this node only |
| `limit` | Default 100, at most 200 |

Keys are 64 hex characters, not `npub`.

`record.manifest()` returns the node's description, and `record.mediaUrl(sha256)` the address of a file.

## Read more than 200

```ts
import { RecordClient, type RecordEvent } from "@ortis-protocol/record-client";

export async function readAll(record: RecordClient, kinds: number[]): Promise<RecordEvent[]> {
  const all = new Map<string, RecordEvent>();
  let until: number | undefined;
  for (;;) {
    const page = await record.events({ kinds, until, limit: 200 });
    const before = all.size;
    for (const event of page) all.set(event.id, event);
    if (page.length < 200 || all.size === before) return [...all.values()];
    until = page[page.length - 1].created_at;
  }
}
```

## When something goes wrong

Every failed request throws `RecordUnavailableError`: the node is down, too slow, or gave an answer that cannot be read. An empty list means that nothing matched. Requests end after 10 seconds; change that with the third argument: `new RecordClient(url, fetch, 5000)`.

The client does not check signatures. It trusts the index. If that is not enough for you, run `verifyEvent` from `@ortis-protocol/nostr` on what `events()` returns.

## More

The rules behind it are in [OSP-4](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md). Not writing JavaScript? [Read over HTTP](https://github.com/Ortis-Protocol/protocol/blob/main/docs/read-over-http.md). Using an AI assistant? Give it the [page for AI agents](https://github.com/Ortis-Protocol/protocol/blob/main/docs/ai-agents.md).

Version 0.x: functions can still change. Licence: MIT.
