import qrcode from "qrcode-generator";
import {
  type NostrEvent,
  RelayClient,
  buildDelegatedEvent,
  getPublicKeyHex,
  grantEnd,
  parseAppKeyGrant,
} from "@ortis-protocol/nostr";
import { type RelayPort, connectLink, randomHex, requestGrant } from "./client";

const APP_NAME = "App key demo";
const GRANT_KINDS = [1];
const GRANT_SECONDS = 30 * 24 * 3600;
const STORE = "app-key-demo:v1";

interface Stored {
  secretKey: string;
  handshakeRelay: string;
  nodeRelay: string;
  member?: string;
  grant?: NostrEvent;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const hexToBytes = (hex: string) => Uint8Array.from(hex.match(/.{2}/g) ?? [], (b) => parseInt(b, 16));

function load(): Stored {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE) ?? "") as Stored;
    if (/^[0-9a-f]{64}$/.test(stored.secretKey)) return stored;
  } catch {
    /* first visit */
  }
  // The app's own key. It is made here and never leaves this browser.
  return { secretKey: randomHex(32), handshakeRelay: "wss://nos.lol", nodeRelay: "wss://relay.roebel.app" };
}

let state = load();
const save = () => localStorage.setItem(STORE, JSON.stringify(state));
save();

function port(url: string): RelayPort & { close: () => void } {
  const client = new RelayClient(url, { timeoutMs: 8000 });
  return { publish: (e) => client.publish(e), query: (f) => client.query(f as never), close: () => client.close() };
}

const day = (unix: number) => new Date(unix * 1000).toLocaleDateString();

function render(): void {
  $<HTMLInputElement>("handshake").value = state.handshakeRelay;
  $<HTMLInputElement>("node").value = state.nodeRelay;
  const parsed = state.grant ? parseAppKeyGrant(state.grant) : null;
  const granted = $("granted");
  if (parsed?.valid) {
    granted.hidden = false;
    $("grant-info").textContent = `Allowed: kinds ${parsed.grant.kinds.join(", ")}, until ${day(grantEnd(parsed.grant))}.`;
  } else {
    granted.hidden = true;
  }
}

let running: { cancelled: boolean } | null = null;

async function ask(): Promise<void> {
  const relayUrl = $<HTMLInputElement>("handshake").value.trim();
  const status = $("status");
  if (!/^wss:\/\/\S+$/i.test(relayUrl)) {
    status.textContent = "The relay must start with wss://";
    return;
  }
  state.handshakeRelay = relayUrl;
  save();

  const secretKey = hexToBytes(state.secretKey);
  const secret = randomHex(16);
  const url = location.protocol === "https:" ? location.origin : undefined;
  const link = connectLink({ appKey: getPublicKeyHex(secretKey), relay: relayUrl, secret, name: APP_NAME, url });

  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  $("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  $<HTMLAnchorElement>("open").href = link;
  $("copy").onclick = () => void navigator.clipboard?.writeText(link).then(() => (status.textContent = "Link copied."));
  $("link").hidden = false;
  $("ask").hidden = true;
  $("cancel").hidden = false;
  status.textContent = "Waiting for your wallet app. Scan the code or open the link.";

  const signal = { cancelled: false };
  running = signal;
  const relay = port(relayUrl);
  const result = await requestGrant({
    appSecretKey: secretKey,
    secret,
    relay,
    wish: { kinds: GRANT_KINDS, seconds: GRANT_SECONDS, name: APP_NAME, url },
    signal,
    onMember: () => (status.textContent = "Your wallet app answered. Decide there."),
  }).catch((error) => ({ status: "relay-error" as const, message: String(error?.message ?? error) }));
  relay.close();
  if (running === signal) running = null;

  $("link").hidden = true;
  $("ask").hidden = false;
  $("cancel").hidden = true;
  switch (result.status) {
    case "granted":
      state.member = result.member;
      state.grant = result.event;
      save();
      status.textContent = "Allowed. The node may need a few minutes before it accepts posts.";
      break;
    case "declined":
      status.textContent = "Declined. No key was given.";
      break;
    case "refused":
      status.textContent = `The wallet app refused the request (${result.reason}).`;
      break;
    case "bad-answer":
      status.textContent = `The answer was not a valid grant (${result.reason}).`;
      break;
    case "timeout":
      status.textContent = result.member ? "No decision in time." : "No wallet app answered in time.";
      break;
    case "relay-error":
      status.textContent = `The relay did not take the request (${result.message}). Try another relay.`;
      break;
    case "cancelled":
      status.textContent = "";
  }
  render();
}

async function post(): Promise<void> {
  const status = $("post-status");
  const text = $<HTMLTextAreaElement>("text").value.trim();
  const relayUrl = $<HTMLInputElement>("node").value.trim();
  if (!state.member || !state.grant) return;
  if (!text) {
    status.textContent = "Write something first.";
    return;
  }
  if (!/^wss:\/\/\S+$/i.test(relayUrl)) {
    status.textContent = "The relay must start with wss://";
    return;
  }
  state.nodeRelay = relayUrl;
  save();
  $<HTMLButtonElement>("post").disabled = true;
  status.textContent = "Posting …";
  const relay = port(relayUrl);
  try {
    const event = buildDelegatedEvent(hexToBytes(state.secretKey), state.member, 1, text);
    const result = await relay.publish(event);
    status.textContent = result.ok ? `Posted. Event ${event.id.slice(0, 12)}…` : `The node refused the post: ${result.message || "no reason given"}`;
    if (result.ok) $<HTMLTextAreaElement>("text").value = "";
  } catch (error) {
    status.textContent = `Could not reach the node (${String((error as Error)?.message ?? error)}).`;
  } finally {
    relay.close();
    $<HTMLButtonElement>("post").disabled = false;
  }
}

$("ask").onclick = () => void ask();
$("cancel").onclick = () => {
  if (running) running.cancelled = true;
  $("status").textContent = "Cancelling …";
};
$("post").onclick = () => void post();
$("forget").onclick = () => {
  // Only this browser forgets. The member ends or removes the key in their wallet app.
  localStorage.removeItem(STORE);
  state = load();
  save();
  $("post-status").textContent = "";
  $("status").textContent = "Key forgotten here. Remove the app in your wallet app too.";
  render();
};
render();
