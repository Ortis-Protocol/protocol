/**
 * The vault: one Ethereum private key per subject, generated once, wrapped
 * with envelope encryption, and never handed out except through `exportKey`
 * (which the API layer gates — see the accounts spec). Everything else a
 * caller can do — get an address, get a signature — never needs the
 * plaintext key to leave this module.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { KERNEL_DEFAULTS, kernelAddress, type KernelAccountConfig } from "./kernel.js";

export interface KeyRecord {
  subject: string;
  address: `0x${string}`;
  /** The Kernel v3.1 counterfactual account (the onchain actor). Derived
   * deterministically from `address` + the vault's account config, so
   * records written before Phase B upgrade lazily on first read. */
  smartAccountAddress?: `0x${string}`;
  wrappedKey: string;
  createdAt: string;
}

export interface KeyStore {
  get(subject: string): Promise<KeyRecord | null>;
  put(record: KeyRecord): Promise<void>;
  list(): Promise<KeyRecord[]>;
}

/** In-memory store. Fine for tests and single-process dev; Task 3+ adds a
 * durable (Postgres) one behind the same interface. */
export class MemoryKeyStore implements KeyStore {
  private readonly records = new Map<string, KeyRecord>();

  async get(subject: string): Promise<KeyRecord | null> {
    return this.records.get(subject) ?? null;
  }

  async put(record: KeyRecord): Promise<void> {
    this.records.set(record.subject, record);
  }

  async list(): Promise<KeyRecord[]> {
    return [...this.records.values()];
  }
}

/**
 * JSON-file-backed store, same `KeyRecord` shape as `MemoryKeyStore` — one
 * subject per record, `wrappedKey` already opaque, so the file on disk is no
 * more sensitive than the memory store's contents would be if dumped.
 *
 * Good for a single-process node (the CLI's default when `DATABASE_URL` is
 * unset); a Postgres-backed store behind the same `KeyStore` interface is a
 * later task for anything that needs more than one writer.
 */
export class FileKeyStore implements KeyStore {
  private readonly path: string;
  private records: Map<string, KeyRecord> | undefined;

  constructor(path: string) {
    this.path = path;
  }

  private load(): Map<string, KeyRecord> {
    if (this.records) return this.records;
    if (!existsSync(this.path)) {
      this.records = new Map();
      return this.records;
    }
    const raw = readFileSync(this.path, "utf8").trim();
    const parsed = raw ? (JSON.parse(raw) as KeyRecord[]) : [];
    this.records = new Map(parsed.map((record) => [record.subject, record]));
    return this.records;
  }

  /** Write-then-rename: a reader (or a crash mid-write) never observes a
   * half-written file — it sees either the old version or the new one. */
  private persist(): void {
    const records = this.records ?? new Map();
    const dir = dirname(this.path);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });

    const tmpPath = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify([...records.values()], null, 2), "utf8");
    renameSync(tmpPath, this.path);
  }

  async get(subject: string): Promise<KeyRecord | null> {
    return this.load().get(subject) ?? null;
  }

  async put(record: KeyRecord): Promise<void> {
    this.load().set(record.subject, record);
    this.persist();
  }

  async list(): Promise<KeyRecord[]> {
    return [...this.load().values()];
  }
}

/**
 * `wrappedKey` on-disk shape: two AES-256-GCM layers.
 *
 * 1. A fresh random 32-byte "data key" encrypts the private key.
 * 2. The vault's master key (one secret per node, held outside the store —
 *    env var / secret manager, never in the same place as the store) wraps
 *    the data key.
 *
 * Envelope encryption rather than encrypting straight with the master key so
 * that: the master key never directly touches subject-controlled plaintext
 * (only ever another key), and rotating the master key later only means
 * re-wrapping small 32-byte data keys, not re-encrypting every private key.
 *
 * Both layers also bind the record to its `subject` as GCM additional
 * authenticated data (AAD). Without this, a store-write attacker (a
 * malicious co-admin, or a tampered backup restore) can swap `wrappedKey`
 * blobs between two subjects with no master key at all — GCM decrypts either
 * ciphertext under either key just fine, so the node would silently sign
 * subject A's requests with subject B's key. Binding AAD to the subject makes
 * that swap fail the auth-tag check instead of succeeding quietly. `v` is the
 * envelope format version — bumped here (from the prior unversioned shape)
 * because AAD changes what bytes actually get authenticated; there is no
 * migration path because no real keys exist yet under the old shape.
 */
const ENVELOPE_VERSION = 2;

