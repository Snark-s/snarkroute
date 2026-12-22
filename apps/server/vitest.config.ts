import { configDefaults, defineConfig } from "vitest/config";
import { snarkrouteAliases } from "../../vitest.shared";

export default defineConfig({
  resolve: {
    alias: snarkrouteAliases
  },
  test: {
    environment: "node",
    // A node:test script over the owner's installed extension: `node --test scripts/buzha-bridge-telemetry.test.mjs`.
    exclude: [...configDefaults.exclude, "scripts/**"],
    // The first test of a file also loads the whole server; five seconds were not enough with all files at once.
    testTimeout: 20_000,
    // Each run writes temp files into its own folder, removed when the run ends.
    globalSetup: ["../../vitest.temp-sandbox.ts"],
    // Running services, keys, the owner's programs and files are out of reach of every test.
    setupFiles: ["./test/isolation.ts"]
  }
});
