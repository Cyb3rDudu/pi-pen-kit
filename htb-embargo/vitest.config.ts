import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@earendil-works/pi-coding-agent": `${here}/test/pi-coding-agent-stub.ts`,
    },
  },
  test: {
    include: ["**/*.test.ts"],
  },
});