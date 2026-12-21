import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { OidcTokenVerifier } from "../src/auth.js";

/**
 * `OidcTokenVerifier` discovers `jwks_uri` lazily, on the first `verify()`
 * call, specifically so the signer can boot and serve `/health` even while
 * its issuer is briefly unreachable — the rendered compose starts signer and
 * keystone at the same time, so this is not a hypothetical. These tests prove
 * that a failed discovery does NOT get cached: the next `verify()` must retry
 * against the issuer, not replay the same rejected promise forever.
 */
describe("OidcTokenVerifier — JWKS discovery must not poison on failure", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("a failed discovery is retried on the next verify(), not cached as a permanent failure", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        // Simulate the issuer being briefly unreachable (e.g. keystone still
        // booting alongside signer in the same compose `up`).
        return new Response("service unavailable", { status: 503 });
      }
      return new Response(JSON.stringify({ jwks_uri: "https://issuer.example/jwks" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const verifier = new OidcTokenVerifier({ issuer: "https://issuer.example" });

    const first = await verifier.verify("some-token");
    assert.equal(first, null, "verify() must swallow the discovery failure, not throw");
    assert.equal(calls, 1, "exactly one discovery attempt for the first call");

    const second = await verifier.verify("some-token");
    assert.equal(
      calls,
      2,
      "a second verify() must re-attempt discovery — a poisoned cached promise would never call fetch again",
    );
    // The token is not a real JWT, so verification still fails past discovery —
    // this test only proves the RETRY happened, not that the token verified.
    assert.equal(second, null);
  });

  it("once discovery succeeds, later verify() calls do not re-run discovery", async () => {
    let discoveryCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(".well-known/openid-configuration")) {
        discoveryCalls++;
        return new Response(JSON.stringify({ jwks_uri: "https://issuer.example/jwks" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // jose's createRemoteJWKSet fetching the actual key set — irrelevant to
      // this test, just needs to not hang. An empty key set is fine; the
      // token will fail to verify either way.
      return new Response(JSON.stringify({ keys: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const verifier = new OidcTokenVerifier({ issuer: "https://issuer.example" });
    await verifier.verify("token-a");
    await verifier.verify("token-b");

    assert.equal(discoveryCalls, 1, "discovery should be cached across calls once it succeeds");
  });
});

/**
 * F1: `jose` compares `aud` by exact string, and nothing forces a renderer or an operator to
 * spell the resource indicator the same way as the keystone (trailing slash or not — both are
 * a legal `z.string().url()`). The keystone already canonicalizes what it mints
 * (`apps/roebel-id/src/oidc/resource.ts`); this proves the signer now canonicalizes what it
 * checks against, so the two sides agree even when spelled differently.
 *
 * A real local HTTP server, not a mocked `globalThis.fetch`: on Node, `jose`'s
 * `createRemoteJWKSet` fetches the key set with `node:http`/`node:https` directly
 * (`jose/dist/node/.../runtime/fetch_jwks.js`), bypassing the global `fetch` entirely — so
 * patching `globalThis.fetch` (as the discovery-retry tests above do) only ever intercepts the
 * discovery-document request this class makes itself, never the JWKS fetch. A real server is
 * the only way to exercise a full, successful `verify()` against a live signature.
 */
describe("OidcTokenVerifier — audience normalization", () => {
  it("verifies a token whose aud lacks a trailing slash against a signer configured with one", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "test-key";
    jwk.alg = "RS256";

    let port = 0;
    const server: Server = createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jwks_uri: `http://127.0.0.1:${port}/jwks` }));
        return;
      }
      if (req.url === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
    const issuer = `http://127.0.0.1:${port}`;

    try {
      const token = await new SignJWT({ netizen_class: "citizen" })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer(issuer)
        .setAudience("https://signer.roebel.app") // no trailing slash, as the keystone mints it
        .setSubject("0xabc")
        .setExpirationTime("1h")
        .sign(privateKey);

      const verifier = new OidcTokenVerifier({
        issuer,
        audience: "https://signer.roebel.app/", // WITH trailing slash, as a manifest might spell it
      });

      const result = await verifier.verify(token);
      assert.ok(result, "token must verify despite the trailing-slash spelling mismatch");
      assert.equal(result?.subject, "0xabc");
      assert.equal(result?.cls, "citizen");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
