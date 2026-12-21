import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recoverMessageAddress } from "viem";
import { KERNEL_DEFAULTS, kernelAddress } from "../src/kernel.js";
import { MemoryKeyStore, Vault, type KeyRecord } from "../src/vault.js";

const MASTER_KEY = "ab".repeat(32);

function makeVault(store = new MemoryKeyStore()) {
  return { vault: new Vault({ store, masterKey: MASTER_KEY }), store };
}

describe("vault smart account derivation", () => {
  it("createAccount derives and persists the Kernel counterfactual address", async () => {
    const { vault, store } = makeVault();
    const { address, smartAccountAddress, created } = await vault.createAccount("usr_1");
    assert.equal(created, true);
    assert.equal(smartAccountAddress, kernelAddress(address));
    assert.notEqual(smartAccountAddress, address);
    const record = await store.get("usr_1");
    assert.equal(record?.smartAccountAddress, smartAccountAddress);
  });

  it("createAccount is idempotent for the smart address too", async () => {
    const { vault } = makeVault();
    const first = await vault.createAccount("usr_1");
    const second = await vault.createAccount("usr_1");
    assert.equal(second.created, false);
    assert.equal(second.smartAccountAddress, first.smartAccountAddress);
  });

  it("upgrades a legacy record (no smartAccountAddress) lazily and persists", async () => {
    const { vault, store } = makeVault();
    const { address } = await vault.createAccount("usr_legacy");
    // Simulate a pre-Phase-B record: strip the field the old code never wrote.
    const record = (await store.get("usr_legacy")) as KeyRecord;
    const { smartAccountAddress: _stripped, ...legacy } = record;
    await store.put(legacy as KeyRecord);

    const derived = await vault.getSmartAccountAddress("usr_legacy");
    assert.equal(derived, kernelAddress(address));
    assert.equal((await store.get("usr_legacy"))?.smartAccountAddress, derived);
  });

  it("getSmartAccountAddress returns null for an unknown subject", async () => {
    const { vault } = makeVault();
    assert.equal(await vault.getSmartAccountAddress("usr_missing"), null);
  });

  it("a custom account config changes the derived address", async () => {
    const store = new MemoryKeyStore();
    const vault = new Vault({
      store,
      masterKey: MASTER_KEY,
      accountConfig: { ...KERNEL_DEFAULTS, salt: `0x${"00".repeat(31)}01` },
    });
    const { address, smartAccountAddress } = await vault.createAccount("usr_1");
    assert.notEqual(smartAccountAddress, kernelAddress(address));
  });
});

describe("vault digest signing", () => {
  it("signs a 32-byte digest EIP-191-raw, recoverable to the vault EOA", async () => {
    const { vault } = makeVault();
    const { address } = await vault.createAccount("usr_1");
    const digest = `0x${"7a".repeat(32)}` as const;
    const signature = await vault.signDigest("usr_1", digest);
    // EIP-191 over the RAW 32 bytes — exactly what Kernel's ECDSAValidator
    // accepts via toEthSignedMessageHash(userOpHash).
    const recovered = await recoverMessageAddress({ message: { raw: digest }, signature });
    assert.equal(recovered, address);
  });

  it("digest signing differs from signing the hex string as text", async () => {
    const { vault } = makeVault();
    await vault.createAccount("usr_1");
    const digest = `0x${"7a".repeat(32)}` as const;
    const rawSig = await vault.signDigest("usr_1", digest);
    const textSig = await vault.signMessage("usr_1", digest);
    assert.notEqual(rawSig, textSig);
  });

  it("rejects a digest that is not exactly 32 bytes", async () => {
    const { vault } = makeVault();
    await vault.createAccount("usr_1");
    await assert.rejects(vault.signDigest("usr_1", "0x7a7a"), /32-byte/);
    await assert.rejects(vault.signDigest("usr_1", `0x${"7a".repeat(33)}`), /32-byte/);
    await assert.rejects(vault.signDigest("usr_1", "nothex" as `0x${string}`), /32-byte/);
  });

  it("rejects signing for an unknown subject", async () => {
    const { vault } = makeVault();
    await assert.rejects(vault.signDigest("usr_missing", `0x${"7a".repeat(32)}`), /no key/);
  });
});
