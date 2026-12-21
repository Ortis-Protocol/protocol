import { defineConfig } from "tsup";

// Two separate bundles so only the component entry carries "use client";
// ./methods stays importable from server code.
const base = { format: ["esm"] as const, dts: true, target: "es2022", splitting: false };

export default defineConfig([
  { ...base, entry: { index: "src/index.ts" }, clean: true, banner: { js: '"use client";' } },
  { ...base, entry: { methods: "src/methods.ts" } },
]);
