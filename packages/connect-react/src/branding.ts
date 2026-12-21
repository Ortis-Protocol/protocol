import { DEFAULT_THEME, type ConnectTheme } from "./theme";

/**
 * The keystone publishes `/.well-known/netizen-branding` for consumers that have no tenant
 * database of their own — the future Wallet among them. Where both exist, tenant config
 * wins, because that is the surface an operator actually edits.
 *
 * Any failure falls back to the supplied theme. A sign-in surface that renders unstyled
 * because a branding document was slow is worse than one that renders in the default look.
 */
export async function fetchBranding(
  issuerOrigin: string,
  fallback: ConnectTheme = DEFAULT_THEME,
  init?: RequestInit,
): Promise<ConnectTheme> {
  try {
    const response = await fetch(
      new URL("/.well-known/netizen-branding", issuerOrigin).toString(),
      init,
    );
    if (!response.ok) return fallback;
    const document = (await response.json()) as Partial<ConnectTheme> | null;
    if (!document || typeof document !== "object" || !document.tokens) return fallback;
    // Merge rather than replace: a document that omits a token still renders.
    return {
      version: 1,
      tokens: { ...fallback.tokens, ...document.tokens },
      logo: document.logo ?? fallback.logo,
      copy: { ...fallback.copy, ...document.copy },
      layout: document.layout ?? fallback.layout,
    };
  } catch {
    return fallback;
  }
}
