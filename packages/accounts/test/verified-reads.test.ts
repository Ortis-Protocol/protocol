import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChainReader } from "../src/chain.js";

/**
 * Myotis integration seam: the pipeline's chain reads can be routed through
 * a verifying light client (proof-served state) instead of a trusted RPC.
 * The policy is explicit — `fail-closed` refuses to fall back to the raw
 * RPC (the sovereignty guarantee), `fallback` degrades to it and reports.
 * Myotis returns HONEST errors when it cannot verify (-32000 not ready,
 * snap-peer scarcity on Gnosis), so both policies must handle a verified
 * endpoint that answers with a JSON-RPC error, not just a dead socket.
 */
function stubFetch(handler: (url: string, method: string, params: unknown[]) => unknown): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const req = JSON.parse(init.body as string) as { method: string; params: unknown[]; id: number };
    const out = handler(url, req.method, req.params);
    if (out instanceof Error) {
      return new Response(JSON.stringify({ id: req.id, error: { code: -32000, message: out.message } }), { status: 200 });
    }
    if (out === "HTTP_ERROR") {
      return new Response("upstream down", { status: 502 });
    }
    return new Response(JSON.stringify({ id: req.id, result: out }), { status: 200 });
  }) as unknown as typeof fetch;
}

const RAW = "https://rpc.example";
const VERIFIED = "https://myotis.example";

describe("ChainReader verified reads", () => {
  it("routes reads to the verified endpoint when configured", async () => {
    const hits: string[] = [];
    const reader = new ChainReader({
      rpcUrl: RAW,
      verifiedRpcUrl: VERIFIED,
      fetchImpl: stubFetch((url, method) => {
        hits.push(url);
        return method === "eth_getCode" ? "0x60016001" : "0x";
      }),
    });
    await reader.getCode("0x1111111111111111111111111111111111111111");
    assert.deepEqual(hits, [VERIFIED]);
  });

  it("fail-closed: a verified-endpoint error is NOT silently served from the raw RPC", async () => {
    const hits: string[] = [];
    const reader = new ChainReader({
      rpcUrl: RAW,
      verifiedRpcUrl: VERIFIED,
      verifiedReads: "fail-closed",
      fetchImpl: stubFetch((url) => {
        hits.push(url);
        return url === VERIFIED ? new Error("not ready: no snap peer") : "0x60016001";
      }),
    });
    await assert.rejects(reader.getCode("0x1111111111111111111111111111111111111111"), /verified read failed/);
    assert.deepEqual(hits, [VERIFIED], "must not touch the raw RPC under fail-closed");
  });

  it("fallback: a verified-endpoint error degrades to the raw RPC", async () => {
    const hits: string[] = [];
    const notes: string[] = [];
    const reader = new ChainReader({
      rpcUrl: RAW,
      verifiedRpcUrl: VERIFIED,
      verifiedReads: "fallback",
      onFallback: (method, err) => notes.push(`${method}:${err.message}`),
      fetchImpl: stubFetch((url) => {
        hits.push(url);
        return url === VERIFIED ? "HTTP_ERROR" : "0x60016001";
      }),
    });
    const code = await reader.getCode("0x1111111111111111111111111111111111111111");
    assert.equal(code, "0x60016001");
    assert.deepEqual(hits, [VERIFIED, RAW], "verified first, then raw");
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /eth_getCode/);
  });

  it("without a verified URL, reads go straight to the raw RPC (unchanged behaviour)", async () => {
    const hits: string[] = [];
    const reader = new ChainReader({
      rpcUrl: RAW,
      fetchImpl: stubFetch((url) => {
        hits.push(url);
        return "0x";
      }),
    });
    await reader.getCode("0x1111111111111111111111111111111111111111");
    assert.deepEqual(hits, [RAW]);
  });

  it("the EntryPoint nonce read (eth_call) also honours the verified route", async () => {
    const hits: string[] = [];
    const reader = new ChainReader({
      rpcUrl: RAW,
      verifiedRpcUrl: VERIFIED,
      fetchImpl: stubFetch((url, method) => {
        hits.push(`${url}:${method}`);
        return `0x${"00".repeat(31)}07`;
      }),
    });
    const nonce = await reader.getEntryPointNonce("0x0000000071727De22E5E9d8BAf0edAc6f37da032", "0x1111111111111111111111111111111111111111");
    assert.equal(nonce, 7n);
    assert.deepEqual(hits, [`${VERIFIED}:eth_call`]);
  });
});
