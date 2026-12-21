import { defineConfig } from "vitest/config";

/**
 * This package is the one exception to the repo's `node:test` convention: the components
 * need a DOM, so it runs vitest with jsdom. Writing `node:test` here fails at import rather
 * than at assertion, which reads like a component bug.
 */
export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
  },
});
