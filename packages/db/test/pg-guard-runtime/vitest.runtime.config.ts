import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    testTimeout: 120000,
    hookTimeout: 120000,
    fileParallelism: false,
    include: ["test/n8n-lifecycle-uee42b-pg.integration.test.ts", "test/n8n-lifecycle-version-uee42c-pg.integration.test.ts"],
  },
  resolve: {
    alias: {
      "@prisma/client": resolve(process.cwd(), "test/pg-guard-runtime/prisma-client-mock.ts"),
    },
  },
});
