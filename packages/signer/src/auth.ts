/**
 * Token verification: turns a bearer token into the subject + identity class
 * the policy engine and vault already understand, plus whether this token is
 * step-up-authorized (required for `/v1/export` — see api.ts).
 *
 * Two implementations. `OidcTokenVerifier` is the production path: a real
 * issuer, discovered once and checked with `jose`. `StaticTokenVerifier` is a
 * fixed token->identity map — no network, no expiry — for tests and local dev
 * (`SIGNER_DEV_TOKENS` in cli.ts).
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { IdentityClass } from "./policy.js";

export interface VerifiedToken {
  subject: string;
  cls: IdentityClass;
  /** True only when this token also authorizes step-up-gated actions (export). */
  stepUp: boolean;
}

export interface TokenVerifier {
  verify(token: string): Promise<VerifiedToken | null>;
}

const DEFAULT_CLASS: IdentityClass = "citizen";
const STEP_UP_ACR = "urn:netizen:step-up";

function isIdentityClass(value: unknown): value is IdentityClass {
  return value === "citizen" || value === "agent" || value === "org";
}

/**
 * Verifies bearer tokens against a real OIDC issuer.
 *
 * `jwks_uri` is discovered from `${issuer}/.well-known/openid-configuration`
 * once, lazily, on the first `verify()` call rather than in the constructor —
 * a signer must still be able to boot (and serve /health) even if the issuer
 * is briefly unreachable.
 *
 * `iss` and `exp` are always checked (jose's default); `aud` only when an
 * audience was configured, since not every deployment scopes tokens to one.
 */
export class OidcTokenVerifier implements TokenVerifier {
  private readonly issuer: string;
  private readonly audience: string | undefined;
  private jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
  private jwksPromise: Promise<ReturnType<typeof createRemoteJWKSet>> | undefined;

  constructor(opts: { issuer: string; audience?: string }) {
    this.issuer = opts.issuer.replace(/\/+$/, "");
    // Same normalization as `issuer` above, and for the same reason: `jose` compares `aud` by
    // exact string, and nothing guarantees a renderer or operator spells the resource
    // indicator the same way the keystone does. Without this, `https://signer.roebel.app` and
    // `https://signer.roebel.app/` are different audiences to this check even though the
    // keystone's own resource-indicator allowlist (`apps/roebel-id/src/oidc/resource.ts`)
    // already treats them as the same resource.
    this.audience = opts.audience?.replace(/\/+$/, "");
  }

  private async getJwks(): Promise<ReturnType<typeof createRemoteJWKSet>> {
    if (this.jwks) return this.jwks;
    if (!this.jwksPromise) {
      this.jwksPromise = (async () => {
        try {
          const discoveryUrl = `${this.issuer}/.well-known/openid-configuration`;
          const res = await fetch(discoveryUrl);
          if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
          const doc = (await res.json()) as { jwks_uri?: string };
          if (!doc.jwks_uri) throw new Error("OIDC discovery document is missing jwks_uri");
          this.jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
          return this.jwks;
        } catch (error) {
          // A transient discovery failure must not become a permanent one.
          // Without this, `jwksPromise` stays set to a rejected promise and
          // every future verify() re-awaits that same rejection forever —
          // 401 until the process restarts, defeating the whole reason lazy
          // discovery exists (surviving a briefly unreachable issuer). Clear
          // it so the NEXT call starts a fresh discovery attempt instead.
          this.jwksPromise = undefined;
          throw error;
        }
      })();
    }
    return this.jwksPromise;
  }

  async verify(token: string): Promise<VerifiedToken | null> {
    try {
      const jwks = await this.getJwks();
      const { payload } = await jwtVerify(token, jwks, {
        issuer: this.issuer,
        ...(this.audience ? { audience: this.audience } : {}),
      });

      const subject = typeof payload.sub === "string" ? payload.sub : undefined;
      if (!subject) return null;

      const cls = isIdentityClass(payload.netizen_class) ? payload.netizen_class : DEFAULT_CLASS;
      const stepUp = payload.netizen_step_up === true || payload.acr === STEP_UP_ACR;

      return { subject, cls, stepUp };
    } catch {
      // Expired, badly signed, wrong issuer/audience, unreachable JWKS — all
      // of these mean the same thing to a caller: not verified. Never leak
      // which one it was.
      return null;
    }
  }
}

/** A fixed token -> identity map. No network, no expiry — dev and tests only. */
export class StaticTokenVerifier implements TokenVerifier {
  private readonly tokens: Record<string, { subject: string; cls: IdentityClass; stepUp?: boolean }>;

  constructor(tokens: Record<string, { subject: string; cls: IdentityClass; stepUp?: boolean }>) {
    this.tokens = tokens;
  }

  async verify(token: string): Promise<VerifiedToken | null> {
    const entry = this.tokens[token];
    if (!entry) return null;
    return { subject: entry.subject, cls: entry.cls, stepUp: entry.stepUp === true };
  }
}
