import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/tests/**/*.test.ts", "deploy/tests/**/*.test.ts"],
    testTimeout: 30000,
  },
});