interface Envelope {
  /** Envelope format version. See the module comment above `ENVELOPE_VERSION`. */
  v: number;
  /** base64: [dataKeyIv, privateKeyIv] */
  ivs: [string, string];
  /** base64 GCM auth tags: [wrappedDataKeyTag, ciphertextTag] */
  tags: [string, string];
  /** base64: master-key-wrapped data key */
  wrappedDataKey: string;
  /** base64: data-key-encrypted private key */
  ciphertext: string;
}

const IV_LENGTH = 12; // GCM standard nonce size

function assertMasterKey(masterKey: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    throw new Error("Vault masterKey must be a 64-hex-char string (32 bytes)");
  }
  return Buffer.from(masterKey, "hex");
}

/** AAD is the same bytes on both layers: the subject this record belongs to.
 * Anyone who can write to the store but does not know the master key can
 * still see this (it is also the store's own lookup key), so it adds no new
 * confidentiality requirement — it only makes the ciphertext refuse to
 * decrypt under the wrong subject. */
function subjectAad(subject: string): Buffer {
  return Buffer.from(subject, "utf8");
}

function wrap(privateKey: Hex, masterKeyBuf: Buffer, subject: string): string {
  const dataKey = randomBytes(32);
  const privateKeyIv = randomBytes(IV_LENGTH);
  const dataKeyIv = randomBytes(IV_LENGTH);
  const aad = subjectAad(subject);

  const keyCipher = createCipheriv("aes-256-gcm", dataKey, privateKeyIv);
  keyCipher.setAAD(aad);
  const ciphertext = Buffer.concat([keyCipher.update(privateKey.slice(2), "utf8"), keyCipher.final()]);
  const ciphertextTag = keyCipher.getAuthTag();

  const wrapCipher = createCipheriv("aes-256-gcm", masterKeyBuf, dataKeyIv);
  wrapCipher.setAAD(aad);
  const wrappedDataKey = Buffer.concat([wrapCipher.update(dataKey), wrapCipher.final()]);
  const wrapTag = wrapCipher.getAuthTag();

  dataKey.fill(0);

  const envelope: Envelope = {
    v: ENVELOPE_VERSION,
    ivs: [dataKeyIv.toString("base64"), privateKeyIv.toString("base64")],
    tags: [wrapTag.toString("base64"), ciphertextTag.toString("base64")],
    wrappedDataKey: wrappedDataKey.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
}

/** Reverses `wrap`. Throws (GCM auth-tag mismatch) if `masterKeyBuf` is not
 * the key the record was wrapped with, OR if `subject` does not match the
 * subject it was wrapped for (the AAD binding) — either failure is the whole
 * point: a store copied without its master key, or a record swapped between
 * subjects, must stay opaque. */
function unwrap(wrappedKey: string, masterKeyBuf: Buffer, subject: string): Hex {
  const envelope = JSON.parse(Buffer.from(wrappedKey, "base64").toString("utf8")) as Envelope;
  if (envelope.v !== ENVELOPE_VERSION) {
    throw new Error(`unsupported key envelope version: ${envelope.v ?? "none"} (expected ${ENVELOPE_VERSION})`);
  }
  const [dataKeyIv, privateKeyIv] = envelope.ivs.map((iv) => Buffer.from(iv, "base64"));
  const [wrapTag, ciphertextTag] = envelope.tags.map((tag) => Buffer.from(tag, "base64"));
  const aad = subjectAad(subject);

  const unwrapCipher = createDecipheriv("aes-256-gcm", masterKeyBuf, dataKeyIv);
  unwrapCipher.setAAD(aad);
  unwrapCipher.setAuthTag(wrapTag);
  const dataKey = Buffer.concat([
    unwrapCipher.update(Buffer.from(envelope.wrappedDataKey, "base64")),
    unwrapCipher.final(),
  ]);

  try {
    const keyCipher = createDecipheriv("aes-256-gcm", dataKey, privateKeyIv);
    keyCipher.setAAD(aad);
    keyCipher.setAuthTag(ciphertextTag);
    const plaintext = Buffer.concat([
      keyCipher.update(Buffer.from(envelope.ciphertext, "base64")),
      keyCipher.final(),
    ]);
    const privateKey = `0x${plaintext.toString("utf8")}` as Hex;
    plaintext.fill(0);
    return privateKey;
  } finally {
    dataKey.fill(0);
  }
}

export class Vault {
  private readonly store: KeyStore;
  private readonly masterKey: Buffer;
  /** The Kernel derivation config every account on this node uses. Public and
   * readonly: the API layer reports it to clients (they need factory/
   * entryPoint to build initCode and userOps) and hashes userOps against its
   * entryPoint — one source of truth, held where the derivation happens. */
  readonly accountConfig: KernelAccountConfig;

  constructor(opts: { store: KeyStore; masterKey: string; accountConfig?: KernelAccountConfig }) {
    this.store = opts.store;
    this.masterKey = assertMasterKey(opts.masterKey);
    this.accountConfig = opts.accountConfig ?? KERNEL_DEFAULTS;
  }

  /** Idempotent: a subject that already has a key gets its existing address
   * back rather than a second, orphaned one. Signup retries, double-clicks,
   * and replayed webhooks must all land on the same account. */
  async createAccount(
    subject: string,
  ): Promise<{ address: `0x${string}`; smartAccountAddress: `0x${string}`; created: boolean }> {
    const existing = await this.store.get(subject);
    if (existing) {
      return {
        address: existing.address,
        smartAccountAddress: existing.smartAccountAddress ?? (await this.upgradeRecord(existing)),
        created: false,
      };
    }

    const privateKey = generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    const wrappedKey = wrap(privateKey, this.masterKey, subject);
    const smartAccountAddress = kernelAddress(account.address, this.accountConfig);

    await this.store.put({
      subject,
      address: account.address,
      smartAccountAddress,
      wrappedKey,
      createdAt: new Date().toISOString(),
    });

    return { address: account.address, smartAccountAddress, created: true };
  }

  async getAddress(subject: string): Promise<`0x${string}` | null> {
    const record = await this.store.get(subject);
    return record?.address ?? null;
  }

  /** The subject's Kernel counterfactual address. Pre-Phase-B records never
   * stored it; the derivation is deterministic from the EOA + config, so we
   * fill it in on first read and persist — an in-place, loss-free upgrade. */
  async getSmartAccountAddress(subject: string): Promise<`0x${string}` | null> {
    const record = await this.store.get(subject);
    if (!record) return null;
    return record.smartAccountAddress ?? this.upgradeRecord(record);
  }

  private async upgradeRecord(record: KeyRecord): Promise<`0x${string}`> {
    const smartAccountAddress = kernelAddress(record.address, this.accountConfig);
    await this.store.put({ ...record, smartAccountAddress });
    return smartAccountAddress;
  }

  /** Signs on the subject's behalf without ever returning the key itself —
   * the "silent signing" the vault exists for. */
  async signMessage(subject: string, message: string): Promise<`0x${string}`> {
    const privateKey = await this.exportKey(subject);
    const account = privateKeyToAccount(privateKey);
    return account.signMessage({ message });
  }

  /** EIP-191 over RAW 32 bytes — the shape Kernel's ECDSAValidator accepts
   * for a userOpHash (`toEthSignedMessageHash(hash)`). Deliberately NOT a
   * general raw-signing primitive: the API layer only ever feeds it a hash
   * it computed itself from a full userOperation (see /v1/sign/userop) —
   * accepting client-supplied digests would turn the vault into a blind
   * signing oracle. */
  async signDigest(subject: string, digest: `0x${string}`): Promise<`0x${string}`> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) {
      throw new Error("signDigest requires a 32-byte 0x-hex digest");
    }
    const privateKey = await this.exportKey(subject);
    const account = privateKeyToAccount(privateKey);
    return account.signMessage({ message: { raw: digest } });
  }

  /** Raw private key out of the vault. The API layer, not this class, is
   * responsible for deciding who is ever allowed to call this. */
  async exportKey(subject: string): Promise<`0x${string}`> {
    const record = await this.store.get(subject);
    if (!record) {
      throw new Error(`no key for subject: ${subject}`);
    }
    const privateKey = unwrap(record.wrappedKey, this.masterKey, subject);
    // Belt and suspenders beyond the AAD check above: re-derive the address
    // from the plaintext key and confirm it matches what the record CLAIMS
    // its address is. AAD binds the ciphertext to the subject; this binds
    // the decrypted key to the address the vault reports — catching a record
    // whose `address` field was tampered independently of `wrappedKey` (e.g.
    // a corrupted/edited store row that still decrypts under the right
    // subject and master key).
    const derived = privateKeyToAccount(privateKey);
    if (derived.address !== record.address) {
      throw new Error(
        `vault integrity check failed: derived address ${derived.address} does not match stored address ${record.address} for subject ${subject}`,
      );
    }
    return privateKey;
  }
}
