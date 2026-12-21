import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import { MemoryKeyStore, Vault } from "../src/vault.js";

const masterKey = () => randomBytes(32).toString("hex");

describe("Vault", () => {
  it("createAccount is idempotent per subject", async () => {
    const vault = new Vault({ store: new MemoryKeyStore(), masterKey: masterKey() });
    const first = await vault.createAccount("citizen:alice");
    const second = await vault.createAccount("citizen:alice");
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.address, second.address);
  });

  it("signMessage produces a signature that verifies against the vault's address", async () => {
    const vault = new Vault({ store: new MemoryKeyStore(), masterKey: masterKey() });
    const { address } = await vault.createAccount("citizen:bob");
    const message = "Netizen vote: proposal-7 = yes";
    const signature = await vault.signMessage("citizen:bob", message);
    const ok = await verifyMessage({ address, message, signature });
    assert.ok(ok, "signature must verify against the address the vault reports");
  });

  it("exportKey returns the raw private key, from which the same address derives", async () => {
    const vault = new Vault({ store: new MemoryKeyStore(), masterKey: masterKey() });
    const { address } = await vault.createAccount("citizen:carol");
    const pk = await vault.exportKey("citizen:carol");
    const derived = privateKeyToAccount(pk);
    assert.equal(derived.address, address);
  });

  it("encrypts the key at rest — the stored record never contains the plaintext key", async () => {
    const store = new MemoryKeyStore();
    const vault = new Vault({ store, masterKey: masterKey() });
    await vault.createAccount("citizen:dana");
    const pk = await vault.exportKey("citizen:dana");

    const withPrefix = pk;
    const bare = pk.slice(2);
    const serialized = JSON.stringify(await store.list());

    assert.ok(!serialized.includes(withPrefix), "serialized store must not contain the 0x-prefixed key");
    assert.ok(!serialized.includes(bare), "serialized store must not contain the bare hex key");

    // Belt and suspenders: no 64-hex-char run anywhere in the store at all,
    // whatever produced it — a wrapped key that happens to leak the plaintext
    // via a different encoding is still a leak.
    const hex64 = /[0-9a-fA-F]{64}/g;
    const matches = serialized.match(hex64) ?? [];
    assert.equal(matches.length, 0, `found 64-hex-char substrings in stored record: ${matches.join(", ")}`);
  });

  it("refuses to sign when the master key does not match the one the key was wrapped with", async () => {
    const store = new MemoryKeyStore();
    const vaultA = new Vault({ store, masterKey: masterKey() });
    await vaultA.createAccount("citizen:erin");

    // Same store, different master key: this is what a node with the wrong
    // master secret (or a stolen store, without the secret) looks like. The
    // wrapping layer must reject it rather than silently produce garbage.
    const vaultB = new Vault({ store, masterKey: masterKey() });
    await assert.rejects(() => vaultB.signMessage("citizen:erin", "hello"));
  });

  it("AAD binds a wrapped key to its subject — swapping wrappedKey between two subjects fails to unwrap", async () => {
    const store = new MemoryKeyStore();
    const vault = new Vault({ store, masterKey: masterKey() });
    await vault.createAccount("citizen:alice");
    await vault.createAccount("citizen:bob");

    const aliceRecord = await store.get("citizen:alice");
    const bobRecord = await store.get("citizen:bob");
    assert.ok(aliceRecord && bobRecord, "both records must exist");

    // A store-write attacker (malicious co-admin, tampered backup restore) does
    // not need the master key to do this — only write access to the store.
    // Without AAD, GCM happily decrypts bob's ciphertext under alice's subject
    // and the node signs alice's requests with bob's key.
    await store.put({ ...aliceRecord!, wrappedKey: bobRecord!.wrappedKey });

    await assert.rejects(
      () => vault.signMessage("citizen:alice", "hello"),
      "a wrappedKey swapped from a different subject must fail to unwrap",
    );
  });

  it("exportKey throws if the derived address does not match the stored record (tamper detection)", async () => {
    const store = new MemoryKeyStore();
    const vault = new Vault({ store, masterKey: masterKey() });
    await vault.createAccount("citizen:carol");
    const record = await store.get("citizen:carol");
    assert.ok(record, "record must exist");

    // Tamper with the `address` field only. The ciphertext and its AAD (the
    // subject) are untouched, so this still decrypts fine — isolating the
    // RE-DERIVATION check from the AAD check in the test above.
    await store.put({ ...record!, address: "0x000000000000000000000000000000000000ff" });

    await assert.rejects(() => vault.exportKey("citizen:carol"), /address/i);
  });
});
