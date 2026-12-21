import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { toFunctionSelector } from "viem";
import { createNetizenAccount } from "../src/netizen.js";
import type { NodeAccount } from "../src/adapter.js";

const EOA = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SA = "0xB3729F7e1Ab0B4a50E7De5599Ecc321B8775d30d" as const;
const FACTORY = "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419" as const;
const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;
const PAYMASTER = "0x3333333333333333333333333333333333333333" as const;
const INIT_CODE = `0x${FACTORY.slice(2)}deadbeef` as const;
const SIGNATURE = `0x${"ab".repeat(65)}` as const;
const SIGNED_HASH = `0x${"cd".repeat(32)}` as const;
const SENT_HASH = `0x${"ef".repeat(32)}` as const;
// A realistic signer paymasterAndData: 20B paymaster ‖ 16B verification gas
// (77777) ‖ 16B postOp gas (55555) ‖ 320B voucher tail. The submitted op's
// paymaster gas fields are sliced from THESE signed bytes — embedding the
// echoed values here is exactly what the real signer does.
const SPONSORED_PAD = `0x${PAYMASTER.slice(2)}${"00000000000000000000000000012fd1"}${"0000000000000000000000000000d903"}${"22".repeat(320)}` as const;
const BASE_FEE = 1_000_000_000n; // 1 gwei
const TIP = 1_000_000_000n; // 1 gwei

interface Captured {
  rpc: Record<string, any[]>;
  sponsor?: any;
  signUserOp?: any;
  estimate?: any[];
  send?: any[];
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

describe("smart-account pipeline", () => {
  const captured: Captured = { rpc: {} };
  let deployed = false;
  let receiptCalls = 0;
  const servers: Server[] = [];
  let account: NodeAccount;

  before(async () => {
    const signer = createServer((req, res) => {
      void (async () => {
        const body = await readBody(req);
        if (req.url === "/v1/accounts" && req.method === "POST") {
          return json(res, 200, {
            address: EOA,
            smartAccountAddress: SA,
            created: true,
            npub: "npub1testonly",
            nostrPublicKey: `0x${"aa".repeat(32)}`,
            accountConfig: {
              factory: FACTORY,
              implementation: `0x${"bb".repeat(20)}`,
              validator: `0x${"cc".repeat(20)}`,
              entryPoint: ENTRY_POINT,
              salt: `0x${"00".repeat(32)}`,
            },
            initCode: INIT_CODE,
          });
        }
        if (req.url === "/v1/sponsor" && req.method === "POST") {
          captured.sponsor = body;
          return json(res, 200, {
            paymasterAndData: SPONSORED_PAD,
            paymaster: PAYMASTER,
            // Deliberately different from the bundler's estimates — the
            // rebuild must use THESE, verbatim (signature-covered).
            paymasterVerificationGasLimit: "77777",
            paymasterPostOpGasLimit: "55555",
            voucher: {},
            signature: `0x${"12".repeat(65)}`,
            signer: `0x${"dd".repeat(20)}`,
            validAfter: 0,
            validUntil: 9999999999,
          });
        }
        if (req.url === "/v1/sign/userop" && req.method === "POST") {
          captured.signUserOp = body;
          return json(res, 200, { signature: SIGNATURE, userOpHash: SIGNED_HASH });
        }
        json(res, 404, { error: "not found", code: "NOT_FOUND" });
      })();
    });

    const rpcHandler = (name: "chain" | "bundler") =>
      createServer((req, res) => {
        void (async () => {
          const body = await readBody(req);
          (captured.rpc[body.method] ??= []).push(body.params);
          switch (body.method) {
            case "eth_getCode":
              return json(res, 200, { jsonrpc: "2.0", id: body.id, result: deployed ? "0x60016001" : "0x" });
            case "eth_call":
              // EntryPoint.getNonce -> 5
              return json(res, 200, { jsonrpc: "2.0", id: body.id, result: `0x${"00".repeat(31)}05` });
            case "eth_maxPriorityFeePerGas":
              return json(res, 200, { jsonrpc: "2.0", id: body.id, result: `0x${TIP.toString(16)}` });
            case "eth_getBlockByNumber":
              return json(res, 200, {
                jsonrpc: "2.0",
                id: body.id,
                result: { baseFeePerGas: `0x${BASE_FEE.toString(16)}` },
              });
            case "eth_estimateUserOperationGas":
              captured.estimate = body.params;
              return json(res, 200, {
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  preVerificationGas: "0xc350",
                  verificationGasLimit: "0x186a0",
                  callGasLimit: "0x30d40",
                  paymasterVerificationGasLimit: "0x13880",
                  paymasterPostOpGasLimit: "0xc350",
                },
              });
            case "eth_sendUserOperation":
              captured.send = body.params;
              return json(res, 200, { jsonrpc: "2.0", id: body.id, result: SENT_HASH });
            case "eth_getUserOperationReceipt":
              receiptCalls += 1;
              if (receiptCalls < 2) return json(res, 200, { jsonrpc: "2.0", id: body.id, result: null });
              return json(res, 200, {
                jsonrpc: "2.0",
                id: body.id,
                result: { success: true, receipt: { transactionHash: `0x${"77".repeat(32)}` } },
              });
            default:
              return json(res, 200, {
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32601, message: `unhandled ${name} method ${body.method}` },
              });
          }
        })();
      });

    const chain = rpcHandler("chain");
    const bundler = rpcHandler("bundler");
    servers.push(signer, chain, bundler);
    const [signerUrl, rpcUrl, bundlerUrl] = await Promise.all([listen(signer), listen(chain), listen(bundler)]);

    account = await createNetizenAccount({
      signerUrl,
      token: "tok",
      chains: { 100: { rpcUrl, bundlerUrl, paymaster: PAYMASTER } },
    });
  });

