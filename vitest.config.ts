import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@dholliday3/open-memory-source"] },
  ssr: { resolve: { conditions: ["@dholliday3/open-memory-source"] } },
  test: {
    include: ["packages/*/test/**/*.test.ts", "testing/*/test/**/*.test.ts", "examples/*/test/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
