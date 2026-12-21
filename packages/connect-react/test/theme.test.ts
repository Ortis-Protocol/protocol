import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { DEFAULT_THEME, themeToCssVars } from "../src/theme";

describe("theme", () => {
  test("tokens become --nc-* custom properties", () => {
    const vars = themeToCssVars(DEFAULT_THEME);
    expect(vars["--nc-surface"]).toBe(DEFAULT_THEME.tokens.surface);
    expect(vars["--nc-on-surface"]).toBe(DEFAULT_THEME.tokens.onSurface);
    expect(vars["--nc-on-accent"]).toBe(DEFAULT_THEME.tokens.onAccent);
  });

  test("every surface token is paired with a foreground", () => {
    const { tokens } = DEFAULT_THEME;
    expect(tokens.onSurface).toBeTruthy();
    expect(tokens.onAccent).toBeTruthy();
  });

  /**
   * The property that keeps a visual editor cheap: if a colour is baked into a component,
   * theming it later is a rewrite. Asserted here rather than left to review.
   */
  test("no component source contains a colour literal", () => {
    const dir = join(import.meta.dirname, "../src");
    const offenders: string[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".tsx")) continue;
      const source = readFileSync(join(dir, file), "utf8");
      if (/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.test(source)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