  after(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  it("exposes the smart account, config, and initCode from the signer", () => {
    assert.equal(account.smartAccountAddress, SA);
    assert.equal(account.initCode, INIT_CODE);
    assert.equal(account.accountConfig.entryPoint, ENTRY_POINT);
  });

  it("isDeployed reflects eth_getCode", async () => {
    assert.equal(await account.isDeployed(100), false);
  });

  it("sendUserOperation runs the full gasless pipeline", async () => {
    const result = await account.sendUserOperation(100, [
      { to: "0x9999999999999999999999999999999999999999", value: 1n, data: "0x" },
    ]);
    assert.equal(result.userOpHash, SENT_HASH);

    // Nonce came from EntryPoint.getNonce(sender, 0) on the chain RPC.
    const nonceCall = captured.rpc.eth_call?.[0]?.[0];
    assert.equal(nonceCall.to, ENTRY_POINT);
    assert.equal(nonceCall.data.slice(0, 10), toFunctionSelector("getNonce(address,uint192)"));

    // Estimation went to the bundler with a 372-byte structurally-valid
    // paymaster stub and the deploy factory split out of initCode.
    const [estOp, estEntryPoint] = captured.estimate!;
    assert.equal(estEntryPoint, ENTRY_POINT);
    assert.equal(estOp.sender, SA);
    assert.equal(estOp.factory, FACTORY);
    assert.equal(estOp.factoryData, "0xdeadbeef");
    assert.equal(estOp.paymaster, PAYMASTER);

    // The sponsor request carried the ESTIMATED paymaster gas limits...
    assert.equal(captured.sponsor.chainId, 100);
    assert.equal(captured.sponsor.userOperation.sender, SA);
    assert.equal(captured.sponsor.userOperation.paymasterVerificationGasLimit, "80000");
    assert.equal(captured.sponsor.userOperation.paymasterPostOpGasLimit, "50000");

    // ...and the SIGNED op used the sponsor's echoed values verbatim.
    const signedOp = captured.signUserOp.userOperation;
    assert.equal(captured.signUserOp.chainId, 100);
    assert.equal(signedOp.sender, SA);
    assert.equal(signedOp.paymasterAndData, SPONSORED_PAD);

    // The submitted op: signer's signature, sponsor's paymaster fields
    // (77777/55555, NOT the estimate's), fee math = 2*base + tip.
    const [sentOp, sentEntryPoint] = captured.send!;
    assert.equal(sentEntryPoint, ENTRY_POINT);
    assert.equal(sentOp.sender, SA);
    assert.equal(sentOp.signature, SIGNATURE);
    assert.equal(sentOp.nonce, "0x5");
    assert.equal(BigInt(sentOp.paymasterVerificationGasLimit), 77777n);
    assert.equal(BigInt(sentOp.paymasterPostOpGasLimit), 55555n);
    assert.equal(BigInt(sentOp.maxFeePerGas), BASE_FEE * 2n + TIP);
    assert.equal(BigInt(sentOp.maxPriorityFeePerGas), TIP);
    assert.equal(sentOp.callData.slice(0, 10), toFunctionSelector("execute(bytes32,bytes)"));
    assert.equal(sentOp.factory, FACTORY);
  });

  it("waitForUserOperationReceipt polls until the receipt lands", async () => {
    const receipt = await account.waitForUserOperationReceipt(100, SENT_HASH, { pollMs: 5, timeoutMs: 2000 });
    assert.equal(receipt.success, true);
    assert.ok(receiptCalls >= 2);
  });

  it("omits factory once the account is deployed", async () => {
    deployed = true;
    await account.sendUserOperation(100, [{ to: "0x9999999999999999999999999999999999999999" }]);
    const [sentOp] = captured.send!;
    assert.ok(!("factory" in sentOp));
    assert.equal(await account.isDeployed(100), true);
  });

  it("throws a clear error for an unconfigured chain", async () => {
    await assert.rejects(account.sendUserOperation(8453, [{ to: EOA }]), /chain 8453/);
  });

  it("fails loudly against a pre-Phase-B signer (no smart-account fields)", async () => {
    const legacy = createServer((req, res) => {
      void (async () => {
        await readBody(req);
        json(res, 200, {
          address: EOA,
          created: true,
          npub: "npub1testonly",
          nostrPublicKey: `0x${"aa".repeat(32)}`,
        });
      })();
    });
    servers.push(legacy);
    const url = await listen(legacy);
    await assert.rejects(
      createNetizenAccount({ signerUrl: url, token: "tok" }),
      /predates the Kernel smart-account tranche/,
    );
  });
});
