export type MethodKind = "redirect" | "qr" | "inline";

export interface ConnectMethod {
  /** The tenant-config id, as stored in `OrgSettings.identity.loginMethods`. */
  id: string;
  /** German — a person reads this. */
  label: string;
  kind: MethodKind;
  /**
   * The keystone's own name for this method, sent as the authorize hint. Absent for
   * methods that never redirect.
   */
  hint?: string;
}

/**
 * Two vocabularies, one mapping.
 *
 * Ortis stores tenant methods (`email-otp`, `qr-app-connect`, `social-*`); the keystone
 * knows `email`, `google`, `apple`, `facebook`. This registry is where they reconcile, and
 * getting it wrong produces buttons that redirect to the wrong provider — hence the table
 * test rather than trusting review.
 */
const ENTRIES: readonly ConnectMethod[] = [
  { id: "email-otp", label: "Mit E-Mail anmelden", kind: "redirect", hint: "email" },
  { id: "social-google", label: "Mit Google anmelden", kind: "redirect", hint: "google" },
  { id: "social-apple", label: "Mit Apple anmelden", kind: "redirect", hint: "apple" },
  { id: "social-facebook", label: "Mit Facebook anmelden", kind: "redirect", hint: "facebook" },
  // Handled inside the modal; there is no keystone page for it, so no hint.
  { id: "qr-app-connect", label: "Mit Ihrer Community-App anmelden", kind: "qr" },
];

export const METHODS: ReadonlyMap<string, ConnectMethod> = new Map(
  ENTRIES.map((method) => [method.id, method]),
);

/**
 * Configured ids -> renderable methods, preserving the tenant's order.
 *
 * Unknown ids are DROPPED rather than rendered: a button that cannot start a login is worse
 * than an absent one. Membership is a Map lookup, never `indexOf` — `indexOf` returns -1 for
 * unknown values and -1 survives naive range checks, which is exactly how an unrecognised
 * value ends up silently treated as a valid one.
 */
export function resolveMethods(ids: readonly string[]): ConnectMethod[] {
  const out: ConnectMethod[] = [];
  for (const id of ids) {
    const method = METHODS.get(id);
    if (method) out.push(method);
  }
  return out;
}

/** The keystone hint for a tenant method id, or undefined when it never redirects. */
export function hintFor(id: string): string | undefined {
  return METHODS.get(id)?.hint;
}

/**
 * The keystone names a method can legitimately carry. Used by the host app to validate the
 * `method` query param before forwarding it, so an arbitrary value from a URL never reaches
 * authorize. Membership is a Set: `indexOf` returns -1 for unknown values, and -1 survives
 * naive checks, which is precisely how an unrecognised value gets treated as a valid one.
 */
export const KEYSTONE_HINTS: ReadonlySet<string> = new Set(
  ENTRIES.map((method) => method.hint).filter((hint): hint is string => Boolean(hint)),
);

export function isKeystoneHint(value: string | null | undefined): value is string {
  return typeof value === "string" && KEYSTONE_HINTS.has(value);
}
