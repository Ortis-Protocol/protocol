/**
 * ERC-4337 bundler client — the four RPC methods the pipeline needs, over
 * plain `fetch`, speaking the unpacked v0.7 wire form (`toRpcUserOperation`).
 * Works against the node's own rendered Alto rail or any spec-compliant
 * bundler URL; nothing here is vendor-specific.
 */

export interface GasEstimate {
  preVerificationGas: bigint;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
}

export interface UserOperationReceipt {
  success: boolean;
  receipt?: { transactionHash?: `0x${string}` };
  [key: string]: unknown;
}

export class BundlerClient {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(opts: { bundlerUrl: string; fetchImpl?: typeof fetch }) {
    this.url = opts.bundlerUrl;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
    });
    if (!res.ok) {
      throw new Error(`${method} failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) {
      // Bundler errors carry the actual revert/validation reason — surface
      // it verbatim; swallowing it costs an operator a debugging session.
      throw new Error(`${method} failed: ${body.error.message ?? `code ${body.error.code}`}`);
    }
    return body.result as T;
  }

  async estimateUserOperationGas(rpcOp: Record<string, string>, entryPoint: `0x${string}`): Promise<GasEstimate> {
    const raw = await this.rpc<Record<string, string>>("eth_estimateUserOperationGas", [rpcOp, entryPoint]);
    const need = (field: string): bigint => {
      const value = raw?.[field];
      if (value === undefined) {
        throw new Error(`eth_estimateUserOperationGas returned no ${field}`);
      }
      return BigInt(value);
    };
    return {
      preVerificationGas: need("preVerificationGas"),
      verificationGasLimit: need("verificationGasLimit"),
      callGasLimit: need("callGasLimit"),
      ...(raw.paymasterVerificationGasLimit !== undefined
        ? { paymasterVerificationGasLimit: BigInt(raw.paymasterVerificationGasLimit) }
        : {}),
      ...(raw.paymasterPostOpGasLimit !== undefined
        ? { paymasterPostOpGasLimit: BigInt(raw.paymasterPostOpGasLimit) }
        : {}),
    };
  }

  async sendUserOperation(rpcOp: Record<string, string>, entryPoint: `0x${string}`): Promise<`0x${string}`> {
    return this.rpc<`0x${string}`>("eth_sendUserOperation", [rpcOp, entryPoint]);
  }

  async getUserOperationReceipt(userOpHash: `0x${string}`): Promise<UserOperationReceipt | null> {
    return this.rpc<UserOperationReceipt | null>("eth_getUserOperationReceipt", [userOpHash]);
  }

  async waitForUserOperationReceipt(
    userOpHash: `0x${string}`,
    opts: { pollMs?: number; timeoutMs?: number } = {},
  ): Promise<UserOperationReceipt> {
    const pollMs = opts.pollMs ?? 2_000;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const receipt = await this.getUserOperationReceipt(userOpHash);
      if (receipt) return receipt;
      if (Date.now() >= deadline) {
        throw new Error(`userOperation ${userOpHash} has no receipt after ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
