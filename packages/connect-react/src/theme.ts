/**
 * Theme.
 *
 * A visual editor for this surface is a stated future product, and that is only cheap if
 * every visual value is a token the component reads rather than a hardcoded class or colour.
 * Retrofitting an editor onto baked-in styling is a rewrite, so the contract is defined now
 * and asserted by a test that fails on any colour literal in the component source.
 *
 * Tokens are SEMANTIC and PAIRED (surface/onSurface, accent/onAccent) rather than
 * per-element. Arbitrary per-element colours reliably produce unreadable modals; pairing
 * each surface with its own foreground keeps "brand it however you like" true while making
 * an unreadable result hard to express, and gives an editor a contrast rule to validate.
 */
export interface ConnectTokens {
  /** Modal background. */
  surface: string;
  /** Text and icons on `surface`. */
  onSurface: string;
  /** Primary action background. */
  accent: string;
  /** Text on `accent`. */
  onAccent: string;
  /** Secondary text. */
  muted: string;
  /** Borders and dividers. */
  line: string;
  /** Corner radius, as a CSS length. */
  radius: string;
  /** Font stack. */
  font: string;
}

export interface ConnectTheme {
  /** Present so a later editor migrates stored themes rather than guessing. */
  version: 1;
  tokens: ConnectTokens;
  /** URL or data URI. */
  logo?: string;
  /** German — this is text a person reads. */
  copy: { title: string; subtitle?: string };
  layout: "sheet" | "modal" | "auto";
}

/** The neutral product surface. Consumers override it; nothing here is Ortis-specific. */
export const DEFAULT_THEME: ConnectTheme = {
  version: 1,
  tokens: {
    surface: "#ffffff",
    onSurface: "#111111",
    accent: "#111111",
    onAccent: "#ffffff",
    muted: "#6b7280",
    line: "#e5e7eb",
    radius: "8px",
    font: "Inter, system-ui, sans-serif",
  },
  copy: { title: "Anmelden", subtitle: "Wählen Sie, wie Sie sich anmelden möchten." },
  layout: "auto",
};

/** camelCase token name -> `--nc-kebab-case` custom property. */
export function themeToCssVars(theme: ConnectTheme): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(theme.tokens)) {
    const kebab = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    vars[`--nc-${kebab}`] = value;
  }
  return vars;
}
