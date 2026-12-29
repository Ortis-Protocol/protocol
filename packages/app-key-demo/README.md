# App key demo

A small web page that plays the part of an app built on the Ortis Protocol. It asks a member for a
delegated app key ([OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md))
and then posts with it. Use it to test a wallet app, such as the Ortis app, against the spec.

## Run it

```bash
pnpm install
pnpm --filter @ortis-protocol/app-key-demo dev
```

Open `http://localhost:8046` on a laptop, or `http://<laptop address>:8046` on a phone in the same network.

1. **Ask for a key.** The page makes a key of its own and shows a `nostrconnect://` link as a QR code and as a
   button. Scan the code with the wallet app, or tap the button on the phone that has the wallet app.
2. **Decide in the wallet app.** The page asks for the right to write posts (kind 1) for 30 days.
3. **Post with the key.** The post goes to the node's relay, signed by the app key, with an `onbehalf` tag naming
   the member. The node accepts it once it has seen the grant, which can take a few minutes.

## Things to know

- **The handshake relay is not the node's relay.** A node's relay takes events from members only, and the app key
  is not a member, so the handshake runs over a public relay (default `wss://relay.primal.net`). The messages are sealed;
  the relay sees that the two keys talk, not what they say.
- **The page keeps the app key in `localStorage`.** "Forget this key" clears it in this browser only. The member
  ends or removes the key in their wallet app.
- **Posts are real.** They are public on the node you post to.
- The website shown to the member is the page's own address, and only when it is served over https.

The handshake itself is in `@ortis-protocol/nostr`: `connectLink` builds the link, `requestGrant` waits for the
wallet, asks for the grant and checks the answer. See [Build an app on Ortis](../../docs/build-an-app.md).
