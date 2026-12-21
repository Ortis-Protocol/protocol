import { describe, expect, test } from "vitest";
import { METHODS, hintFor, isKeystoneHint, resolveMethods } from "../src/methods";

describe("the method registry", () => {
  // The two vocabularies differ, and a silent mis-mapping sends a person to the wrong
  // provider, so the mapping is asserted as a table rather than trusted to review.
  test.each([
    ["email-otp", "email"],
    ["social-google", "google"],
    ["social-apple", "apple"],
    ["social-facebook", "facebook"],
  ])("tenant %s maps to keystone hint %s", (id, hint) => {
    expect(hintFor(id)).toBe(hint);
  });

  test("a method that never redirects carries no hint", () => {
    expect(METHODS.get("qr-app-connect")?.kind).toBe("qr");
    expect(hintFor("qr-app-connect")).toBeUndefined();
  });

  test("configured order is preserved", () => {
    expect(resolveMethods(["social-google", "email-otp"]).map((m) => m.id)).toEqual([
      "social-google",
      "email-otp",
    ]);
  });

  test("unknown ids are dropped, never rendered as dead buttons", () => {
    expect(resolveMethods(["email-otp", "carrier-pigeon"]).map((m) => m.id)).toEqual([
      "email-otp",
    ]);
    expect(hintFor("carrier-pigeon")).toBeUndefined();
  });

  test("membership never leans on indexOf semantics", () => {
    // -1 survives naive range checks; a Map miss cannot.
    expect(METHODS.has("carrier-pigeon")).toBe(false);
    expect(resolveMethods([])).toEqual([]);
  });
});

describe("the keystone hint allowlist", () => {
  test("accepts exactly the hints the registry declares", () => {
    expect([...new Set(["email", "google", "apple", "facebook"])].every(isKeystoneHint)).toBe(true);
  });

  test("rejects anything else, including values that look like a method", () => {
    for (const value of ["", "qr-app-connect", "email-otp", "EMAIL", "../../admin", null, undefined]) {
      expect(isKeystoneHint(value as string | null)).toBe(false);
    }
  });
});
