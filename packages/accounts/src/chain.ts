/**
 * Minimal verified-enough chain reader for the SDK pipeline: nonce, code,
 * and fee suggestions over plain JSON-RPC `fetch`. Deliberately not a full
 * client — the SDK needs exactly these reads, and every one of them is a
 * `eth_` read a verifying light client can serve.
 *
 * **Myotis integration (Phase B spec §9).** When `verifiedRpcUrl` is set,
 * these reads route through a Myotis verifying RPC — proof-served state
 * against a beacon-anchored stateRoot, so no trusted RPC provider sits in
 * the community's loop. Myotis is Gnosis-first and returns HONEST errors
 * when it cannot verify (`-32000` not ready, snap-peer scarcity), never a
 * guessed answer, so the caller chooses the policy:
 *   - `fail-closed` (the sovereignty guarantee): a verified read that fails
 *     THROWS; the raw RPC is never silently substituted. Right for
 *     high-value reads.
 *   - `fallback` (default): degrade to the raw RPC and report via
 *     `onFallback`, so a UX read is never blocked by light-client liveness.
 * Bundler methods (`eth_sendUserOperation`) stay on the raw rail — they are
 * not chain-consensus-verifiable — so only `ChainReader` carries this seam.
 */
import { decodeAbiParameters, encodeFunctionData } from "viem";

const GET_NONCE_ABI = [
  {
    type: "function",
    name: "getNonce",
    stateMutability: "view",
    inputs: [
      { type: "address", name: "sender" },
      { type: "uint192", name: "key" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;

export type VerifiedReadPolicy = "fail-closed" | "fallback";

export interface ChainReaderOpts {
  rpcUrl: string;
  /** A Myotis (or other verifying-light-client) RPC endpoint. When set, the
   * reads below route here first. */
  verifiedRpcUrl?: string;
  /** What to do when a verified read fails. Default `fallback`. */
  verifiedReads?: VerifiedReadPolicy;
  /** Called once per read that fell back from the verified endpoint to the
   * raw RPC — the "no silent caps" rule: a downgrade must be observable. */
  onFallback?: (method: string, error: Error) => void;
  fetchImpl?: typeof fetch;
}

export class ChainReader {
  private readonly url: string;
  private readonly verifiedUrl?: string;
  private readonly policy: VerifiedReadPolicy;
  private readonly onFallback?: (method: string, error: Error) => void;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(opts: ChainReaderOpts) {
    this.url = opts.rpcUrl;
    this.verifiedUrl = opts.verifiedRpcUrl;
    this.policy = opts.verifiedReads ?? "fallback";
    this.onFallback = opts.onFallback;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async rpcTo<T>(url: string, method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
    });
    if (!res.ok) {
      throw new Error(`${method} failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) {
      throw new Error(`${method} failed: ${body.error.message ?? `code ${body.error.code}`}`);
    }
    return body.result as T;
  }

  /** One read. Verified endpoint first when configured; on its failure,
   * fail-closed rethrows and fallback degrades to the raw RPC (reported). */
  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.verifiedUrl) {
      return this.rpcTo<T>(this.url, method, params);
    }
    try {
      return await this.rpcTo<T>(this.verifiedUrl, method, params);
    } catch (error) {
      const err = error as Error;
      if (this.policy === "fail-closed") {
        throw new Error(`verified read failed (${method}): ${err.message}`);
      }
      this.onFallback?.(method, err);
      return this.rpcTo<T>(this.url, method, params);
    }
  }

  async getCode(address: `0x${string}`): Promise<`0x${string}`> {
    return this.rpc<`0x${string}`>("eth_getCode", [address, "latest"]);
  }

  /** `EntryPoint.getNonce(sender, key)` — key 0 is Kernel's root-validation
   * lane (nonce byte 0 = mode 0x00, byte 1 = vType 0x00 root). */
  async getEntryPointNonce(entryPoint: `0x${string}`, sender: `0x${string}`, key = 0n): Promise<bigint> {
    const data = encodeFunctionData({ abi: GET_NONCE_ABI, functionName: "getNonce", args: [sender, key] });
    const result = await this.rpc<`0x${string}`>("eth_call", [{ to: entryPoint, data }, "latest"]);
    return decodeAbiParameters([{ type: "uint256" }], result)[0];
  }

  /** EIP-1559 suggestion: tip from the node, `maxFee = 2 * baseFee + tip`
   * (the doubling absorbs up to ~6 consecutive full blocks of base-fee
   * growth between suggestion and inclusion). */
  async suggestGasFees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const [tipHex, block] = await Promise.all([
      this.rpc<`0x${string}`>("eth_maxPriorityFeePerGas", []),
      this.rpc<{ baseFeePerGas?: `0x${string}` }>("eth_getBlockByNumber", ["latest", false]),
    ]);
    if (!block?.baseFeePerGas) {
      throw new Error("eth_getBlockByNumber returned no baseFeePerGas — is this an EIP-1559 chain?");
    }
    const tip = BigInt(tipHex);
    return { maxPriorityFeePerGas: tip, maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + tip };
  }
}
