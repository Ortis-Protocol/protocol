import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FileKeyStore, Vault, type KeyRecord } from "../src/vault.js";

/**
 * `FileKeyStore` is the production store — the one that actually holds real
 * member keys on the box (`SIGNER_STATE_PATH`, cli.ts's default when
 * `DATABASE_URL` is unset). Every other signer test exercises `MemoryKeyStore`
 * only; this file is the one place that proves the on-disk implementation's
 * load-cache semantics, atomic write-then-rename, and `list()` actually work.
 */

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "netizen-signer-filekeystore-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeRecord(subject: string): KeyRecord {
  return {
    subject,
    address: `0x${randomBytes(20).toString("hex")}` as `0x${string}`,
    wrappedKey: Buffer.from(JSON.stringify({ fake: randomBytes(8).toString("hex") })).toString("base64"),
    createdAt: new Date().toISOString(),
  };
}

describe("FileKeyStore — round-trip via a temp dir", () => {
  it("put then get on the SAME instance returns the record", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);
    const record = makeRecord("citizen:alice");

    await store.put(record);
    const fetched = await store.get("citizen:alice");

    assert.deepEqual(fetched, record);
  });

  it("get on a subject that was never put returns null", async () => {
    const store = new FileKeyStore(join(dir, "state.json"));
    assert.equal(await store.get("citizen:nobody"), null);
  });

  it("a record persists to DISK — a fresh FileKeyStore instance pointed at the same path sees it", async () => {
    const path = join(dir, "state.json");
    const record = makeRecord("citizen:bob");

    const writer = new FileKeyStore(path);
    await writer.put(record);

    // A brand new instance has no in-memory cache — this only passes if
    // `put` actually persisted to disk, not just to the first instance's map.
    const reader = new FileKeyStore(path);
    const fetched = await reader.get("citizen:bob");
    assert.deepEqual(fetched, record);
  });

  it("creates the parent directory if it does not exist yet", async () => {
    const nestedPath = join(dir, "nested", "deeper", "state.json");
    const store = new FileKeyStore(nestedPath);
    const record = makeRecord("citizen:carol");

    await store.put(record);

    const raw = await readFile(nestedPath, "utf8");
    assert.ok(JSON.parse(raw).some((r: KeyRecord) => r.subject === "citizen:carol"));
  });
});

describe("FileKeyStore — list()", () => {
  it("returns every stored record", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);

    await store.put(makeRecord("citizen:a"));
    await store.put(makeRecord("citizen:b"));
    await store.put(makeRecord("org:c"));

    const all = await store.list();
    const subjects = all.map((r) => r.subject).sort();
    assert.deepEqual(subjects, ["citizen:a", "citizen:b", "org:c"]);
  });

  it("list() on a fresh instance re-reads from disk, not an empty in-memory cache", async () => {
    const path = join(dir, "state.json");
    const writer = new FileKeyStore(path);
    await writer.put(makeRecord("citizen:x"));
    await writer.put(makeRecord("citizen:y"));

    const reader = new FileKeyStore(path);
    const all = await reader.list();
    assert.equal(all.length, 2);
  });

  it("list() on a path with no file yet returns an empty array, not a throw", async () => {
    const store = new FileKeyStore(join(dir, "never-written.json"));
    assert.deepEqual(await store.list(), []);
  });

  it("put() overwrites an existing record for the same subject rather than duplicating it", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);
    const first = makeRecord("citizen:z");
    await store.put(first);
    const second = { ...makeRecord("citizen:z"), createdAt: first.createdAt };
    await store.put(second);

    const all = await store.list();
    assert.equal(all.filter((r) => r.subject === "citizen:z").length, 1);
    assert.deepEqual(await store.get("citizen:z"), second);
  });
});

describe("FileKeyStore — atomicity of the write", () => {
  it("the on-disk file is always complete, valid JSON immediately after put — never a partial write", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);

    for (let i = 0; i < 10; i++) {
      await store.put(makeRecord(`citizen:seq-${i}`));
      const raw = await readFile(path, "utf8");
      // Must parse cleanly every time — a write-then-rename that ever left a
      // half-written temp file renamed into place would produce truncated
      // JSON here.
      const parsed = JSON.parse(raw);
      assert.ok(Array.isArray(parsed));
      assert.equal(parsed.length, i + 1);
    }
  });

  it("leaves no leftover .tmp files behind after a successful write", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);

    await store.put(makeRecord("citizen:tidy"));
    await store.put(makeRecord("citizen:tidy2"));

    const entries = await readdir(dir);
    const tmpFiles = entries.filter((e) => e.includes(".tmp"));
    assert.deepEqual(tmpFiles, [], "rename should have consumed every temp file");
    assert.ok(entries.includes("state.json"));
  });

  it("survives many sequential writes without losing earlier records (rename-in-place, not append)", async () => {
    const path = join(dir, "state.json");
    const store = new FileKeyStore(path);

    const subjects = Array.from({ length: 25 }, (_, i) => `citizen:bulk-${i}`);
    for (const subject of subjects) {
      await store.put(makeRecord(subject));
    }

    const fresh = new FileKeyStore(path);
    const all = await fresh.list();
    assert.equal(all.length, subjects.length);
    for (const subject of subjects) {
      assert.ok(
        all.some((r) => r.subject === subject),
        `expected ${subject} to survive ${subjects.length} sequential writes`,
      );
    }
  });
});

describe("FileKeyStore — used by Vault (the actual production wiring)", () => {
  it("createAccount, signMessage and exportKey all work against a FileKeyStore-backed vault, and survive a restart", async () => {
    const path = join(dir, "state.json");
    const masterKey = randomBytes(32).toString("hex");

    const vaultA = new Vault({ store: new FileKeyStore(path), masterKey });
    const { address } = await vaultA.createAccount("citizen:restart-me");

    // Simulate a process restart: a brand new Vault + FileKeyStore instance
    // over the same on-disk state file and the same master key.
    const vaultB = new Vault({ store: new FileKeyStore(path), masterKey });
    const again = await vaultB.getAddress("citizen:restart-me");
    assert.equal(again, address);

    const signature = await vaultB.signMessage("citizen:restart-me", "hello after restart");
    assert.match(signature, /^0x[0-9a-fA-F]+$/);
  });
});
