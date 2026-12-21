import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./relay/wrangler.jsonc" }
    })
  ],
  test: {
    include: ["test/relay-runtime.test.mjs"],
    testTimeout: 30_000
  }
});
